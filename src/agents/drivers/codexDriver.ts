import * as fs from "fs";
import * as fsPromises from "fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import * as os from "os";
import * as path from "path";

import { MAX_MESSAGE_TEXT_LENGTH } from "../../server/schemas/podium";
import { createCliVersionCache, probeCliVersion } from "../../utils/cliSpawn";
import { logger } from "../../utils/logger";
import {
  BoundedTaskOutputBuffer,
  ManagedBackgroundTaskTracker,
  PHASE1_TASK_CAPABILITIES,
  READ_ONLY_SUBAGENT_CAPABILITIES,
  SessionTaskProjectionStore,
  activitySummariesEqual,
  deriveSessionActivitySummary,
  sanitizeTaskId,
  truncateTaskMultiline,
  truncateTaskSingleLine,
} from "../backgroundTasks";
import {
  isCodexQuestionReplyEnvelope,
  matchesCodexQuestionReply,
} from "../codexQuestionReply";
import type { AgentDriver, ExternalReplyState, ProbeOptions } from "../driver";
import { readQuestions } from "../interactionSignals";
import {
  JsonlTailLimitError,
  JsonlTailer,
  type JsonlTailerOptions,
} from "../jsonlTailer";
import {
  deriveForkTitle,
  isConfirmedSubagentSession,
} from "../sessionSemantics";
import { type TurnJournal, createJournalFactory } from "../turnJournal";
import {
  type AgentCapabilities,
  AgentControlError,
  type AgentInfo,
  type ApprovalAction,
  type AssistantMessagePhase,
  type CreateSessionInput,
  type CreateSessionResult,
  type DeleteSessionOptions,
  type DriverForkSessionInput,
  type EnqueueSessionMessageInput,
  type EnqueueSessionMessageResult,
  type InteractionOption,
  type InteractionOutcome,
  type InteractionQuestion,
  type InteractionReply,
  MAX_SESSION_TITLE_LENGTH,
  type PendingInteraction,
  type QueuePauseReason,
  type QueuedMessageItem,
  type ReadTaskOutputOptions,
  type ReplyLookup,
  type ReplyStatus,
  type ResumeSessionQueueInput,
  type SendMessageInput,
  type SendMessageResult,
  type SessionActivitySummary,
  type SessionConfig,
  type SessionConfigOption,
  type SessionConfigOptions,
  type SessionControlMode,
  type SessionDelta,
  type SessionLineage,
  type SessionLockState,
  type SessionQueueSnapshot,
  type SessionStatus,
  type SessionStreamEvent,
  type SessionTask,
  type SessionTaskSnapshot,
  type SessionTaskState,
  type StopTaskInput,
  type StopTaskResult,
  type TaskOutputResult,
  type ToolKind,
  type ToolTaskRef,
  type UnifiedEvent,
  type UnifiedSession,
  type UpdateSessionConfigInput,
  type UpdateSessionQueueItemResult,
  makeSessionId,
  normalizeSessionTitle,
} from "../types";
import {
  formatEffortLabel,
  mergeConfigValues,
  stripModelPricingText,
} from "./acpConfigOptions";
import {
  CodexAppServerClient,
  type CodexAppServerClientOptions,
  CodexRpcError,
  type CodexServerRequestMessage,
  JSON_RPC_ERROR_INVALID_PARAMS,
  JSON_RPC_ERROR_METHOD_NOT_FOUND,
  JSON_RPC_ERROR_TIMEOUT,
  JSON_RPC_ERROR_TRANSPORT_CLOSED,
  getCodexDaemonSocketPath,
  hasCodexDaemonSocket,
  isCodexCliAvailable,
} from "./codexAppServerClient";
import {
  type CodexWriterProbeResult,
  codexWriter,
  completedThreadState,
  lookupCodexReply,
  matchesCodexReply,
  pendingCodexQuestions,
  probeCodexWriterForDelete,
  probeRolloutCompletion,
  submitCodexReply,
} from "./codexExternalReply";
import {
  retainedRolloutSegments,
  rolloutRevision,
  selectedRolloutName,
} from "./codexRolloutHistory";
import { verifyAuthorizedDirectoryIdentity } from "./cwdValidation";
import {
  FORK_SIDECAR_MAX_BYTES,
  FORK_SOURCE_MAX_BYTES,
  type SerializedCwdIdentity,
  assertSafeDescendantDir,
  isCrossOsMount,
  isCrossOsStorageHome,
  isSafeNativeId,
  mapDescendantToCanonicalRoot,
  openSafeRegularFile,
  parseSerializedCwdIdentity,
  readFirstLineBounded,
  readSafeBoundedTextFile,
  reverifyDirIdentity,
  serializeCwdIdentity,
  writeSafeAtomicTextFile,
} from "./pathSafety";

const READ_ONLY_CODEX_CAPABILITIES: AgentCapabilities = {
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

const INTERACTIVE_CODEX_CAPABILITIES: AgentCapabilities = {
  discoverSessions: true,
  liveTail: true,
  sendMessage: true,
  steerTurn: true,
  approveInteraction: true,
  interruptTurn: true,
  forkSession: false,
  renameSession: true,
  configureSession: true,
  createSession: true,
  deleteSession: true,
  queueMessage: true,
};

const CODEX_QUEUE_MAX_DISPLAY_BYTES = 900 * 1024;
const CODEX_QUEUE_MAX_SNAPSHOT_BYTES = 1_048_576;
const CODEX_QUEUE_PAGE_LIMIT = 100;
const CODEX_QUEUE_MAX_PAGES = 20;
const CODEX_QUEUE_CHANGED_DEBOUNCE_MS = 50;
const CODEX_QUEUE_QUERY_IDLE_MS = 60_000;
const CODEX_QUEUE_TRUNCATION_NOTE =
  "Truncated for display (read-only in Podium)";

const CODEX_CONFIG_CATALOG_TTL_MS = 60_000;
const CODEX_MAX_TASK_OUTPUT_BUFFERS = 64;
const CODEX_MAX_DISK_SHELL_OUTPUTS = 32;

/**
 * Matches Codex's canonical lowercase hyphenated UUID `ThreadId`.
 * Rust's `uuid::Uuid::parse_str` also accepts uppercase hyphenated and 32-hex
 * unhyphenated aliases; rejecting noncanonical forms prevents native
 * `thread/delete` from resolving an alias to a different key than Podium's
 * lock/runtime guards, cache cleanup, pin removal, and `session_removed` event.
 */
const CANONICAL_CODEX_THREAD_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NON_CANONICAL_UUID_ALIAS_RE =
  /^(?:[0-9a-fA-F]{32}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;

function isCanonicalCodexDeleteId(nativeId: string): boolean {
  if (!isSafeNativeId(nativeId)) {
    return false;
  }
  if (
    NON_CANONICAL_UUID_ALIAS_RE.test(nativeId) &&
    !CANONICAL_CODEX_THREAD_ID_RE.test(nativeId)
  ) {
    return false;
  }
  return true;
}

const CODEX_PERMISSION_MODES: readonly SessionConfigOption[] = [
  {
    value: "read-only",
    label: "Read-only",
    description: "Read-only sandbox; asks before privileged actions.",
  },
  {
    value: "workspace-write",
    label: "Workspace Write",
    description:
      "Write within workspace; asks before outside edits or network commands.",
  },
  {
    value: "full-access",
    label: "Full Access",
    description: "Disable sandbox and auto-approve commands without prompting.",
    dangerous: true,
  },
];

const CODEX_DEFAULT_EFFORTS: readonly SessionConfigOption[] = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "XHigh" },
  { value: "max", label: "Max" },
  { value: "ultra", label: "Ultra" },
];

const CODEX_VALID_EFFORTS = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);

const CODEX_FORK_SIDECAR_DIR = ".podium-forks";
const CODEX_FORK_CLOSE_TIMEOUT_MS = 2_000;
const CODEX_DELETE_RPC_TIMEOUT_MS = 30_000;
const CODEX_DELETE_CLOSE_TIMEOUT_MS = 5_000;
const CODEX_BG_TERMINALS_MAX_PAGES = 10;
const CODEX_BG_TERMINALS_PAGE_LIMIT = 100;
const CODEX_BG_TERMINALS_MAX_IDLE_ERRORS = 3;
const CODEX_BG_SHELL_ERROR_CEILING_MS = 30 * 60 * 1000;
const CODEX_ACTIVITY_COALESCE_MS = 500;
const CODEX_SHELL_SCOPE = new Set<"shell">(["shell"]);
const CODEX_SAFE_FORK_MODES = new Set(["read-only", "workspace-write"]);
const CODEX_ALL_PERMISSION_MODES = new Set([
  "read-only",
  "workspace-write",
  "full-access",
]);

interface CodexForkSidecar {
  safePermissionMode: "read-only" | "workspace-write";
  explicitPermissionMode?: "read-only" | "workspace-write" | "full-access";
  baseSize: number;
  forkedFrom: string;
  canonicalCwd: string;
  rolloutPath?: string;
  cwdIdentity?: SerializedCwdIdentity;
  createdAt: string;
}

function parseCodexForkSidecar(raw: string): CodexForkSidecar | undefined {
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
  const safePermissionMode = asString(rec.safePermissionMode);
  if (!safePermissionMode || !CODEX_SAFE_FORK_MODES.has(safePermissionMode)) {
    return undefined;
  }
  const explicitRaw = asString(rec.explicitPermissionMode);
  const explicitPermissionMode =
    explicitRaw && CODEX_ALL_PERMISSION_MODES.has(explicitRaw)
      ? (explicitRaw as "read-only" | "workspace-write" | "full-access")
      : undefined;
  const baseSize =
    typeof rec.baseSize === "number" &&
    Number.isSafeInteger(rec.baseSize) &&
    rec.baseSize >= 0
      ? rec.baseSize
      : 0;
  const forkedFrom = asString(rec.forkedFrom);
  if (!forkedFrom || !/^codex:[A-Za-z0-9._-]+$/.test(forkedFrom)) {
    return undefined;
  }
  const canonicalCwd = asString(rec.canonicalCwd) ?? "";
  const rolloutPath = asString(rec.rolloutPath);
  const createdAt = asString(rec.createdAt) ?? "";
  const parsedIdentity = parseSerializedCwdIdentity(
    rec.cwdIdentity,
    canonicalCwd || undefined,
  );
  return {
    safePermissionMode: safePermissionMode as "read-only" | "workspace-write",
    ...(explicitPermissionMode ? { explicitPermissionMode } : {}),
    baseSize,
    forkedFrom,
    canonicalCwd,
    ...(rolloutPath ? { rolloutPath } : {}),
    ...(parsedIdentity
      ? { cwdIdentity: serializeCwdIdentity(parsedIdentity) }
      : {}),
    createdAt,
  };
}

function readCodexConfigTomlSandbox(content: string): string | undefined {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) {
      continue;
    }
    if (line.startsWith("[")) {
      // Stop at first TOML table header so profile sections do not masquerade as top-level defaults.
      break;
    }
    const match = /^sandbox_mode\s*=\s*["']([^"']+)["']/.exec(line);
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  return undefined;
}

export function normalizeCodexPermissionMode(
  approvalPolicy: unknown,
  sandboxPolicy: unknown,
): string | undefined {
  const sandboxType =
    typeof sandboxPolicy === "string"
      ? sandboxPolicy
      : asString(asRecord(sandboxPolicy)?.type);
  const approval =
    typeof approvalPolicy === "string" ? approvalPolicy : undefined;

  if (
    sandboxType === "danger-full-access" ||
    sandboxType === "dangerFullAccess"
  ) {
    return "full-access";
  }
  if (sandboxType === "read-only" || sandboxType === "readOnly") {
    return "read-only";
  }
  if (sandboxType === "workspace-write" || sandboxType === "workspaceWrite") {
    return "workspace-write";
  }
  if (approval === "on-request" || approval === "untrusted") {
    return "workspace-write";
  }
  return undefined;
}

function codexPermissionModeToThreadStartArgs(permissionMode: string):
  | {
      approvalPolicy: "on-request" | "never";
      sandbox: "read-only" | "workspace-write" | "danger-full-access";
    }
  | undefined {
  switch (permissionMode) {
    case "read-only":
      return { approvalPolicy: "on-request", sandbox: "read-only" };
    case "workspace-write":
      return { approvalPolicy: "on-request", sandbox: "workspace-write" };
    case "full-access":
      return { approvalPolicy: "never", sandbox: "danger-full-access" };
    default:
      return undefined;
  }
}

function codexPermissionModeToTurnOverrides(
  permissionMode: string,
  options?: { confirmedApprovalPolicy?: string },
):
  | {
      approvalPolicy: "on-request" | "untrusted" | "never";
      sandboxPolicy:
        | { type: "readOnly" }
        | { type: "workspaceWrite" }
        | { type: "dangerFullAccess" };
    }
  | undefined {
  const preservedApproval =
    options?.confirmedApprovalPolicy === "on-request" ||
    options?.confirmedApprovalPolicy === "untrusted" ||
    options?.confirmedApprovalPolicy === "never"
      ? options.confirmedApprovalPolicy
      : undefined;
  switch (permissionMode) {
    case "read-only":
      return {
        approvalPolicy: preservedApproval ?? "on-request",
        sandboxPolicy: { type: "readOnly" },
      };
    case "workspace-write":
      return {
        approvalPolicy: preservedApproval ?? "on-request",
        sandboxPolicy: { type: "workspaceWrite" },
      };
    case "full-access":
      return {
        approvalPolicy: preservedApproval ?? "never",
        sandboxPolicy: { type: "dangerFullAccess" },
      };
    default:
      return undefined;
  }
}

function codexPermissionModeRank(permissionMode: string | undefined): number {
  switch (permissionMode) {
    case "read-only":
      return 0;
    case "workspace-write":
      return 1;
    case "full-access":
      return 2;
    default:
      return -1;
  }
}

function extractTurnContextConfig(
  payload: Record<string, unknown>,
): SessionConfig {
  const config: SessionConfig = {};
  const model = asString(payload.model);
  if (model) {
    config.model = model;
  }
  const collab = asRecord(payload.collaboration_mode);
  const collabSettings = asRecord(collab?.settings);
  const effort =
    asString(payload.effort) ?? asString(collabSettings?.reasoning_effort);
  if (effort) {
    config.effort = effort;
  }
  const permissionMode = normalizeCodexPermissionMode(
    payload.approval_policy,
    payload.sandbox_policy,
  );
  if (permissionMode) {
    config.permissionMode = permissionMode;
  }
  return config;
}

function parseCodexModelsPage(raw: unknown): {
  models: SessionConfigOption[];
  nextCursor?: string;
} {
  const recRoot = asRecord(raw);
  const data = recRoot?.data;
  if (!Array.isArray(data)) {
    return { models: [] };
  }
  const out: SessionConfigOption[] = [];
  const seen = new Set<string>();
  for (const item of data) {
    const rec = asRecord(item);
    if (!rec || rec.hidden === true) {
      continue;
    }
    const value = asString(rec.model) ?? asString(rec.id);
    if (!value || seen.has(value)) {
      continue;
    }
    seen.add(value);
    const label = asString(rec.displayName) ?? value;
    const description = stripModelPricingText(asString(rec.description));
    const hasExplicitEfforts = Array.isArray(rec.supportedReasoningEfforts);
    const rawEfforts = hasExplicitEfforts
      ? (rec.supportedReasoningEfforts as unknown[])
      : [];
    const supportedEfforts: string[] = [];
    for (const eff of rawEfforts) {
      const effVal = asString(asRecord(eff)?.reasoningEffort);
      if (effVal && !supportedEfforts.includes(effVal)) {
        supportedEfforts.push(effVal);
      }
    }
    const defaultEffort = asString(rec.defaultReasoningEffort);
    out.push({
      value,
      label,
      ...(description ? { description } : {}),
      ...(hasExplicitEfforts ? { supportedEfforts } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
    });
  }
  const nextCursor = asString(recRoot?.nextCursor);
  return { models: out, ...(nextCursor ? { nextCursor } : {}) };
}

const DEFAULT_LIST_LIMIT = 50;
const DIRECT_LOOKUP_LIMIT = 200;
const RUNNING_RECENCY_MS = 2 * 60 * 1000;
const WATCH_DEBOUNCE_MS = 150;
const FALLBACK_POLL_MS = 2_000;
const DEFAULT_MANAGED_IDLE_TIMEOUT_MS = 60_000;
const CODEX_TIMEOUT_RECONCILE_GRACE_MS = 10_000;
const IDLE_UNCONFIRMED =
  "Podium couldn't confirm that Codex is idle. Check the original session, then retry.";
const BUSY_LOCK_REASON = "Open in another Codex window — live watch only";
const CLI_MISSING_REASON = "Codex CLI not found on PATH — live watch only";
const CROSS_OS_REASON =
  "Codex home is on a cross-OS mount — live watch only (create/control disabled)";
const TITLE_MAX_LENGTH = MAX_SESSION_TITLE_LENGTH;
/**
 * Upper bound when reading prefix metadata from a rollout file for the session
 * list view. Real `codex-cli` rollouts embed base_instructions + AGENTS.md
 * before the first UserMessage (~35-120 KB), so we stream chunks until both
 * `session_meta` and the first user message are found, capped at this limit.
 */
const METADATA_SCAN_MAX_BYTES = 256 * 1024;
const METADATA_CHUNK_BYTES = 32 * 1024;
const TAIL_SCAN_READ_BYTES = 64 * 1024;
const ROLLOUT_FILE_PATTERN = /^rollout-.*\.jsonl$/;
const NUMERIC_DIR_PATTERN = /^\d+$/;

export interface CodexDriverOptions {
  /** Override function resolving the Codex home directory (defaults to CODEX_HOME or ~/.codex). */
  getCodexHome?: () => string;
  /** Override current time (for deterministic unit tests). */
  now?: () => number;
  /** Override platform for deterministic cross-platform tests. */
  platform?: NodeJS.Platform;
  /** Debounce window for fs.watch bursts (ms). */
  watchDebounceMs?: number;
  /** Fallback stat poll interval for actively watched files (ms). */
  fallbackPollMs?: number;
  /** Idle timeout (ms) before terminating a managed app-server child and releasing its writer lock. */
  managedIdleTimeoutMs?: number;
  /** Grace window (ms) before reconciling an uncertain timed-out `turn/start` child (default 10_000). */
  timeoutReconcileGraceMs?: number;
  /** Override `codex` CLI executable name/path. */
  codexCommand?: string;
  /** Override CLI availability probe (primarily for deterministic unit tests). */
  checkCliAvailable?: () => Promise<boolean>;
  /** Override CLI version probe (for deterministic unit tests). */
  getCliVersion?: () => Promise<string | undefined>;
  /** Override the platform-specific external writer probe in tests. */
  checkExternalWriter?: typeof codexWriter;
  /** Override the fail-closed delete writer probe in tests. */
  probeExternalWriterForDelete?: (
    home: string,
    id: string,
    options?: { ignorePid?: number },
  ) => Promise<CodexWriterProbeResult>;
  /** Override daemon socket existence probe (primarily for deterministic unit tests). */
  checkDaemonSocket?: (codexHome: string) => Promise<boolean>;
  /** Factory override for creating CodexAppServerClient instances (for unit tests). */
  createAppServerClient?: (
    options: CodexAppServerClientOptions,
  ) => CodexAppServerClient;
  /** Optional `JsonlTailer` limits (for unit tests exercising oversized transcripts). */
  tailerOptions?: JsonlTailerOptions;
}

interface CodexChildThreadState {
  label?: string;
  agentPath?: string;
  activeTurnId?: string;
  status: "running" | "idle" | "error";
  active: boolean;
  /** Most recent explicit runtime turn outcome (preserved across subsequent `thread/status/changed: idle`). */
  lastOutcome?: "completed" | "failed" | "cancelled";
  /** Timestamp (ms) when `lastOutcome` was recorded so newer runtime outcomes beat older disk records. */
  outcomeUpdatedAtMs?: number;
  startedAt?: string;
  endedAt?: string;
  /** File paths cached from child `item/started` / `item/fileChange/patchUpdated` keyed by itemId. */
  fileChangePathsByItemId: Map<string, string[]>;
}

interface CodexLiveBackgroundTerminal {
  key: string;
  nativeTaskId: string;
  itemId?: string;
  processId?: string;
  threadId: string;
  command: string;
  cwd?: string;
  startedAt: string;
}

interface ThreadRuntimeState {
  nativeId: string;
  mode: "attached" | "managed";
  client: CodexAppServerClient;
  connSeq: number;
  status: SessionStatus;
  activeTurnId?: string;
  /**
   * Confirmed `thread/settings/update` (or `thread/settings/updated`) values
   * that have not yet been observed in a subsequent rollout `turn_context` on
   * disk. Protects `runtimeConfigSnapshots` from being reverted by the active
   * turn's older `turn_context` and re-seeds `pendingConfigOverrides` if this
   * managed child idle-releases before another turn writes them to disk.
   */
  unpersistedSettings?: SessionConfig;
  /**
   * Fields whose live runtime state became uncertain after an ambiguous
   * mid-turn `thread/settings/update` failure (timeout / transport error) or
   * failed mid-turn pre-turn fork sidecar persistence while the running child
   * stays alive. Scoped per field so e.g. an effort-only timeout never rewrites
   * an untouched `approvalPolicy: "untrusted"` thread.
   */
  uncertainSettingsFields?: Set<keyof SessionConfig>;
  /**
   * Last confirmed wire `approvalPolicy` on this live Codex runtime (e.g.
   * `"untrusted"` vs `"on-request"` vs `"never"`). Preserved across uncertain
   * permission recovery so a timed-out `read-only` edit on an `"untrusted"`
   * thread never weakens approval handling to `"on-request"`.
   */
  confirmedApprovalPolicy?: string;
  /**
   * True when cold `thread/resume` during `resumeSessionQueue` did not confirm
   * every requested override (including a pre-turn fork sidecar's required
   * sandbox), so an auto-started turn cannot be reconciled as cleanly configured.
   */
  unconfirmedResumeOverrides?: boolean;
  idleTimer?: NodeJS.Timeout;
  /** Monotonic generation incremented whenever `idleTimer` is cleared or rescheduled so superseded async release callbacks abort cleanly. */
  idleScheduleSeq: number;
  idleReleaseInFlight?: boolean;
  /** Consecutive failed `thread/backgroundTerminals/list` probes during idle release. */
  bgPollErrorCount?: number;
  /** Timestamp of the last successful `thread/backgroundTerminals/list` probe (bounds prolonged RPC outages on confirmed shells). */
  lastBgPollSuccessAtMs?: number;
  /** Serialized in-flight `thread/backgroundTerminals/list` poll promise for this runtime so overlapping polls never reconcile stale snapshots out of order. */
  bgPollChain?: Promise<unknown>;
  /** Runtime-confirmed background shells & child subagent threads owned by this managed runtime. */
  backgroundTasks: ManagedBackgroundTaskTracker;
  /** Live child subagent threads observed over this managed runtime's notifications/requests. */
  childThreads: Map<string, CodexChildThreadState>;
  /** Monotonic sequence incremented on every live shell `item/completed` so an in-flight `backgroundTerminals/list` poll ignores shells that completed while the RPC was awaiting. */
  bgShellCompletedSeq: number;
  /** Qualified shell keys (`itemId` or `${childThreadId}:${itemId}`) completed via live `item/completed` along with the `bgShellCompletedSeq` when they completed. */
  completedBgShellSeqByKey: Map<string, number>;
  /** Authoritative live background shells from the latest `thread/backgroundTerminals/list` poll. */
  liveBgTerminals: Map<string, CodexLiveBackgroundTerminal>;
  /** Bounded per-task live UTF-8 shell output ring buffers keyed by canonical `SessionTask.id`. */
  taskOutputBuffers: Map<string, BoundedTaskOutputBuffer>;
  /** Canonical shell `SessionTask.id`s confirmed as background shells (via live `backgroundTerminals/list` or background `item/completed`), retained alongside `taskOutputBuffers` until evicted so a final log refresh right after retirement never 404s before disk projection catches up. */
  confirmedBgShellTaskIds: Set<string>;
  /** Canonical shell `SessionTask.id`s whose live `taskOutputBuffers` entry was evicted due to capacity, so `readTaskOutput` does not misreport an evicted non-empty log as an empty silent shell. */
  evictedTaskOutputBufferIds: Set<string>;
  /** Set when `thread/backgroundTerminals/list` returns JSON-RPC `-32601` (unsupported). */
  bgTerminalsListUnsupported?: boolean;
  /** Set when `thread/backgroundTerminals/terminate` returns JSON-RPC `-32601` (unsupported). */
  bgTerminalsTerminateUnsupported?: boolean;
  /** Coalesced edge-triggered `session_upsert` timer for `activity` changes. */
  activityEmitTimer?: NodeJS.Timeout;
  /** Last emitted `SessionActivitySummary` snapshot for coalescing. */
  lastEmittedActivity?: SessionActivitySummary;
  /** File paths cached from `item/started` / `item/fileChange/patchUpdated` keyed by itemId. */
  fileChangePathsByItemId: Map<string, string[]>;
}

interface PendingInteractionEntry {
  pending: PendingInteraction;
  nativeId: string;
  /** Set when a child subagent thread's serverRequest was routed to its parent session. */
  childThreadId?: string;
  client: CodexAppServerClient;
  rpcId: string | number;
  method: string;
}

interface LockInfo {
  state: SessionLockState;
  reason?: string;
}

interface SessionIndexCache {
  filePath: string;
  mtimeMs: number;
  size: number;
  names: Map<string, string>;
}

const CODEX_MODEL_LIST_MAX_PAGES = 10;

function codexQuestionId(item: Record<string, unknown>): string | undefined {
  if (
    item.type !== "AgentMessage" ||
    item.delivery !== "async" ||
    !readQuestions("codex", "request_user_input_async", item)
  ) {
    return;
  }
  return asString(item.id);
}

interface RolloutMeta {
  historyParentId?: string;
  observedRequestId?: string;
  nativeId: string;
  cwd: string;
  source: string;
  createdAt: string;
  title: string;
  lastTurnSignal?: "running" | "idle";
  activeTurnId?: string;
  config?: SessionConfig;
  hasTurnContext: boolean;
  forkedFromId?: string;
  lineage?: SessionLineage;
  agentLabel?: string;
  diskUnknownCount?: number;
}

type DayRevisions = ReadonlyMap<string, readonly string[]>;

interface RolloutCandidate {
  filePath: string;
  dayRevisions: DayRevisions;
}

interface IndexedFile {
  filePath: string;
  historyParentId?: string;
  nativeId: string;
  mtimeMs: number;
  size: number;
  hasTurnContext: boolean;
  forkedFromId?: string;
  agentLabel?: string;
  diskUnknownCount?: number;
  session: UnifiedSession;
}

interface CreatedCodexSession {
  session: UnifiedSession;
  expectedRolloutPath?: string;
}

interface ActiveTailState {
  filePath: string;
  nativeId: string;
  tailer: JsonlTailer;
  normalizer: CodexRolloutNormalizer;
  journal: TurnJournal;
  events: UnifiedEvent[];
  session: UnifiedSession;
  lastMtimeMs: number;
  lastSize: number;
  initialized: boolean;
  awaitingRevisionHeader?: boolean;
  historyRetry?: { header: string; at: number; delay: number };
  reading: Promise<void> | null;
  pendingRead: boolean;
  pendingEmit: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function codexTurnError(error: unknown): string | undefined {
  const message = asString(asRecord(error)?.message)
    ?.replace(/\s+/g, " ")
    .trim();
  if (!message) {
    return;
  }

  // Desktop wraps the provider JSON in a stream error. The CLI includes the request URL.
  const text = message.replace(/, url: https?:\/\/.*$/i, "");
  const match = text.match(
    /^(?:stream disconnected before completion: )?(?:Request Failed: |unexpected status )(\d{3})\b(.*)$/i,
  );
  if (!match) {
    return text;
  }
  const [, code, detail] = match;
  const body = detail.trim().replace(/^[a-z ]+:\s*/i, "");
  if (body.startsWith("{")) {
    try {
      const reason = asString(asRecord(JSON.parse(body)?.error)?.message)
        ?.replace(/\s+/g, " ")
        .trim();
      if (reason) {
        return code + " " + reason;
      }
    } catch {
      // A provider can return plain text that starts with a brace.
    }
  }
  return (code + " " + body).trim();
}

function truncateTitle(text: string): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length <= TITLE_MAX_LENGTH) {
    return cleaned;
  }
  return `${cleaned.slice(0, TITLE_MAX_LENGTH - 1)}…`;
}

/**
 * Parses Codex's `<codexHome>/session_index.jsonl` into a map of `threadId -> name`.
 * Later entries for the same `id` overwrite earlier ones; an empty `thread_name`
 * clears the custom title override.
 */
export function parseCodexSessionIndex(content: string): Map<string, string> {
  const names = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const rec = asRecord(parsed);
    const id = asString(rec?.id)?.trim();
    if (!id) {
      continue;
    }
    const rawName = asString(rec?.thread_name);
    if (rawName === undefined) {
      continue;
    }
    const cleaned = truncateTitle(rawName);
    if (cleaned) {
      names.set(id, cleaned);
    } else {
      names.delete(id);
    }
  }
  return names;
}

function extractTextFromContent(content: unknown, role?: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part);
      continue;
    }
    const rec = asRecord(part);
    if (!rec) {
      continue;
    }
    const text =
      asString(rec.text) ??
      asString(rec.output_text) ??
      asString(rec.input_text);
    if (text) {
      parts.push(text);
    }
  }
  return role === "user"
    ? parts.filter((part) => !internalCodexContext(part.trim())).join("")
    : parts.join("");
}

function normalizeSource(
  source: unknown,
  originator: unknown,
  threadSource?: unknown,
): string {
  const src = asString(source)?.toLowerCase();
  const threadSrc = asString(threadSource)?.toLowerCase();
  // A spawned thread can share the Desktop or VS Code originator of its parent.
  if (
    src === "subagent" ||
    threadSrc === "subagent" ||
    asRecord(source)?.subagent
  ) {
    return "subagent";
  }
  const orig = asString(originator)?.trim().toLowerCase();
  if (src === "exec" || src === "sdk" || src === "sdk-cli") {
    return src;
  }
  // Codex Desktop also writes source: "vscode" in its rollout header.
  if (src === "desktop" || orig === "codex desktop") {
    return "desktop";
  }
  if (src === "vscode" || orig?.includes("vscode")) {
    return "vscode";
  }
  if (orig?.includes("desktop") || orig?.includes("app")) {
    return "desktop";
  }
  if (orig === "codex_exec") {
    return "exec";
  }
  if (src === "cli" || orig?.includes("cli") || orig?.includes("tui")) {
    return "cli";
  }
  if (src) {
    return src;
  }
  if (orig) {
    return orig;
  }
  return "cli";
}

function extractNativeIdFromFilename(filePath: string): string {
  const base = path.basename(filePath, ".jsonl");
  // rollout-2026-12-04T17-27-14-00000000-0000-4000-8000-000000000001
  const uuidMatch = base.match(
    /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i,
  );
  if (uuidMatch) {
    return uuidMatch[1];
  }
  return base.replace(/^rollout-/, "") || base;
}

function externalGoal(text: string): string | undefined {
  return (
    /^<external_goal_objective>([\s\S]+)<\/external_goal_objective>$/
      .exec(text)?.[1]
      .trim() || undefined
  );
}

function internalCodexContext(text: string): boolean {
  return /^<codex_internal_context(?:\s[^>]*)?>[\s\S]*<\/codex_internal_context>$/.test(
    text,
  );
}

function isBoilerplateUserMessage(text: string): boolean {
  const trimmed = text.trimStart();
  return (
    internalCodexContext(trimmed) ||
    trimmed.startsWith("# AGENTS.md instructions") ||
    trimmed.startsWith("<environment_context>") ||
    trimmed.startsWith("<INSTRUCTIONS>") ||
    trimmed.startsWith("<subagent_notification>")
  );
}

interface CodexCollabStateUpdate {
  state: SessionTaskState;
  resultSummary?: string;
  /** True for lifecycle-only `shutdown` events that must not overwrite an existing terminal outcome. */
  isShutdown?: boolean;
}

function parseCodexCollabAgentState(
  raw: unknown,
): CodexCollabStateUpdate | undefined {
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
    if (lower === "pending_init" || lower === "running") {
      return { state: "unknown" };
    }
    if (lower === "completed") {
      return { state: "completed" };
    }
    if (lower === "shutdown") {
      return { state: "cancelled", isShutdown: true };
    }
    if (
      lower === "errored" ||
      lower === "failed" ||
      lower === "error" ||
      lower === "not_found" ||
      lower === "notfound"
    ) {
      return { state: "failed" };
    }
    if (
      lower === "interrupted" ||
      lower === "cancelled" ||
      lower === "canceled"
    ) {
      return { state: "cancelled" };
    }
    return undefined;
  }
  const rec = asRecord(raw);
  if (!rec) {
    return undefined;
  }
  // Tagged enum forms written by Codex v1 rollouts:
  // `{ completed: "text" | null }`, `{ errored: "msg" }`, `{ failed: "msg" }`,
  // `{ not_found: ... }`, `{ interrupted: ... }`, `{ shutdown: ... }`, or
  // camelCase app-server shape `{ status: "completed", message: "text" }`.
  const statusStr = asString(rec.status)?.trim().toLowerCase();
  if (statusStr) {
    const base = parseCodexCollabAgentState(statusStr);
    const msg = asString(rec.message)?.trim();
    return base
      ? {
          ...base,
          ...(msg ? { resultSummary: truncateTaskMultiline(msg, 2000) } : {}),
        }
      : undefined;
  }
  if ("completed" in rec) {
    const msg = asString(rec.completed)?.trim();
    return {
      state: "completed",
      ...(msg ? { resultSummary: truncateTaskMultiline(msg, 2000) } : {}),
    };
  }
  if (
    "errored" in rec ||
    "failed" in rec ||
    "error" in rec ||
    "not_found" in rec ||
    "notFound" in rec
  ) {
    const msg = (
      asString(rec.errored) ??
      asString(rec.failed) ??
      asString(rec.error) ??
      asString(rec.not_found) ??
      asString(rec.notFound)
    )?.trim();
    return {
      state: "failed",
      ...(msg ? { resultSummary: truncateTaskMultiline(msg, 2000) } : {}),
    };
  }
  if ("interrupted" in rec || "cancelled" in rec || "canceled" in rec) {
    const msg = (
      asString(rec.interrupted) ??
      asString(rec.cancelled) ??
      asString(rec.canceled)
    )?.trim();
    return {
      state: "cancelled",
      ...(msg ? { resultSummary: truncateTaskMultiline(msg, 2000) } : {}),
    };
  }
  if ("shutdown" in rec) {
    return { state: "cancelled", isShutdown: true };
  }
  if ("pending_init" in rec || "running" in rec) {
    return { state: "unknown" };
  }
  return undefined;
}

function parseCodexSubagentNotification(
  rawText: string,
): { childId: string; update: CodexCollabStateUpdate } | undefined {
  const match =
    /^<subagent_notification>\s*([\s\S]*?)\s*<\/subagent_notification>$/.exec(
      rawText.trim(),
    );
  if (!match) {
    return undefined;
  }
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = asRecord(JSON.parse(match[1]));
  } catch {
    return undefined;
  }
  if (!parsed) {
    return undefined;
  }
  const childId =
    asString(parsed.agent_id)?.trim() ?? asString(parsed.agent_path)?.trim();
  if (!childId || !isSafeNativeId(childId)) {
    return undefined;
  }
  const update = parseCodexCollabAgentState(parsed.status);
  if (!update) {
    return undefined;
  }
  return { childId, update };
}

function isCodexCollabSpawnTool(tool: string | undefined): boolean {
  const lower = tool?.trim().toLowerCase();
  return lower === "spawn_agent" || lower === "spawnagent" || lower === "spawn";
}

function isCodexCollabSendInputTool(tool: string | undefined): boolean {
  const lower = tool?.trim().toLowerCase();
  return lower === "send_input" || lower === "sendinput";
}

function isCodexCollabResumeAgentTool(tool: string | undefined): boolean {
  const lower = tool?.trim().toLowerCase();
  return lower === "resume_agent" || lower === "resumeagent";
}

function isCodexCollabCloseTool(tool: string | undefined): boolean {
  const lower = tool?.trim().toLowerCase();
  return lower === "close_agent" || lower === "closeagent" || lower === "close";
}

function isCodexCollabCallSucceeded(item: Record<string, unknown>): boolean {
  const status = asString(item.status)?.trim().toLowerCase();
  return status === "completed";
}

function isCodexCollabTerminalState(
  state: SessionTaskState | undefined,
): state is "completed" | "failed" | "cancelled" {
  return state === "completed" || state === "failed" || state === "cancelled";
}

function extractCodexCollabReceiverInfo(item: Record<string, unknown>): {
  receiverIds: string[];
  nicknames: Map<string, string>;
} {
  const receiverIds: string[] = [];
  const seen = new Set<string>();
  const nicknames = new Map<string, string>();
  const addId = (raw: unknown): void => {
    const id = asString(raw)?.trim();
    if (id && isSafeNativeId(id) && !seen.has(id)) {
      seen.add(id);
      receiverIds.push(id);
    }
  };
  if (Array.isArray(item.receiver_thread_ids)) {
    for (const rawId of item.receiver_thread_ids) {
      addId(rawId);
    }
  }
  if (Array.isArray(item.receiverThreadIds)) {
    for (const rawId of item.receiverThreadIds) {
      addId(rawId);
    }
  }
  const rawAgents = Array.isArray(item.receiver_agents)
    ? item.receiver_agents
    : Array.isArray(item.receiverAgents)
      ? item.receiverAgents
      : [];
  for (const entry of rawAgents) {
    const rec = asRecord(entry);
    if (!rec) {
      continue;
    }
    const id = (asString(rec.thread_id) ?? asString(rec.threadId))?.trim();
    if (!id || !isSafeNativeId(id)) {
      continue;
    }
    addId(id);
    const nick = (
      asString(rec.agent_nickname) ??
      asString(rec.agentNickname) ??
      asString(rec.nickname)
    )?.trim();
    if (nick) {
      nicknames.set(id, nick);
    }
  }
  return { receiverIds, nicknames };
}

function parseMaybeJson(raw: unknown): unknown {
  if (typeof raw !== "string") {
    return raw;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return raw;
    }
  }
  return raw;
}

function formatToolOutput(raw: unknown): string {
  if (typeof raw === "string") {
    return raw;
  }
  if (Array.isArray(raw)) {
    const texts: string[] = [];
    for (const part of raw) {
      const rec = asRecord(part);
      const text = asString(rec?.text);
      if (text !== undefined) {
        texts.push(text);
      }
    }
    if (texts.length > 0) {
      return texts.join("\n");
    }
  }
  if (raw === undefined || raw === null) {
    return "";
  }
  try {
    return JSON.stringify(raw, null, 2);
  } catch {
    return String(raw);
  }
}

function formatShellCommand(command: unknown): string {
  if (typeof command === "string") {
    return command;
  }
  if (Array.isArray(command)) {
    const parts = command.filter((p): p is string => typeof p === "string");
    // Strip common `["/usr/bin/bash", "-lc", "..."]` shell wrapper for readability.
    if (
      parts.length === 3 &&
      /(?:^|[/\\])(?:ba|z|da|a)?sh$/i.test(parts[0]) &&
      (parts[1] === "-lc" || parts[1] === "-c")
    ) {
      return parts[2];
    }
    return parts.join(" ");
  }
  return "";
}

function truncateSummary(text: string, maxLen = 120): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLen) {
    return singleLine;
  }
  return `${singleLine.slice(0, maxLen - 1)}…`;
}

function classifyCommandExecution(
  parsedCmd: unknown,
  command: string,
): { kind: ToolKind; summary: string; meta?: Record<string, unknown> } {
  if (Array.isArray(parsedCmd) && parsedCmd.length > 0) {
    const entries = parsedCmd
      .map(asRecord)
      .filter((e): e is Record<string, unknown> => e !== undefined);

    if (entries.length > 0) {
      const types = new Set(entries.map((e) => asString(e.type) ?? "unknown"));

      if (types.size === 1 && types.has("read")) {
        const paths = entries
          .map((e) => asString(e.path) ?? asString(e.name))
          .filter((p): p is string => Boolean(p));
        const label = paths.length > 0 ? paths.join(", ") : command;
        return {
          kind: "file_read",
          summary: truncateSummary(`Read ${label}`),
          meta: paths.length > 0 ? { paths } : undefined,
        };
      }

      if (
        entries.every((e) => {
          const t = asString(e.type);
          return t === "search" || t === "list_files";
        })
      ) {
        const first = entries[0];
        const query = asString(first.query);
        const targetPath = asString(first.path);
        const label = query
          ? targetPath
            ? `Search "${query}" in ${targetPath}`
            : `Search "${query}"`
          : targetPath
            ? `List ${targetPath}`
            : command;
        return {
          kind: "search",
          summary: truncateSummary(label),
          meta: {
            ...(query ? { query } : {}),
            ...(targetPath ? { path: targetPath } : {}),
          },
        };
      }
    }
  }

  return {
    kind: "command",
    summary: truncateSummary(command || "shell"),
  };
}

function extractCodexSubagentLabel(
  payload: Record<string, unknown>,
): string | undefined {
  const subagent = asRecord(asRecord(payload.source)?.subagent);
  const spawn = asRecord(subagent?.thread_spawn);
  const nickname =
    asString(payload.agent_nickname)?.trim() ||
    asString(spawn?.agent_nickname)?.trim();
  const agentPath =
    asString(payload.agent_path)?.trim() || asString(spawn?.agent_path)?.trim();
  if (nickname && agentPath) {
    return `${nickname} (${agentPath})`;
  }
  return nickname || agentPath || undefined;
}

function extractCodexSubagentLineage(
  payload: Record<string, unknown>,
  source: string,
): SessionLineage | undefined {
  const subagent = asRecord(asRecord(payload.source)?.subagent);
  const spawn = asRecord(subagent?.thread_spawn);
  if (source !== "subagent" && !subagent && !spawn) {
    return undefined;
  }
  const rawParentId =
    asString(payload.parent_thread_id)?.trim() ||
    asString(spawn?.parent_thread_id)?.trim();
  const parentSessionId =
    rawParentId && isSafeNativeId(rawParentId)
      ? makeSessionId("codex", rawParentId)
      : undefined;
  const label = extractCodexSubagentLabel(payload);
  const agentPath =
    asString(payload.agent_path)?.trim() || asString(spawn?.agent_path)?.trim();
  const rawDepth = spawn?.depth ?? payload.depth;
  const depth =
    typeof rawDepth === "number" &&
    Number.isInteger(rawDepth) &&
    rawDepth >= 1 &&
    rawDepth <= 64
      ? rawDepth
      : undefined;
  return {
    ...(parentSessionId ? { parentSessionId } : {}),
    relation: "subagent",
    ...(label ? { label: truncateTaskSingleLine(label, 160) } : {}),
    ...(agentPath ? { agentPath: truncateTaskSingleLine(agentPath, 256) } : {}),
    ...(depth !== undefined ? { depth } : {}),
  };
}

function extractCodexSubagentHistoryStartOrdinal(
  payload: Record<string, unknown>,
): number | undefined {
  const raw = payload.subagent_history_start_ordinal;
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) {
    return raw;
  }
  return undefined;
}

const CODEX_COLLAB_COMPANION_TOOLS = new Set([
  "list_agents",
  "wait_agent",
  "wait",
  "send_message",
  "send_input",
  "close_agent",
  "resume_agent",
]);

function summarizeCodexCollabCompanion(
  lowerName: string,
  inputRec: Record<string, unknown> | undefined,
): string | undefined {
  const target =
    asString(inputRec?.target)?.trim() ||
    asString(inputRec?.agent_path)?.trim() ||
    asString(inputRec?.task_name)?.trim() ||
    asString(inputRec?.id)?.trim();
  if (target) {
    return truncateSummary(target);
  }
  const targets = Array.isArray(inputRec?.targets)
    ? inputRec.targets
        .filter(
          (item): item is string =>
            typeof item === "string" && item.trim().length > 0,
        )
        .map((item) => item.trim())
    : [];
  if (targets.length > 0) {
    return truncateSummary(targets.join(", "));
  }
  if (lowerName === "send_message" || lowerName === "send_input") {
    const msg =
      asString(inputRec?.message)?.trim() || asString(inputRec?.input)?.trim();
    if (msg) {
      return truncateSummary(msg);
    }
  }
  return undefined;
}

function classifyToolCall(
  name: string,
  namespace: string | undefined,
  parsedInput: unknown,
): { kind: ToolKind; summary?: string } {
  const lowerName = name.toLowerCase();
  const lowerNs = namespace?.toLowerCase() ?? "";
  const inputRec = asRecord(parsedInput);

  if (lowerNs === "collaboration") {
    if (lowerName === "spawn_agent" || lowerName === "spawn") {
      const taskName =
        asString(inputRec?.task_name)?.trim() ||
        asString(inputRec?.role)?.trim() ||
        asString(inputRec?.agent_type)?.trim();
      return {
        kind: "subagent",
        summary: taskName
          ? truncateSummary(`Spawn ${taskName}`)
          : `${namespace}.${name}`,
      };
    }
    if (CODEX_COLLAB_COMPANION_TOOLS.has(lowerName)) {
      const detail = summarizeCodexCollabCompanion(lowerName, inputRec);
      return {
        kind: "other",
        ...(detail ? { summary: detail } : {}),
      };
    }
    return {
      kind: "other",
      summary: namespace ? `${namespace}.${name}` : name,
    };
  }

  if (
    lowerName === "spawn_agent" ||
    lowerName === "spawn" ||
    lowerName === "task"
  ) {
    const taskName =
      asString(inputRec?.task_name)?.trim() ||
      asString(inputRec?.description)?.trim();
    return {
      kind: "subagent",
      summary: taskName
        ? truncateSummary(taskName)
        : namespace
          ? `${namespace}.${name}`
          : name,
    };
  }

  if (CODEX_COLLAB_COMPANION_TOOLS.has(lowerName)) {
    const detail = summarizeCodexCollabCompanion(lowerName, inputRec);
    return {
      kind: "other",
      ...(detail ? { summary: detail } : {}),
    };
  }

  if (lowerNs.startsWith("mcp") || lowerName.startsWith("mcp__")) {
    return { kind: "mcp", summary: namespace ? `${namespace}.${name}` : name };
  }

  if (
    lowerName === "apply_patch" ||
    lowerName.includes("edit") ||
    lowerName.includes("write_file") ||
    lowerName.includes("patch") ||
    lowerName.includes("replace")
  ) {
    const filePath =
      asString(inputRec?.path) ??
      asString(inputRec?.file_path) ??
      asString(inputRec?.file);
    return {
      kind: "file_edit",
      summary: filePath ? truncateSummary(`Edit ${filePath}`) : name,
    };
  }

  if (
    lowerName.includes("read_file") ||
    lowerName.includes("view_file") ||
    lowerName.includes("open_file") ||
    lowerName === "read"
  ) {
    const filePath =
      asString(inputRec?.path) ??
      asString(inputRec?.file_path) ??
      asString(inputRec?.file);
    return {
      kind: "file_read",
      summary: filePath ? truncateSummary(`Read ${filePath}`) : name,
    };
  }

  if (
    lowerName.includes("web") ||
    lowerName.includes("fetch") ||
    lowerName === "open_url"
  ) {
    const query = asString(inputRec?.query) ?? asString(inputRec?.url);
    return {
      kind: "web",
      summary: query ? truncateSummary(query) : name,
    };
  }

  if (
    lowerName.includes("grep") ||
    lowerName.includes("glob") ||
    lowerName.includes("search") ||
    lowerName.includes("find")
  ) {
    const query =
      asString(inputRec?.query) ??
      asString(inputRec?.pattern) ??
      asString(inputRec?.path);
    return {
      kind: "search",
      summary: query ? truncateSummary(`Search ${query}`) : name,
    };
  }

  if (
    lowerName === "exec_command" ||
    lowerName === "shell" ||
    lowerName === "bash" ||
    lowerName === "exec"
  ) {
    const cmd = asString(inputRec?.cmd) ?? asString(inputRec?.command);
    return {
      kind: "command",
      summary: cmd ? truncateSummary(cmd) : name,
    };
  }

  return {
    kind: "other",
    summary:
      namespace && namespace !== "functions" ? `${namespace}.${name}` : name,
  };
}

function normalizeAgentPhase(
  phase: unknown,
): AssistantMessagePhase | undefined {
  const value = asString(phase)?.toLowerCase();
  if (value === "commentary") {
    return "commentary";
  }
  if (value === "final_answer" || value === "final") {
    return "final";
  }
  return undefined;
}

function extractCodexDurationMs(
  durationObj: unknown,
  startedAtMs: unknown,
  completedAtMs: unknown,
): number | undefined {
  const rec = asRecord(durationObj);
  if (rec) {
    const secs = typeof rec.secs === "number" ? rec.secs : 0;
    const nanos = typeof rec.nanos === "number" ? rec.nanos : 0;
    const ms = Math.round(secs * 1000 + nanos / 1_000_000);
    if (Number.isFinite(ms) && ms >= 0) {
      return ms;
    }
  }
  if (
    typeof startedAtMs === "number" &&
    typeof completedAtMs === "number" &&
    completedAtMs >= startedAtMs
  ) {
    return Math.round(completedAtMs - startedAtMs);
  }
  return undefined;
}

function isoFromEpochMs(raw: unknown): string | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return undefined;
  }
  // Codex uses epoch seconds in some turn frames and epoch ms in item_completed records.
  const ms = raw < 10_000_000_000 ? raw * 1000 : raw;
  return new Date(ms).toISOString();
}

function hasCodexDelegationEnvelope(raw: string): boolean {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  const typeMatch = /^Message Type:\s*([A-Z0-9_-]+)/im.exec(normalized);
  if (typeMatch) {
    const msgType = typeMatch[1].toUpperCase();
    return (
      msgType === "NEW_TASK" ||
      msgType === "FOLLOW_UP" ||
      msgType === "USER_INPUT" ||
      msgType === "TASK" ||
      msgType === "MESSAGE"
    );
  }
  return /\nPayload:\s*\n[\s\S]+$/i.test(normalized);
}

function extractCodexAgentMessagePayload(
  raw: string,
  maxLength = 2000,
): string | undefined {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    return undefined;
  }
  const payloadMatch = /\nPayload:\s*\n([\s\S]+)$/i.exec(normalized);
  const body = payloadMatch?.[1] ?? normalized;
  return maxLength === Infinity
    ? body.trim() || undefined
    : truncateTaskMultiline(body, maxLength);
}

function extractYieldedCodexProcessIds(rawOutput: unknown): string[] {
  const found: string[] = [];
  const inspectText = (text: string): void => {
    const trimmed = text.trim();
    if (!trimmed) {
      return;
    }
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = asRecord(JSON.parse(trimmed));
        const val = asRecord(parsed?.value) ?? parsed;
        const sid = val?.session_id;
        const hasExitCode =
          val !== undefined &&
          val.exit_code !== undefined &&
          val.exit_code !== null;
        if (
          !hasExitCode &&
          (typeof sid === "number" || typeof sid === "string")
        ) {
          const sidStr = String(sid).trim();
          if (sidStr) {
            found.push(sidStr);
            return;
          }
        }
      } catch {
        // Fall through to text regex check.
      }
    }
    const runningMatch = /running with session\s+ID\s+([A-Za-z0-9._-]+)/gi;
    let m: RegExpExecArray | null;
    while ((m = runningMatch.exec(trimmed)) !== null) {
      if (m[1]) {
        found.push(m[1]);
      }
    }
  };
  if (typeof rawOutput === "string") {
    inspectText(rawOutput);
  } else if (Array.isArray(rawOutput)) {
    for (const part of rawOutput) {
      const rec = asRecord(part);
      const text = asString(rec?.text);
      if (text) {
        inspectText(text);
      }
    }
  }
  return found;
}

export interface CodexDiskTaskProjection {
  id: string;
  kind: "shell" | "subagent";
  nativeTaskId: string;
  label: string;
  detail?: string;
  resultSummary?: string;
  originCallId?: string;
  /** Completion `SubAgentActivity` item id (or `endedAt` fallback) that owns `resultSummary`. */
  lastTerminalItemId?: string;
  childSessionId?: string;
  agentPath?: string;
  /** True when the completed `CommandExecution` recorded non-empty `aggregated_output` cached for `readTaskOutput`. */
  hasOutput?: boolean;
  state: SessionTaskState;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  exitCode?: number;
}

function extractTurnId(payload: Record<string, unknown>): string | undefined {
  const direct = asString(payload.turn_id);
  if (direct) {
    return direct;
  }
  const passthrough = asRecord(
    payload.internal_chat_message_metadata_passthrough,
  );
  return asString(passthrough?.turn_id);
}

/**
 * Stateful line-by-line normalizer for a single Codex rollout JSONL file.
 *
 * Handles deduplication between `event_msg:item_completed` and legacy / mirror
 * `response_item` records, tracks pending tool calls, and maintains session
 * metadata + running/idle state.
 */
export class CodexRolloutNormalizer {
  private nextSeq = 1;
  private nativeId: string;
  private sawSessionMeta = false;
  private cwd = "";
  private source = "cli";
  private createdAt: string;
  private updatedAt: string;
  private title = "";
  private config: SessionConfig = {};
  private hasTurnContextFlag = false;
  private turnContextCount = 0;
  private forkedFromId: string | undefined;
  private lineage: SessionLineage | undefined;
  private subagentHistoryStartOrdinal: number | undefined;
  private nextRecordOrdinal = 0;
  private currentTurnId: string | undefined;
  private readonly started = new Map<string | undefined, number>();
  private ambiguousStart = false;
  private questionId?: string;
  private lastTurnSignal: "running" | "idle" | undefined;
  private sawItemCompletedMessages = false;
  private pendingGoal?: string;
  private lastGoalKey?: string;
  private turnGoal?: string;
  /** Call IDs emitted via `response_item` function_call/custom_tool_call so CommandExecution can supersede them. */
  private readonly pendingToolCalls = new Set<string>();
  /** Call IDs already finalized by `CommandExecution` so trailing `function_call_output` is not duplicated. */
  private readonly completedByCommandExec = new Set<string>();
  /** Unified-exec `session_id`s observed yielding to background in `exec` / `exec_command` tool outputs. */
  private readonly yieldedProcessIds = new Set<string>();
  /** Pending `spawn_agent` tool calls keyed by `call_id` so `SubAgentActivity` inherits label/description. */
  private readonly pendingSpawns = new Map<
    string,
    { label?: string; detail?: string; startedAt: string }
  >();
  /** Maps launching `spawn_agent` `call_id` -> `agent_thread_id` for attaching `task` refs on `function_call_output`. */
  private readonly spawnCallToChildThread = new Map<string, string>();
  /** Maps `agent_path` (e.g. `/root/run_shell`) -> `agent_thread_id` for correlating `agent_message` replies. */
  private readonly agentPathToChildThread = new Map<string, string>();
  /** Disk-projected background shells and subagent runs keyed by canonical `SessionTask.id`. */
  private readonly diskTasks = new Map<string, CodexDiskTaskProjection>();
  /** Bounded cache of completed background shell `aggregated_output` tails keyed by canonical `SessionTask.id`. */
  private readonly diskShellOutputs = new Map<
    string,
    BoundedTaskOutputBuffer
  >();
  /** Buffered fallback messages from `response_item:message` in case an older rollout has no `item_completed` events. */
  private readonly fallbackMessages: {
    beforeSeq: number;
    ts: string;
    turnId?: string;
    role: "user" | "assistant";
    id: string;
    text: string;
  }[] = [];

  constructor(fallbackNativeId: string, fallbackIsoTime: string) {
    this.nativeId = fallbackNativeId;
    this.createdAt = fallbackIsoTime;
    this.updatedAt = fallbackIsoTime;
  }

  get meta(): {
    nativeId: string;
    cwd: string;
    source: string;
    title: string;
    createdAt: string;
    updatedAt: string;
    lastTurnSignal?: "running" | "idle";
    hasTurnContext: boolean;
    turnContextCount: number;
    forkedFromId?: string;
  } {
    return {
      nativeId: this.nativeId,
      cwd: this.cwd,
      source: this.source,
      title: this.title,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      lastTurnSignal: this.lastTurnSignal,
      hasTurnContext: this.hasTurnContextFlag,
      turnContextCount: this.turnContextCount,
      ...(this.forkedFromId ? { forkedFromId: this.forkedFromId } : {}),
    };
  }

  /**
   * Feeds a single JSONL line and returns any newly produced `UnifiedEvent`s.
   * Malformed lines are skipped safely without throwing.
   */
  feedLine(line: string): UnifiedEvent[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return [];
    }

    const record = asRecord(parsed);
    if (!record) {
      return [];
    }

    const explicitOrdinal =
      typeof record.ordinal === "number" && Number.isFinite(record.ordinal)
        ? record.ordinal
        : undefined;
    const recordOrdinal = explicitOrdinal ?? this.nextRecordOrdinal;
    this.nextRecordOrdinal = recordOrdinal + 1;

    const recordType = asString(record.type);
    const ts = asString(record.timestamp) ?? this.updatedAt;
    if (ts) {
      this.updatedAt = ts;
    }
    const payload = asRecord(record.payload);
    if (!payload) {
      return [];
    }

    const skipCopiedParentHistory =
      this.subagentHistoryStartOrdinal !== undefined &&
      recordOrdinal < this.subagentHistoryStartOrdinal;

    switch (recordType) {
      case "session_meta":
        // A child rollout can include the parent's header in its copied history.
        // Match scanRolloutMetadata so replay cannot reassign the parent's file.
        if (!this.sawSessionMeta) {
          this.sawSessionMeta = true;
          this.handleSessionMeta(payload, ts);
        }
        return [];
      case "turn_context": {
        this.hasTurnContextFlag = true;
        this.turnContextCount += 1;
        const extracted = extractTurnContextConfig(payload);
        if (extracted.model) {
          this.config.model = extracted.model;
        }
        if (extracted.effort) {
          this.config.effort = extracted.effort;
        }
        if (extracted.permissionMode) {
          this.config.permissionMode = extracted.permissionMode;
        }
        return [];
      }
      case "event_msg":
        if (skipCopiedParentHistory) {
          return [];
        }
        return this.handleEventMsg(payload, ts, asString(record.timestamp));
      case "response_item":
        if (skipCopiedParentHistory) {
          return [];
        }
        return this.handleResponseItem(payload, ts, asString(record.timestamp));
      default:
        return [];
    }
  }

  /**
   * If a rollout contained no `event_msg:item_completed` messages (older Codex
   * schema), flush any buffered `response_item:message` user/assistant turns.
   */
  flushFallbackMessages(batch: UnifiedEvent[] = []): UnifiedEvent[] {
    if (this.sawItemCompletedMessages || !this.fallbackMessages.length) {
      return batch;
    }
    // Tool and status events were normalized immediately. Interleave buffered
    // prompts in file order before publishing any sequence from this read.
    const merged: UnifiedEvent[] = [];
    let i = 0;
    let seq = this.nextSeq - batch.length;
    for (const msg of this.fallbackMessages) {
      while (i < batch.length && batch[i].seq < msg.beforeSeq) {
        merged.push({ ...batch[i++], seq: seq++ });
      }
      if (msg.role === "user" && !this.title) {
        this.title = truncateTitle(msg.text);
      }
      merged.push({
        seq: seq++,
        ts: msg.ts,
        ...(msg.turnId ? { turnId: msg.turnId } : {}),
        type: msg.role === "user" ? "user_message" : "assistant_text",
        id: msg.id,
        text: msg.text,
      });
    }
    while (i < batch.length) {
      merged.push({ ...batch[i++], seq: seq++ });
    }
    this.nextSeq = seq;
    this.fallbackMessages.length = 0;
    return merged;
  }

  // A revision can switch from legacy response items to completed messages.
  // Keep sequence numbers and turn state, but detect mirrors per physical file.
  beginRevision(): void {
    this.sawItemCompletedMessages = false;
    this.sawSessionMeta = false;
  }

  getProjectedDiskTasks(): CodexDiskTaskProjection[] {
    return Array.from(this.diskTasks.values());
  }

  getDiskShellOutput(taskId: string): BoundedTaskOutputBuffer | undefined {
    return this.diskShellOutputs.get(taskId);
  }

  buildSession(mtimeMs: number, nowMs: number): UnifiedSession {
    const status = inferSessionStatus(this.lastTurnSignal, mtimeMs, nowMs);
    const updatedIso =
      mtimeMs > 0 ? new Date(mtimeMs).toISOString() : this.updatedAt;
    const sessionConfig = mergeConfigValues(this.config);
    const isSubagent =
      this.source === "subagent" || this.lineage?.relation === "subagent";
    return {
      id: makeSessionId("codex", this.nativeId),
      agentId: "codex",
      nativeId: this.nativeId,
      title:
        this.title ||
        (isSubagent ? this.lineage?.label : undefined) ||
        "Untitled Codex Session",
      ...(this.questionId ? { observedRequestId: this.questionId } : {}),
      cwd: this.cwd,
      source: this.source,
      controlMode: "discovered",
      status,
      ...((status === "running" || this.questionId) && this.currentTurnId
        ? { activeTurnId: this.currentTurnId }
        : {}),
      capabilities: isSubagent
        ? { ...READ_ONLY_SUBAGENT_CAPABILITIES }
        : { ...READ_ONLY_CODEX_CAPABILITIES },
      ...(sessionConfig ? { config: sessionConfig } : {}),
      ...(this.forkedFromId
        ? { forkedFrom: makeSessionId("codex", this.forkedFromId) }
        : {}),
      ...(this.lineage ? { lineage: { ...this.lineage } } : {}),
      createdAt: this.createdAt,
      updatedAt: updatedIso,
    };
  }

  private handleSessionMeta(
    payload: Record<string, unknown>,
    ts: string,
  ): void {
    const id = asString(payload.id) ?? asString(payload.session_id);
    if (id) {
      this.nativeId = id;
    }
    const cwd = asString(payload.cwd);
    if (cwd) {
      this.cwd = cwd;
    }
    this.source = normalizeSource(
      payload.source,
      payload.originator,
      payload.thread_source,
    );
    const rawLineage = extractCodexSubagentLineage(payload, this.source);
    this.lineage = rawLineage
      ? { ...rawLineage, taskId: sanitizeTaskId("sub", this.nativeId) }
      : undefined;
    this.subagentHistoryStartOrdinal =
      extractCodexSubagentHistoryStartOrdinal(payload);
    const created = asString(payload.timestamp) ?? ts;
    if (created) {
      this.createdAt = created;
    }
    const forkedFrom = asString(payload.forked_from_id);
    if (
      this.source !== "subagent" &&
      forkedFrom &&
      isSafeNativeId(forkedFrom)
    ) {
      this.forkedFromId = forkedFrom;
    }
  }

  private goalMessage(
    objective: string,
    ts: string,
    turnId?: string,
  ): UnifiedEvent[] {
    if (this.turnGoal === objective) {
      return [];
    }
    this.turnGoal = objective;
    this.pendingGoal = undefined;
    const text = "/goal " + objective;
    if (!this.title) {
      this.title = truncateTitle(text);
    }
    const id =
      "goal_" +
      createHash("sha256")
        .update(JSON.stringify([turnId, ts, objective]))
        .digest("hex");
    return [
      { type: "user_message", seq: this.nextSeq++, id, ts, turnId, text },
    ];
  }

  private identifyAnonymousStart(turnId: string | undefined): void {
    const start = this.started.get(undefined);
    if (
      !turnId ||
      start === undefined ||
      this.ambiguousStart ||
      this.started.size !== 1
    ) {
      return;
    }
    this.started.delete(undefined);
    this.started.set(turnId, start);
    this.currentTurnId = turnId;
  }

  private handleEventMsg(
    payload: Record<string, unknown>,
    ts: string,
    recordedAt?: string,
  ): UnifiedEvent[] {
    const eventType = asString(payload.type);
    // Desktop sets an objective just before task_started. Usage and status updates are not prompts.
    if (eventType === "thread_goal_cleared") {
      this.pendingGoal = undefined;
      this.lastGoalKey = undefined;
      return [];
    }
    if (eventType === "thread_goal_updated") {
      const goal = asRecord(payload.goal);
      if (
        !goal ||
        (payload.threadId && payload.threadId !== this.nativeId) ||
        (goal.threadId && goal.threadId !== this.nativeId)
      ) {
        return [];
      }
      const objective = asString(goal.objective)?.trim();
      if (goal.status !== "active" || !objective) {
        this.pendingGoal = undefined;
        return [];
      }
      const key = JSON.stringify([goal.createdAt, objective]);
      if (
        this.lastGoalKey !== key &&
        this.lastTurnSignal !== "running" &&
        payload.origin !== "automatic"
      ) {
        this.pendingGoal = objective;
      }
      this.lastGoalKey = key;
      return [];
    }
    const nativeTurn = extractTurnId(payload);
    const turnId =
      nativeTurn ??
      (eventType === "task_started" ? undefined : this.currentTurnId);
    const terminal =
      eventType === "task_complete" || eventType === "turn_aborted";
    const delayed =
      terminal && turnId && this.currentTurnId && turnId !== this.currentTurnId;
    if (eventType === "task_started" || !this.currentTurnId) {
      this.currentTurnId = turnId;
    }
    if (eventType === "task_started") {
      if (this.started.has(turnId)) {
        this.ambiguousStart = true;
      } else {
        this.started.set(turnId, Date.parse(recordedAt ?? ""));
      }
      this.lastTurnSignal = "running";
      this.turnGoal = undefined;
      this.questionId = undefined;
      return [
        {
          seq: this.nextSeq++,
          ts,
          ...(turnId ? { turnId } : {}),
          type: "turn_status",
          status: "running",
        },
        ...(this.pendingGoal
          ? this.goalMessage(this.pendingGoal, ts, turnId)
          : []),
      ];
    }

    if (terminal) {
      // An inherited ID cannot disambiguate a delayed end from another turn.
      const identified =
        !!nativeTurn ||
        (this.started.size === 1 &&
          this.started.has(turnId) &&
          !this.ambiguousStart);
      const start = this.started.get(turnId);
      if (identified) {
        this.started.delete(turnId);
        if (!this.started.size) {
          this.ambiguousStart = false;
        }
      }
      const duration =
        typeof payload.duration_ms === "number" && payload.duration_ms > 0
          ? payload.duration_ms
          : Date.parse(recordedAt ?? "") - (start ?? NaN);
      const error =
        eventType === "task_complete"
          ? codexTurnError(payload.error)
          : undefined;
      if (!delayed && identified) {
        this.questionId = undefined;
        this.lastTurnSignal = "idle";
      }
      return [
        {
          seq: this.nextSeq++,
          ts,
          ...(identified && turnId ? { turnId } : {}),
          type: "turn_status",
          status: "idle",
          ...(identified
            ? {
                completion: {
                  outcome:
                    eventType === "turn_aborted"
                      ? "interrupted"
                      : error || payload.error
                        ? "failed"
                        : "completed",
                  ...(Number.isSafeInteger(duration) && duration > 0
                    ? { durationMs: duration }
                    : {}),
                },
              }
            : {}),
          ...(eventType === "turn_aborted" ? { aborted: true } : {}),
          ...(error ? { error } : {}),
        },
      ];
    }

    if (eventType !== "item_completed") {
      return [];
    }

    const item = asRecord(payload.item);
    if (!item) {
      return [];
    }
    const itemType = asString(item.type);
    const itemId = asString(item.id) ?? `item_${this.nextSeq}`;

    switch (itemType) {
      case "UserMessage": {
        this.identifyAnonymousStart(nativeTurn);
        this.questionId = undefined;
        this.sawItemCompletedMessages = true;
        this.fallbackMessages.length = 0;
        const text = extractTextFromContent(item.content, "user").trim();
        const goal = externalGoal(text);
        if (goal) {
          return this.goalMessage(goal, ts, turnId);
        }
        if (
          !text ||
          internalCodexContext(text) ||
          (this.turnGoal && text === "/goal " + this.turnGoal)
        ) {
          return [];
        }
        if (!this.title) {
          this.title = truncateTitle(text);
        }
        const clientId = matchesCodexReply(item.content, text)
          ? asString(item.client_id)
          : undefined;
        return [
          {
            seq: this.nextSeq++,
            ts,
            ...(turnId ? { turnId } : {}),
            type: "user_message",
            ...(clientId ? { clientId } : {}),
            id: itemId,
            text,
          },
        ];
      }

      case "AgentMessage": {
        this.questionId = codexQuestionId(item) ?? this.questionId;
        this.sawItemCompletedMessages = true;
        this.fallbackMessages.length = 0;
        const text = extractTextFromContent(item.content);
        if (!text.trim()) {
          return [];
        }
        const phase = normalizeAgentPhase(item.phase);
        return [
          {
            seq: this.nextSeq++,
            ts,
            ...(turnId ? { turnId } : {}),
            type: "assistant_text",
            id: itemId,
            text,
            ...(phase ? { phase } : {}),
          },
        ];
      }

      case "Reasoning": {
        const summary = Array.isArray(item.summary_text)
          ? item.summary_text
              .filter((s): s is string => typeof s === "string")
              .join("\n")
              .trim()
          : "";
        const raw = Array.isArray(item.raw_content)
          ? item.raw_content
              .filter((s): s is string => typeof s === "string")
              .join("\n")
              .trim()
          : "";
        const text = summary || raw;
        if (!text) {
          return [];
        }
        return [
          {
            seq: this.nextSeq++,
            ts,
            ...(turnId ? { turnId } : {}),
            type: "assistant_thinking",
            id: itemId,
            text,
          },
        ];
      }

      case "SubAgentActivity": {
        const childThreadId = asString(item.agent_thread_id);
        if (!childThreadId || !isSafeNativeId(childThreadId)) {
          return [];
        }
        const activityKind = asString(item.kind)?.toLowerCase();
        const taskId = sanitizeTaskId("sub", childThreadId);
        const childSessionId = makeSessionId("codex", childThreadId);
        const agentPath = asString(item.agent_path)?.trim();
        const model = asString(item.model)?.trim();
        if (agentPath) {
          this.agentPathToChildThread.set(agentPath, childThreadId);
        }
        const existing = this.diskTasks.get(taskId);
        const spawnInfo =
          activityKind === "started"
            ? this.pendingSpawns.get(itemId)
            : undefined;
        if (activityKind === "started" && itemId) {
          this.spawnCallToChildThread.set(itemId, childThreadId);
        }
        const startedAt =
          activityKind === "started"
            ? (spawnInfo?.startedAt ??
              isoFromEpochMs(payload.started_at_ms) ??
              ts)
            : (existing?.startedAt ??
              spawnInfo?.startedAt ??
              isoFromEpochMs(payload.started_at_ms) ??
              ts);
        const completedAt = isoFromEpochMs(payload.completed_at_ms) ?? ts;
        const fallbackPathLabel = agentPath
          ? agentPath.replace(/^\/root\//, "") || agentPath
          : undefined;
        const label =
          existing?.label ||
          spawnInfo?.label ||
          fallbackPathLabel ||
          "Subagent";
        const detail =
          existing?.detail ||
          spawnInfo?.detail ||
          (model && agentPath ? `${model} · ${agentPath}` : model || agentPath);

        let nextState: SessionTaskState = existing?.state ?? "unknown";
        let endedAt = existing?.endedAt;
        let durationMs = existing?.durationMs;
        let resultSummary = existing?.resultSummary;
        let lastTerminalItemId = existing?.lastTerminalItemId;
        const isTerminalActivity =
          activityKind === "completed" ||
          activityKind === "failed" ||
          activityKind === "cancelled" ||
          activityKind === "canceled" ||
          activityKind === "interrupted";
        let isDistinctCompletion = false;
        if (activityKind === "started") {
          nextState = "unknown";
          endedAt = undefined;
          durationMs = undefined;
          resultSummary = undefined;
          lastTerminalItemId = undefined;
        } else if (isTerminalActivity) {
          // A distinct terminal `SubAgentActivity` (e.g. a resumed child turn
          // completing or failing without a preceding `started` record on disk)
          // starts a new completion epoch — clear any previous run's summary
          // unless this record duplicates the exact same completion item.
          isDistinctCompletion = Boolean(
            existing &&
            ((itemId &&
              existing.lastTerminalItemId &&
              existing.lastTerminalItemId !== itemId) ||
              (!itemId &&
                existing.endedAt &&
                completedAt &&
                existing.endedAt !== completedAt) ||
              (existing.endedAt &&
                !existing.lastTerminalItemId &&
                completedAt &&
                existing.endedAt !== completedAt)),
          );
          if (isDistinctCompletion) {
            resultSummary = undefined;
            durationMs = undefined;
          }
          nextState =
            activityKind === "completed"
              ? "completed"
              : activityKind === "failed"
                ? "failed"
                : "cancelled";
          endedAt = completedAt;
          if (itemId) {
            lastTerminalItemId = itemId;
          }
        }
        const terminalRecordStart =
          isDistinctCompletion &&
          payload.started_at_ms !== undefined &&
          payload.completed_at_ms !== undefined &&
          payload.started_at_ms !== payload.completed_at_ms
            ? isoFromEpochMs(payload.started_at_ms)
            : undefined;
        const resolvedStartedAt =
          activityKind === "started"
            ? startedAt
            : isDistinctCompletion
              ? terminalRecordStart
              : startedAt;
        if (endedAt && resolvedStartedAt) {
          const delta = Date.parse(endedAt) - Date.parse(resolvedStartedAt);
          if (Number.isFinite(delta) && delta >= 0) {
            durationMs = Math.round(delta);
          }
        }
        this.diskTasks.set(taskId, {
          id: taskId,
          kind: "subagent",
          nativeTaskId: childThreadId,
          label,
          ...(detail ? { detail } : {}),
          ...(resultSummary ? { resultSummary } : {}),
          ...(activityKind === "started" && itemId
            ? { originCallId: itemId }
            : existing?.originCallId
              ? { originCallId: existing.originCallId }
              : {}),
          ...(lastTerminalItemId ? { lastTerminalItemId } : {}),
          childSessionId,
          ...(agentPath || existing?.agentPath
            ? { agentPath: agentPath ?? existing?.agentPath }
            : {}),
          state: nextState,
          ...(resolvedStartedAt ? { startedAt: resolvedStartedAt } : {}),
          ...(endedAt ? { endedAt } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
        });
        return [];
      }

      case "CollabAgentToolCall": {
        // Codex CLI's `multi_agent_v1` writes `CollabAgentToolCall` items
        // instead of `SubAgentActivity`. Project spawn/resume/wait/close
        // updates into `diskTasks` and bind `spawnCallToChildThread` so inline
        // subagent cards expose `Open` and disk-only rollouts preserve task state.
        const toolName = asString(item.tool);
        const isSpawn = isCodexCollabSpawnTool(toolName);
        const isSendInput = isCodexCollabSendInputTool(toolName);
        const isResumeAgent = isCodexCollabResumeAgentTool(toolName);
        const isResume = isSendInput || isResumeAgent;
        const isClose = isCodexCollabCloseTool(toolName);
        const callSucceeded = isCodexCollabCallSucceeded(item);
        const { receiverIds, nicknames } = extractCodexCollabReceiverInfo(item);
        if (receiverIds.length === 0) {
          return [];
        }
        const agentsStates = asRecord(item.agents_states ?? item.agentsStates);
        const prompt = asString(item.prompt)?.trim();
        const model = asString(item.model)?.trim();
        const startedIso = isoFromEpochMs(payload.started_at_ms) ?? ts;
        const completedIso = isoFromEpochMs(payload.completed_at_ms) ?? ts;
        const collabTerminalKey = itemId ? `collab:${itemId}` : undefined;

        if (isSpawn && itemId && receiverIds.length === 1) {
          this.spawnCallToChildThread.set(itemId, receiverIds[0]);
        }

        const spawnInfo =
          isSpawn && itemId ? this.pendingSpawns.get(itemId) : undefined;

        for (const childThreadId of receiverIds) {
          const taskId = sanitizeTaskId("sub", childThreadId);
          const childSessionId = makeSessionId("codex", childThreadId);
          const existing = this.diskTasks.get(taskId);
          const nickname = nicknames.get(childThreadId);
          const stateUpdate = agentsStates
            ? parseCodexCollabAgentState(agentsStates[childThreadId])
            : undefined;
          const parsedState = stateUpdate?.state;
          const isTerminalState = isCodexCollabTerminalState(parsedState);
          const isActiveState = parsedState === "unknown";
          const existingIsTerminal = isCodexCollabTerminalState(
            existing?.state,
          );

          // A successful `close_agent` can report the child's pre-shutdown
          // state (`running` / `pending_init`). Never reopen or leave it
          // unresolved: preserve any prior terminal outcome, otherwise cancel.
          if (isClose) {
            if (!callSucceeded) {
              continue;
            }
            if (!existing && !isTerminalState && !isActiveState) {
              continue;
            }
            const label = nickname || existing?.label || "Subagent";
            const detail = existing?.detail || model;
            const startedAt = existing?.startedAt ?? startedIso;
            let nextState: SessionTaskState;
            let endedAt: string;
            let durationMs = existing?.durationMs;
            let resultSummary = existing?.resultSummary;
            let lastTerminalItemId = existing?.lastTerminalItemId;

            if (existingIsTerminal) {
              nextState = existing!.state;
              endedAt = existing?.endedAt ?? completedIso;
              if (stateUpdate?.resultSummary && !resultSummary) {
                resultSummary = stateUpdate.resultSummary;
              }
            } else if (isTerminalState && stateUpdate) {
              nextState = parsedState;
              endedAt = completedIso;
              resultSummary = stateUpdate.resultSummary ?? resultSummary;
              lastTerminalItemId = collabTerminalKey;
            } else {
              nextState = "cancelled";
              endedAt = completedIso;
              lastTerminalItemId = collabTerminalKey;
            }
            if (endedAt && startedAt) {
              const delta = Date.parse(endedAt) - Date.parse(startedAt);
              if (Number.isFinite(delta) && delta >= 0) {
                durationMs = Math.round(delta);
              }
            }
            this.diskTasks.set(taskId, {
              id: taskId,
              kind: "subagent",
              nativeTaskId: childThreadId,
              label,
              ...(detail ? { detail } : {}),
              ...(resultSummary ? { resultSummary } : {}),
              ...(existing?.originCallId
                ? { originCallId: existing.originCallId }
                : {}),
              ...(lastTerminalItemId ? { lastTerminalItemId } : {}),
              childSessionId,
              ...(existing?.agentPath ? { agentPath: existing.agentPath } : {}),
              state: nextState,
              ...(startedAt ? { startedAt } : {}),
              ...(endedAt ? { endedAt } : {}),
              ...(durationMs !== undefined ? { durationMs } : {}),
            });
            continue;
          }

          // Reopen a completed child when a successful `send_input` starts a
          // new turn or a non-close collab call observes an active `running` /
          // `pending_init` state on the same thread. `resume_agent` only
          // reopens when it reports an active state (`isActiveState`), since
          // loading an already-finished child without input does not start a turn.
          const isReopen =
            !isSpawn &&
            (isActiveState ||
              (isSendInput && callSucceeded && !isTerminalState)) &&
            Boolean(
              existing ? existingIsTerminal : isSendInput && callSucceeded,
            );

          if (
            !isSpawn &&
            !(isSendInput && callSucceeded) &&
            !existing &&
            !isTerminalState &&
            !isActiveState
          ) {
            continue;
          }

          // `resume_agent` returns an already-loaded child's unchanged
          // terminal status without starting a new turn — treat it like a
          // terminal observation rather than a new run so original timing and
          // summary stay intact. Only `send_input` represents a new turn.
          const isNewRunTerminal =
            isSendInput && callSucceeded && isTerminalState;
          const label =
            nickname || existing?.label || spawnInfo?.label || "Subagent";
          const detail =
            (isResume && prompt
              ? truncateTaskSingleLine(prompt, 240)
              : undefined) ||
            existing?.detail ||
            spawnInfo?.detail ||
            (prompt ? truncateTaskSingleLine(prompt, 240) : undefined) ||
            model;
          let startedAt: string | undefined = isSpawn
            ? (spawnInfo?.startedAt ?? startedIso)
            : isReopen || isNewRunTerminal
              ? startedIso
              : (existing?.startedAt ?? startedIso);
          let nextState: SessionTaskState = existing?.state ?? "unknown";
          let endedAt = existing?.endedAt;
          let durationMs = existing?.durationMs;
          let resultSummary = existing?.resultSummary;
          let lastTerminalItemId = existing?.lastTerminalItemId;

          if (isSpawn) {
            nextState = parsedState ?? "unknown";
            if (!isTerminalState) {
              endedAt = undefined;
              durationMs = undefined;
              resultSummary = undefined;
              lastTerminalItemId = undefined;
            } else {
              endedAt = completedIso;
              resultSummary = stateUpdate?.resultSummary;
              lastTerminalItemId = collabTerminalKey;
            }
          } else if (isReopen) {
            nextState = "unknown";
            endedAt = undefined;
            durationMs = undefined;
            resultSummary = undefined;
            lastTerminalItemId = undefined;
          } else if (isTerminalState && stateUpdate) {
            // Lifecycle-only `shutdown` observations (e.g. from `wait` or
            // `resume_agent` after `close_agent`) must not overwrite an
            // already-finished child's outcome, timing, or summary.
            if (stateUpdate.isShutdown && existingIsTerminal) {
              nextState = existing!.state;
              endedAt = existing?.endedAt ?? completedIso;
            } else {
              // `wait` / no-op `resume_agent` snapshots repeat the same
              // completion state for an already-finished run: keep the recorded
              // `endedAt` and `resultSummary` when the observed state/summary
              // did not change, while replacing stale fields if a new outcome
              // arrives (e.g. a `send_input` run or a distinct outcome).
              const isSameRunObservation =
                existingIsTerminal &&
                !isNewRunTerminal &&
                existing?.state === parsedState &&
                (!stateUpdate.resultSummary ||
                  !existing?.resultSummary ||
                  existing.resultSummary === stateUpdate.resultSummary);
              nextState = parsedState;
              if (isSameRunObservation) {
                endedAt = existing?.endedAt ?? completedIso;
                if (stateUpdate.resultSummary && !resultSummary) {
                  resultSummary = stateUpdate.resultSummary;
                }
              } else {
                if (existingIsTerminal && !isNewRunTerminal) {
                  // Distinct terminal outcome without a preceding start record:
                  // drop the previous run's `startedAt` so UI duration fallback
                  // (`endedAt - startedAt`) does not span across runs.
                  startedAt = undefined;
                }
                endedAt = completedIso;
                durationMs = undefined;
                resultSummary = stateUpdate.resultSummary;
                lastTerminalItemId = collabTerminalKey;
              }
            }
          }
          if (endedAt && startedAt) {
            const delta = Date.parse(endedAt) - Date.parse(startedAt);
            if (Number.isFinite(delta) && delta >= 0) {
              durationMs = Math.round(delta);
            }
          }
          this.diskTasks.set(taskId, {
            id: taskId,
            kind: "subagent",
            nativeTaskId: childThreadId,
            label,
            ...(detail ? { detail } : {}),
            ...(resultSummary ? { resultSummary } : {}),
            ...(isSpawn && itemId && receiverIds.length === 1
              ? { originCallId: itemId }
              : existing?.originCallId
                ? { originCallId: existing.originCallId }
                : {}),
            ...(lastTerminalItemId ? { lastTerminalItemId } : {}),
            childSessionId,
            ...(existing?.agentPath ? { agentPath: existing.agentPath } : {}),
            state: nextState,
            ...(startedAt ? { startedAt } : {}),
            ...(endedAt ? { endedAt } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
          });
        }
        return [];
      }

      case "CommandExecution": {
        const callId = itemId;
        const command = formatShellCommand(item.command);
        const rawCwd = asString(item.cwd);
        const cwd = rawCwd?.startsWith("file://")
          ? rawCwd.slice("file://".length)
          : rawCwd;
        const statusStr = asString(item.status)?.toLowerCase();
        const exitCode =
          typeof item.exit_code === "number" ? item.exit_code : undefined;
        const isError =
          statusStr === "failed" ||
          statusStr === "error" ||
          (exitCode !== undefined && exitCode !== 0);
        const output = asString(item.aggregated_output) ?? "";
        const classified = classifyCommandExecution(item.parsed_cmd, command);

        const processId = asString(item.process_id);
        const execSource = asString(item.source)?.toLowerCase();
        // Codex's unified exec attaches `process_id` and `source: "unified_exec_startup"`
        // to ordinary foreground commands as well. Require concrete background
        // evidence: either this `process_id` yielded to background in a prior
        // `exec`/`exec_command` output, or this `CommandExecution` completed
        // outside an active matching foreground turn (e.g. after `task_complete`,
        // in an earlier turn, or in a turnless rollout segment with `unified_exec_startup`).
        const completedOutsideForegroundTurn =
          this.lastTurnSignal === "idle" ||
          (Boolean(nativeTurn) &&
            Boolean(this.currentTurnId) &&
            nativeTurn !== this.currentTurnId) ||
          (this.lastTurnSignal === undefined &&
            Boolean(processId) &&
            execSource === "unified_exec_startup");
        const isBackgroundShell =
          (Boolean(processId) && this.yieldedProcessIds.has(processId!)) ||
          ((Boolean(processId) || execSource === "unified_exec_startup") &&
            completedOutsideForegroundTurn);
        if (processId) {
          this.yieldedProcessIds.delete(processId);
        }
        let taskRef: ToolTaskRef | undefined;
        if (isBackgroundShell) {
          const taskId = sanitizeTaskId("shell", callId);
          taskRef = { taskId, kind: "shell" };
          const startedAt = isoFromEpochMs(payload.started_at_ms);
          const endedAt = isoFromEpochMs(payload.completed_at_ms) ?? ts;
          const durationMs = extractCodexDurationMs(
            item.duration,
            payload.started_at_ms,
            payload.completed_at_ms,
          );
          const shellState: SessionTaskState =
            statusStr === "cancelled" ||
            statusStr === "canceled" ||
            statusStr === "interrupted"
              ? "cancelled"
              : isError
                ? "failed"
                : "completed";
          const hasOutput = output.length > 0;
          if (hasOutput) {
            const buf = new BoundedTaskOutputBuffer();
            buf.append(output);
            if (this.diskShellOutputs.has(taskId)) {
              this.diskShellOutputs.delete(taskId);
            }
            this.diskShellOutputs.set(taskId, buf);
            while (this.diskShellOutputs.size > CODEX_MAX_DISK_SHELL_OUTPUTS) {
              const oldestKey = this.diskShellOutputs.keys().next().value;
              if (!oldestKey) {
                break;
              }
              this.diskShellOutputs.delete(oldestKey);
              const evictedTask = this.diskTasks.get(oldestKey);
              if (evictedTask) {
                evictedTask.hasOutput = false;
              }
            }
          }
          this.diskTasks.set(taskId, {
            id: taskId,
            kind: "shell",
            nativeTaskId: callId,
            label:
              truncateTaskSingleLine(command, 160) ||
              truncateTaskSingleLine(classified.summary, 160) ||
              "Background command",
            ...(cwd ? { detail: cwd } : {}),
            originCallId: callId,
            ...(hasOutput ? { hasOutput: true } : {}),
            state: shellState,
            ...(startedAt ? { startedAt } : {}),
            endedAt,
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(exitCode !== undefined ? { exitCode } : {}),
          });
        }

        this.completedByCommandExec.add(callId);
        this.pendingToolCalls.delete(callId);

        return [
          {
            seq: this.nextSeq++,
            ts,
            ...(turnId ? { turnId } : {}),
            type: "tool_call",
            callId,
            name: "shell",
            kind: classified.kind,
            summary: classified.summary,
            input: cwd ? { command, cwd } : { command },
            ...(classified.meta ? { meta: classified.meta } : {}),
            ...(taskRef ? { task: taskRef } : {}),
            status: isError ? "error" : "done",
          },
          {
            seq: this.nextSeq++,
            ts,
            ...(turnId ? { turnId } : {}),
            type: "tool_result",
            ...(taskRef ? { task: taskRef } : {}),
            callId,
            output,
            isError,
            exitCode,
          },
        ];
      }

      default:
        return [];
    }
  }

  private handleResponseItem(
    payload: Record<string, unknown>,
    ts: string,
    recordTime?: string,
  ): UnifiedEvent[] {
    const explicitTurnId = extractTurnId(payload);
    const turnId = explicitTurnId ?? this.currentTurnId;
    const itemType = asString(payload.type);

    if (itemType === "function_call" || itemType === "custom_tool_call") {
      const callId = asString(payload.call_id) ?? asString(payload.id);
      const name = asString(payload.name) ?? "tool";
      if (!callId) {
        return [];
      }
      // `exec_command` (and Codex's JS `exec` wrapper that spawns `CommandExecution`
      // items) are represented by richer `CommandExecution` records; skip the raw
      // wrapper here when it only invokes `tools.exec_command(...)` so the transcript
      // does not show duplicate `exec` + `shell` cards for the same command.
      if (name === "exec_command") {
        this.pendingToolCalls.add(callId);
        return [];
      }
      const rawInput =
        itemType === "function_call" ? payload.arguments : payload.input;
      if (
        itemType === "custom_tool_call" &&
        name === "exec" &&
        typeof rawInput === "string" &&
        rawInput.includes("tools.exec_command")
      ) {
        this.completedByCommandExec.add(callId);
        return [];
      }
      if (this.completedByCommandExec.has(callId)) {
        return [];
      }
      this.pendingToolCalls.add(callId);
      const namespace = asString(payload.namespace);
      const displayName =
        namespace && namespace !== "functions" ? `${namespace}.${name}` : name;
      const parsedInput = parseMaybeJson(rawInput);
      const classified = classifyToolCall(name, namespace, parsedInput);
      if (classified.kind === "subagent") {
        const inputRec = asRecord(parsedInput);
        const spawnLabel =
          asString(inputRec?.task_name)?.trim() ||
          asString(inputRec?.role)?.trim() ||
          asString(inputRec?.agent_type)?.trim();
        const spawnDetail =
          asString(inputRec?.message)?.trim() ||
          asString(inputRec?.prompt)?.trim() ||
          asString(inputRec?.description)?.trim();
        this.pendingSpawns.set(callId, {
          ...(spawnLabel ? { label: spawnLabel } : {}),
          ...(spawnDetail ? { detail: spawnDetail } : {}),
          startedAt: ts,
        });
      }
      return [
        {
          seq: this.nextSeq++,
          ts,
          ...(turnId ? { turnId } : {}),
          type: "tool_call",
          callId,
          name: displayName,
          kind: classified.kind,
          ...(classified.summary ? { summary: classified.summary } : {}),
          input: parsedInput,
          status: "running",
        },
      ];
    }

    if (
      itemType === "function_call_output" ||
      itemType === "custom_tool_call_output"
    ) {
      for (const yieldedPid of extractYieldedCodexProcessIds(payload.output)) {
        this.yieldedProcessIds.add(yieldedPid);
      }
      const callId = asString(payload.call_id);
      if (!callId || this.completedByCommandExec.has(callId)) {
        return [];
      }
      this.pendingToolCalls.delete(callId);
      const output = formatToolOutput(payload.output);
      const childThreadId = this.spawnCallToChildThread.get(callId);
      const taskRef: ToolTaskRef | undefined = childThreadId
        ? {
            taskId: sanitizeTaskId("sub", childThreadId),
            kind: "subagent",
            openTranscript: true,
            childSessionId: makeSessionId("codex", childThreadId),
          }
        : undefined;
      return [
        {
          seq: this.nextSeq++,
          ts,
          ...(turnId ? { turnId } : {}),
          type: "tool_result",
          ...(taskRef ? { task: taskRef } : {}),
          callId,
          output,
        },
      ];
    }

    if (itemType === "agent_message") {
      const author = asString(payload.author)?.trim();
      const recipient = asString(payload.recipient)?.trim();
      const childThreadId = author
        ? this.agentPathToChildThread.get(author)
        : undefined;
      if (childThreadId) {
        const taskId = sanitizeTaskId("sub", childThreadId);
        const existing = this.diskTasks.get(taskId);
        const rawText = extractTextFromContent(payload.content);
        const summary = extractCodexAgentMessagePayload(rawText);
        if (existing && summary) {
          existing.resultSummary = summary;
        }
        return [];
      }
      const isSubagent =
        this.source === "subagent" || this.lineage?.relation === "subagent";
      const selfPath = this.lineage?.agentPath?.trim();
      const rawText = extractTextFromContent(payload.content, "user");
      const delegatedPayload = extractCodexAgentMessagePayload(
        rawText,
        Infinity,
      );
      const isSelfOrDescendantAuthor = Boolean(
        selfPath &&
        author &&
        (author === selfPath || author.startsWith(`${selfPath}/`)),
      );
      const addressedToSelf =
        isSubagent &&
        !isSelfOrDescendantAuthor &&
        (selfPath
          ? !recipient || recipient === selfPath
          : hasCodexDelegationEnvelope(rawText) &&
            Boolean(recipient && author !== recipient));
      if (addressedToSelf) {
        const promptText = delegatedPayload ?? rawText.trim();
        if (promptText && !isBoilerplateUserMessage(promptText)) {
          this.identifyAnonymousStart(explicitTurnId);
          if (!this.title) {
            this.title = truncateTitle(promptText);
          }
          const identity =
            recordTime ?? (explicitTurnId ? { turnId: explicitTurnId } : null);
          const id =
            asString(payload.id) ??
            "amsg_" +
              createHash("sha256")
                .update(
                  JSON.stringify([identity, author, recipient, promptText]),
                )
                .digest("hex");
          return [
            {
              seq: this.nextSeq++,
              ts,
              ...(turnId ? { turnId } : {}),
              type: "user_message",
              id,
              text: promptText,
            },
          ];
        }
      }
      return [];
    }

    // The explicit objective has no UserMessage counterpart in mixed Desktop rollouts.
    if (itemType === "message" && payload.role === "user") {
      const rawUserText = extractTextFromContent(
        payload.content,
        payload.role,
      ).trim();
      // Codex `multi_agent_v1` delivers child completion notifications to the
      // parent rollout as a `<subagent_notification>` user message; reconcile
      // disk task state and summary without emitting a fake user turn.
      const subNotif = parseCodexSubagentNotification(rawUserText);
      if (subNotif) {
        const taskId = sanitizeTaskId("sub", subNotif.childId);
        const existing = this.diskTasks.get(taskId);
        const nextState = subNotif.update.state;
        const notifId = asString(payload.id);
        const notifKey = `notif:${notifId ?? ts}`;
        if (existing && isCodexCollabTerminalState(nextState)) {
          // A lifecycle-only `shutdown` notification emitted after
          // `close_agent` (or after a child already completed/failed) must
          // never overwrite an existing terminal outcome, timing, or summary.
          const isPriorRunTerminal = isCodexCollabTerminalState(existing.state);
          if (subNotif.update.isShutdown && isPriorRunTerminal) {
            return [];
          }
          // Each `<subagent_notification>` represents a child turn finishing.
          // Preserve timing/summary only when the notification duplicates an
          // identical notification or mirrors a `wait` `CollabAgentToolCall`
          // for the same run; otherwise drop stale timing/summary from earlier
          // runs instead of inheriting them.
          const isDuplicateNotif =
            isPriorRunTerminal && existing.lastTerminalItemId === notifKey;
          const isMirrorOfWait =
            isPriorRunTerminal &&
            Boolean(existing.lastTerminalItemId?.startsWith("collab:")) &&
            existing.state === nextState &&
            (!subNotif.update.resultSummary ||
              !existing.resultSummary ||
              existing.resultSummary === subNotif.update.resultSummary);
          const isDistinctCompletion =
            isPriorRunTerminal && !isDuplicateNotif && !isMirrorOfWait;
          const endedAt =
            isDuplicateNotif || isMirrorOfWait ? (existing.endedAt ?? ts) : ts;
          let durationMs: number | undefined;
          if (!isPriorRunTerminal && existing.startedAt && endedAt) {
            const delta = Date.parse(endedAt) - Date.parse(existing.startedAt);
            if (Number.isFinite(delta) && delta >= 0) {
              durationMs = Math.round(delta);
            }
          } else if (isDuplicateNotif || isMirrorOfWait) {
            durationMs = existing.durationMs;
          }
          const resultSummary =
            isDuplicateNotif || isMirrorOfWait
              ? (subNotif.update.resultSummary ?? existing.resultSummary)
              : subNotif.update.resultSummary;
          const nextTask: CodexDiskTaskProjection = {
            ...existing,
            state: nextState,
            endedAt,
            lastTerminalItemId: notifKey,
          };
          if (isDistinctCompletion) {
            // Clear prior run's `startedAt` so UI fallback (`endedAt - startedAt`)
            // does not compute a cross-run duration.
            delete nextTask.startedAt;
          }
          if (durationMs !== undefined) {
            nextTask.durationMs = durationMs;
          } else {
            delete nextTask.durationMs;
          }
          if (resultSummary) {
            nextTask.resultSummary = resultSummary;
          } else {
            delete nextTask.resultSummary;
          }
          this.diskTasks.set(taskId, nextTask);
        }
        return [];
      }
      this.identifyAnonymousStart(explicitTurnId);
      const goal = externalGoal(rawUserText);
      if (goal) {
        return this.goalMessage(goal, ts, turnId);
      }
    }
    if (itemType === "message" && !this.sawItemCompletedMessages) {
      const role = asString(payload.role);
      if (role !== "user" && role !== "assistant") {
        return [];
      }
      const content = extractTextFromContent(payload.content, role);
      const text = content.trim();
      if (!text) {
        return [];
      }
      if (role === "user" && isBoilerplateUserMessage(text)) {
        return [];
      }
      // Only record-local metadata survives a different read boundary or a trimmed prefix.
      const identity =
        recordTime ?? (explicitTurnId ? { turnId: explicitTurnId } : null);
      const id =
        asString(payload.id) ??
        "legacy_" +
          createHash("sha256")
            .update(JSON.stringify([identity, role, text]))
            .digest("hex");
      this.fallbackMessages.push({
        beforeSeq: this.nextSeq,
        ts,
        turnId,
        role,
        id,
        // Keep the existing trimmed identity, but preserve Markdown indentation.
        text: role === "assistant" ? content : text,
      });
    }

    return [];
  }
}

export function inferSessionStatus(
  lastTurnSignal: "running" | "idle" | undefined,
  mtimeMs: number,
  nowMs: number,
): SessionStatus {
  if (
    lastTurnSignal === "running" &&
    mtimeMs > 0 &&
    nowMs - mtimeMs < RUNNING_RECENCY_MS
  ) {
    return "running";
  }
  return "idle";
}

function formatDateSegment(n: number): string {
  return String(n).padStart(2, "0");
}

function getDateParts(date: Date): {
  year: string;
  month: string;
  day: string;
} {
  return {
    year: String(date.getFullYear()),
    month: formatDateSegment(date.getMonth() + 1),
    day: formatDateSegment(date.getDate()),
  };
}

/**
 * Reads prefix metadata (`session_meta` + first user prompt title) and a tiny
 * tail slice (for `task_started` vs `task_complete` status) without loading
 * multi-megabyte rollout files into memory.
 */
async function scanRolloutMetadata(
  filePath: string,
  stat: { mtimeMs: number; size: number },
  nowMs: number,
): Promise<RolloutMeta> {
  const revision = rolloutRevision(filePath);
  const fallbackId =
    revision?.threadId ?? extractNativeIdFromFilename(filePath);
  const fallbackIso = new Date(stat.mtimeMs || nowMs).toISOString();

  const meta: RolloutMeta = {
    nativeId: fallbackId,
    cwd: "",
    source: "cli",
    createdAt: fallbackIso,
    title: "",
    hasTurnContext: false,
  };

  const handle = await fsPromises.open(filePath, "r");
  try {
    let foundMeta = false;
    let headerId: string | undefined;
    let foundTitle = false;
    let fallbackUserTitle = "";
    let subagentHistoryStartOrdinal: number | undefined;
    let nextRecordOrdinal = 0;
    let position = 0;
    let partial = "";
    const maxBytes = Math.min(stat.size, METADATA_SCAN_MAX_BYTES);
    const buf = Buffer.allocUnsafe(METADATA_CHUNK_BYTES);
    const decoder = new StringDecoder("utf8");

    // Match the bounded fork header reader for large Desktop instructions.
    const headerLimit = revision ? Math.min(stat.size, 1024 * 1024) : maxBytes;
    while (
      position < (foundMeta ? maxBytes : headerLimit) &&
      !(foundMeta && foundTitle)
    ) {
      const toRead = Math.min(
        buf.length,
        (foundMeta ? maxBytes : headerLimit) - position,
      );
      const { bytesRead } = await handle.read(buf, 0, toRead, position);
      if (bytesRead <= 0) {
        break;
      }
      position += bytesRead;
      const chunk = partial + decoder.write(buf.subarray(0, bytesRead));
      const lines = chunk.split("\n");
      partial = lines.pop() ?? "";

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) {
          continue;
        }
        const currentOrdinal = nextRecordOrdinal;
        nextRecordOrdinal += 1;
        const resolveRecordOrdinal = (
          obj: Record<string, unknown> | undefined,
        ): number => {
          if (
            typeof obj?.ordinal === "number" &&
            Number.isFinite(obj.ordinal)
          ) {
            nextRecordOrdinal = obj.ordinal + 1;
            return obj.ordinal;
          }
          return currentOrdinal;
        };
        // Quick substring pre-filter avoids JSON.parse on giant tool outputs or world_state lines.
        if (!foundMeta && line.includes('"session_meta"')) {
          try {
            const obj = asRecord(JSON.parse(line));
            resolveRecordOrdinal(obj);
            if (obj?.type === "session_meta") {
              const payload = asRecord(obj.payload);
              if (payload) {
                headerId = asString(payload.id) ?? asString(payload.session_id);
                meta.nativeId = headerId ?? meta.nativeId;
                meta.historyParentId = asString(
                  asRecord(payload.history_base)?.thread_id,
                );
                meta.cwd = asString(payload.cwd) ?? meta.cwd;
                meta.source = normalizeSource(
                  payload.source,
                  payload.originator,
                  payload.thread_source,
                );
                meta.lineage = extractCodexSubagentLineage(
                  payload,
                  meta.source,
                );
                if (meta.lineage) {
                  meta.lineage = {
                    ...meta.lineage,
                    taskId: sanitizeTaskId("sub", meta.nativeId),
                  };
                }
                subagentHistoryStartOrdinal =
                  extractCodexSubagentHistoryStartOrdinal(payload);
                meta.agentLabel = extractCodexSubagentLabel(payload);
                meta.createdAt =
                  asString(payload.timestamp) ??
                  asString(obj.timestamp) ??
                  meta.createdAt;
                const forkedFrom = asString(payload.forked_from_id);
                if (
                  meta.source !== "subagent" &&
                  forkedFrom &&
                  isSafeNativeId(forkedFrom)
                ) {
                  meta.forkedFromId = forkedFrom;
                }
                foundMeta = true;
              }
            }
          } catch {
            // Ignore malformed line.
          }
          continue;
        }

        if (line.includes('"turn_context"')) {
          try {
            const obj = asRecord(JSON.parse(line));
            resolveRecordOrdinal(obj);
            if (obj?.type === "turn_context") {
              meta.hasTurnContext = true;
              const payload = asRecord(obj.payload);
              if (payload) {
                meta.config = mergeConfigValues(
                  meta.config,
                  extractTurnContextConfig(payload),
                );
              }
            }
          } catch {
            // Ignore malformed line.
          }
          continue;
        }

        if (!foundTitle && line.includes('"UserMessage"')) {
          try {
            const obj = asRecord(JSON.parse(line));
            const recordOrdinal = resolveRecordOrdinal(obj);
            if (
              subagentHistoryStartOrdinal !== undefined &&
              recordOrdinal < subagentHistoryStartOrdinal
            ) {
              continue;
            }
            const payload = asRecord(obj?.payload);
            const item = asRecord(payload?.item);
            if (
              obj?.type === "event_msg" &&
              payload?.type === "item_completed" &&
              item?.type === "UserMessage"
            ) {
              const text = extractTextFromContent(item.content, "user").trim();
              if (text && !internalCodexContext(text)) {
                const objective = externalGoal(text);
                meta.title = truncateTitle(
                  objective ? "/goal " + objective : text,
                );
                foundTitle = true;
              }
            }
          } catch {
            // Ignore malformed line.
          }
          continue;
        }

        if (
          !foundTitle &&
          !fallbackUserTitle &&
          line.includes('"response_item"') &&
          line.includes('"agent_message"') &&
          (meta.source === "subagent" || meta.lineage?.relation === "subagent")
        ) {
          try {
            const obj = asRecord(JSON.parse(line));
            const recordOrdinal = resolveRecordOrdinal(obj);
            if (
              subagentHistoryStartOrdinal !== undefined &&
              recordOrdinal < subagentHistoryStartOrdinal
            ) {
              continue;
            }
            const payload = asRecord(obj?.payload);
            if (
              obj?.type === "response_item" &&
              payload?.type === "agent_message"
            ) {
              const author = asString(payload.author)?.trim();
              const recipient = asString(payload.recipient)?.trim();
              const selfPath = meta.lineage?.agentPath?.trim();
              const rawText = extractTextFromContent(payload.content, "user");
              const delegatedPayload = extractCodexAgentMessagePayload(
                rawText,
                Infinity,
              );
              const isSelfOrDescendantAuthor = Boolean(
                selfPath &&
                author &&
                (author === selfPath || author.startsWith(`${selfPath}/`)),
              );
              const addressedToSelf =
                !isSelfOrDescendantAuthor &&
                (selfPath
                  ? !recipient || recipient === selfPath
                  : hasCodexDelegationEnvelope(rawText) &&
                    Boolean(recipient && author !== recipient));
              if (addressedToSelf) {
                const promptText = delegatedPayload ?? rawText.trim();
                if (promptText && !isBoilerplateUserMessage(promptText)) {
                  fallbackUserTitle = truncateTitle(promptText);
                }
              }
            }
          } catch {
            // Ignore malformed line.
          }
          continue;
        }

        if (
          !foundTitle &&
          !fallbackUserTitle &&
          line.includes('"response_item"') &&
          line.includes('"user"')
        ) {
          try {
            const obj = asRecord(JSON.parse(line));
            const recordOrdinal = resolveRecordOrdinal(obj);
            if (
              subagentHistoryStartOrdinal !== undefined &&
              recordOrdinal < subagentHistoryStartOrdinal
            ) {
              continue;
            }
            const payload = asRecord(obj?.payload);
            if (
              obj?.type === "response_item" &&
              payload?.type === "message" &&
              payload?.role === "user"
            ) {
              const text = extractTextFromContent(
                payload.content,
                payload.role,
              ).trim();
              if (text && !isBoilerplateUserMessage(text)) {
                const objective = externalGoal(text);
                if (objective) {
                  meta.title = truncateTitle("/goal " + objective);
                  foundTitle = true;
                } else {
                  fallbackUserTitle = truncateTitle(text);
                }
              }
            }
          } catch {
            // Ignore malformed line.
          }
        }
      }
    }

    // A new revision may still be writing its first line when the watcher fires.
    if (revision && revision.threadId !== headerId) {
      throw new Error("Missing or inconsistent Codex revision header");
    }
    if (!meta.title && fallbackUserTitle) {
      meta.title = fallbackUserTitle;
    }

    // Tail check extracts the latest `turn_context` (model/effort/permissionMode)
    // and, when touched recently, the latest turn completion signal.
    if (stat.size > 0) {
      const needTurnSignal = nowMs - stat.mtimeMs < RUNNING_RECENCY_MS;
      const tailLen = Math.min(stat.size, TAIL_SCAN_READ_BYTES);
      const tailBuf = Buffer.allocUnsafe(tailLen);
      const { bytesRead } = await handle.read(
        tailBuf,
        0,
        tailLen,
        stat.size - tailLen,
      );
      if (bytesRead > 0) {
        const tailLines = tailBuf
          .subarray(0, bytesRead)
          .toString("utf8")
          .split("\n");
        // Questions can be waiting even with no detail subscriber. Inspect the same bounded tail.
        if (tailLines.some((line) => line.includes('"questions"'))) {
          for (const line of tailLines) {
            if (
              !/"(?:task_started|task_complete|turn_aborted|UserMessage|questions)"/.test(
                line,
              )
            ) {
              continue;
            }
            try {
              const record = asRecord(JSON.parse(line));
              if (record?.type !== "event_msg") {
                continue;
              }
              const payload = asRecord(record.payload);
              if (payload?.type === "item_completed") {
                const item = asRecord(payload.item);
                if (item?.type === "UserMessage") {
                  meta.observedRequestId = undefined;
                } else if (item) {
                  const questionId = codexQuestionId(item);
                  if (questionId) {
                    meta.observedRequestId = questionId;
                    meta.activeTurnId = extractTurnId(payload);
                  }
                }
              } else if (payload?.type === "task_started") {
                meta.observedRequestId = undefined;
                meta.activeTurnId = extractTurnId(payload);
              } else if (
                payload?.type === "task_complete" ||
                payload?.type === "turn_aborted"
              ) {
                const finished = extractTurnId(payload);
                if (
                  !finished ||
                  !meta.activeTurnId ||
                  finished === meta.activeTurnId
                ) {
                  meta.observedRequestId = undefined;
                  meta.activeTurnId = undefined;
                }
              }
            } catch {
              /* Partial first line. */
            }
          }
        }
        let foundTailContext = false;
        let foundSignal = !needTurnSignal;
        const completions = new Set<string>();
        for (
          let i = tailLines.length - 1;
          i >= 0 && !(foundTailContext && foundSignal);
          i--
        ) {
          const line = tailLines[i].trim();
          if (!line) {
            continue;
          }
          if (!foundTailContext && line.includes('"turn_context"')) {
            try {
              const obj = asRecord(JSON.parse(line));
              if (obj?.type === "turn_context") {
                meta.hasTurnContext = true;
                const payload = asRecord(obj.payload);
                if (payload) {
                  meta.config = mergeConfigValues(
                    meta.config,
                    extractTurnContextConfig(payload),
                  );
                  foundTailContext = true;
                }
              }
            } catch {
              // Ignore malformed tail line.
            }
          }
          if (
            foundSignal ||
            !/"(?:task_started|task_complete|turn_aborted)"/.test(line)
          ) {
            continue;
          }
          try {
            const record = asRecord(JSON.parse(line));
            if (record?.type !== "event_msg") {
              continue;
            }
            const payload = asRecord(record.payload);
            if (!payload) {
              continue;
            }
            const id = extractTurnId(payload);
            if (
              payload.type === "task_complete" ||
              payload.type === "turn_aborted"
            ) {
              // Scanning backwards, a tagged completion may belong to an
              // older turn. Match it against the latest start in this window.
              meta.lastTurnSignal = "idle";
              if (id) {
                completions.add(id);
              } else {
                foundSignal = true;
              }
            } else if (payload.type === "task_started") {
              const finished = id ? completions.has(id) : completions.size > 0;
              meta.lastTurnSignal = finished ? "idle" : "running";
              if (!finished && id) {
                meta.activeTurnId = id;
              }
              foundSignal = true;
            }
          } catch {
            // The bounded tail may start inside a record.
          }
        }
        // The latest start can be outside the bounded tail. Only a matching or
        // untagged completion would have cleared the question in the forward scan.
        if (
          needTurnSignal &&
          ((!foundSignal && meta.observedRequestId) ||
            (meta.lastTurnSignal === undefined && position >= stat.size))
        ) {
          meta.lastTurnSignal = "running";
        }
        // Lightweight bounded-tail scan for unresolved `SubAgentActivity` or
        // `CollabAgentToolCall` spawns so cold `listSessions`/`getSession` can
        // report disk `unknown` counts before an active tail is opened.
        if (
          tailLines.some(
            (line) =>
              line.includes('"SubAgentActivity"') ||
              line.includes('"CollabAgentToolCall"') ||
              line.includes("<subagent_notification>"),
          )
        ) {
          const unknownSubagents = new Set<string>();
          for (const rawTailLine of tailLines) {
            if (
              !rawTailLine.includes('"SubAgentActivity"') &&
              !rawTailLine.includes('"CollabAgentToolCall"') &&
              !rawTailLine.includes("<subagent_notification>")
            ) {
              continue;
            }
            try {
              const record = asRecord(JSON.parse(rawTailLine));
              if (record?.type === "response_item") {
                const payload = asRecord(record.payload);
                if (payload?.type === "message" && payload.role === "user") {
                  const text = extractTextFromContent(
                    payload.content,
                    "user",
                  ).trim();
                  const subNotif = parseCodexSubagentNotification(text);
                  if (
                    subNotif &&
                    isCodexCollabTerminalState(subNotif.update.state)
                  ) {
                    unknownSubagents.delete(subNotif.childId);
                  } else if (subNotif && subNotif.update.state === "unknown") {
                    unknownSubagents.add(subNotif.childId);
                  }
                }
                continue;
              }
              if (record?.type !== "event_msg") {
                continue;
              }
              const payload = asRecord(record.payload);
              if (payload?.type !== "item_completed") {
                continue;
              }
              const item = asRecord(payload.item);
              if (item?.type === "SubAgentActivity") {
                const childId = asString(item.agent_thread_id);
                if (!childId || !isSafeNativeId(childId)) {
                  continue;
                }
                const kind = asString(item.kind)?.toLowerCase();
                if (kind === "started") {
                  unknownSubagents.add(childId);
                } else if (
                  kind === "completed" ||
                  kind === "failed" ||
                  kind === "cancelled" ||
                  kind === "canceled" ||
                  kind === "interrupted"
                ) {
                  unknownSubagents.delete(childId);
                }
              } else if (item?.type === "CollabAgentToolCall") {
                const toolName = asString(item.tool);
                const isSpawn = isCodexCollabSpawnTool(toolName);
                const isSendInput = isCodexCollabSendInputTool(toolName);
                const isClose = isCodexCollabCloseTool(toolName);
                const callSucceeded = isCodexCollabCallSucceeded(item);
                const { receiverIds } = extractCodexCollabReceiverInfo(item);
                const agentsStates = asRecord(
                  item.agents_states ?? item.agentsStates,
                );
                for (const childId of receiverIds) {
                  if (isClose) {
                    if (callSucceeded) {
                      unknownSubagents.delete(childId);
                    }
                    continue;
                  }
                  const stateUpdate = agentsStates
                    ? parseCodexCollabAgentState(agentsStates[childId])
                    : undefined;
                  const state = stateUpdate?.state;
                  if (isCodexCollabTerminalState(state)) {
                    unknownSubagents.delete(childId);
                  } else if (
                    isSpawn ||
                    (isSendInput && callSucceeded) ||
                    state === "unknown"
                  ) {
                    unknownSubagents.add(childId);
                  }
                }
              }
            } catch {
              /* Partial first line or malformed record. */
            }
          }
          if (unknownSubagents.size > 0) {
            meta.diskUnknownCount = unknownSubagents.size;
          }
        }
      }
    }
  } finally {
    await handle.close();
  }

  return meta;
}

async function listSortedSubdirsDesc(dirPath: string): Promise<string[]> {
  try {
    const entries = await fsPromises.readdir(dirPath, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory() && NUMERIC_DIR_PATTERN.test(e.name))
      .map((e) => e.name)
      .sort((a, b) => b.localeCompare(a));
  } catch {
    return [];
  }
}

async function listRolloutFilesDesc(dirPath: string): Promise<string[]> {
  try {
    const entries = await fsPromises.readdir(dirPath, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile() && ROLLOUT_FILE_PATTERN.test(e.name))
      .map((e) => e.name)
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

// A retired original may sort first. Group names before any caller can stop
// at its list limit, without opening unrelated rollouts.
function groupDayRevisions(names: string[]): DayRevisions {
  const groups = new Map<string, string[]>();
  for (const name of names) {
    const revision = rolloutRevision(name);
    if (revision) {
      const siblings = groups.get(revision.threadId) ?? [];
      siblings.push(name);
      groups.set(revision.threadId, siblings);
    }
  }
  return groups;
}

function isActiveWriterError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /already has an active writer/i.test(msg);
}

function isTurnNotRunningError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return (
    /no active turn/i.test(msg) ||
    /turn.*not.*running/i.test(msg) ||
    /expectedTurnId/i.test(msg) ||
    /turn.*completed/i.test(msg) ||
    /turn.*not found/i.test(msg)
  );
}

function isUnsupportedMethodError(error: unknown): boolean {
  return (
    error instanceof CodexRpcError &&
    error.code === JSON_RPC_ERROR_METHOD_NOT_FOUND
  );
}

function isBgTerminalsUnsupportedError(error: unknown): boolean {
  if (!(error instanceof CodexRpcError)) {
    return false;
  }
  if (error.code === JSON_RPC_ERROR_METHOD_NOT_FOUND) {
    return true;
  }
  if (
    error.code === -32600 &&
    /experimental api|requires experimental|unknown variant|unknown method|background terminals?.*unavailable/i.test(
      error.message,
    )
  ) {
    return true;
  }
  return false;
}

function isQueueUnsupportedError(error: unknown): boolean {
  if (!(error instanceof CodexRpcError)) {
    return false;
  }
  if (error.code === JSON_RPC_ERROR_METHOD_NOT_FOUND) {
    return true;
  }
  if (
    error.code === -32600 &&
    /experimental api|requires experimental|unknown variant|unknown method|user message queue is unavailable/i.test(
      error.message,
    )
  ) {
    return true;
  }
  return false;
}

function isCodexQueueItemNotFoundError(error: unknown): boolean {
  if (!(error instanceof CodexRpcError)) {
    return false;
  }
  return /queued submission.*not found|queued message.*not found|queue item.*not found|message.*not found|unknown queue item/i.test(
    error.message,
  );
}

function isCodexQueueConflictError(error: unknown): boolean {
  if (!(error instanceof CodexRpcError)) {
    return false;
  }
  return (
    /already has an active or pending turn/i.test(error.message) ||
    /queue.*full|maximum.*queued|limit.*reached/i.test(error.message) ||
    /queue reorder must include|queue is empty/i.test(error.message) ||
    /already.*dispatched|cannot.*(?:update|delete|reorder)|mismatch|invalid.*order|not.*queued/i.test(
      error.message,
    )
  );
}

function isCodexAlreadyActiveQueueStartError(error: unknown): boolean {
  if (!(error instanceof CodexRpcError)) {
    return false;
  }
  return /already has an active or pending turn/i.test(error.message);
}

function isCodexQueueEmptyStartError(error: unknown): boolean {
  if (!(error instanceof CodexRpcError)) {
    return false;
  }
  return /queue is empty/i.test(error.message);
}

/**
 * Truncates `text` so `JSON.stringify(truncated)` fits within `maxJsonBytes`
 * UTF-8 bytes without splitting a UTF-16 surrogate pair.
 */
function truncateTextToJsonByteBudget(
  text: string,
  maxJsonBytes: number,
): { text: string; truncated: boolean } {
  if (Buffer.byteLength(JSON.stringify(text), "utf8") <= maxJsonBytes) {
    return { text, truncated: false };
  }
  const suffix = "…";
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    let cut = mid;
    if (cut > 0 && cut < text.length) {
      const code = text.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) {
        cut -= 1;
      }
    }
    const candidate = `${text.slice(0, cut)}${suffix}`;
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= maxJsonBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  let cut = low;
  if (cut > 0 && cut < text.length) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      cut -= 1;
    }
  }
  return { text: `${text.slice(0, cut)}${suffix}`, truncated: true };
}

function parseCodexQueuedMessageItem(
  raw: unknown,
): QueuedMessageItem | undefined {
  const rec = asRecord(raw);
  if (!rec) {
    return undefined;
  }
  const id = asString(rec.id);
  if (!id) {
    return undefined;
  }
  const inputs = Array.isArray(rec.input) ? rec.input : [];
  const textParts: string[] = [];
  let nonTextCount = 0;
  let hasStructuredTextElements = false;

  for (const part of inputs) {
    const partRec = asRecord(part);
    if (!partRec) {
      nonTextCount += 1;
      continue;
    }
    const type = asString(partRec.type);
    if (type === "text") {
      const textVal = typeof partRec.text === "string" ? partRec.text : "";
      textParts.push(textVal);
      const textElements = partRec.text_elements ?? partRec.textElements;
      if (Array.isArray(textElements) && textElements.length > 0) {
        hasStructuredTextElements = true;
      }
    } else {
      nonTextCount += 1;
    }
  }

  const editable = nonTextCount === 0 && !hasStructuredTextElements;
  let attachmentSummary: string | undefined;
  if (nonTextCount > 0 && hasStructuredTextElements) {
    attachmentSummary = `${nonTextCount} attachment${nonTextCount === 1 ? "" : "s"} & rich text (read-only in Podium)`;
  } else if (nonTextCount > 0) {
    attachmentSummary = `${nonTextCount} attachment${nonTextCount === 1 ? "" : "s"} (read-only in Podium)`;
  } else if (hasStructuredTextElements) {
    attachmentSummary =
      "Contains mentions or structured elements (read-only in Podium)";
  }

  const createdAt =
    asString(rec.createdAt) ??
    asString(rec.created_at) ??
    new Date().toISOString();
  const updatedAt =
    asString(rec.updatedAt) ?? asString(rec.updated_at) ?? createdAt;

  return {
    id,
    text: textParts.join("\n"),
    status: "queued",
    createdAt,
    updatedAt,
    editable,
    ...(attachmentSummary ? { attachmentSummary } : {}),
  };
}

function extractCodexQueuedClientMessageId(raw: unknown): string | undefined {
  const rec = asRecord(raw);
  if (!rec) {
    return undefined;
  }
  return (
    asString(rec.clientUserMessageId) ??
    asString(rec.client_user_message_id) ??
    asString(rec.clientId)
  );
}

function truncateTextToCharLimit(
  text: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  const suffix = "…";
  let cut = Math.max(0, maxChars - suffix.length);
  if (cut > 0 && cut < text.length) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      cut -= 1;
    }
  }
  return { text: `${text.slice(0, cut)}${suffix}`, truncated: true };
}

function appendCodexTruncationNote(summary?: string): string {
  if (!summary) {
    return CODEX_QUEUE_TRUNCATION_NOTE;
  }
  if (summary.includes(CODEX_QUEUE_TRUNCATION_NOTE)) {
    return summary;
  }
  return `${summary}; ${CODEX_QUEUE_TRUNCATION_NOTE}`;
}

function enforceCodexQueueDisplayBudget(
  items: QueuedMessageItem[],
): QueuedMessageItem[] {
  if (items.length === 0) {
    return items;
  }
  // Enforce the per-item text length cap first so oversized native items are
  // never presented as editable (PATCH /queue/{id} rejects > MAX_MESSAGE_TEXT_LENGTH).
  let bounded = items.map((item) => {
    const capped = truncateTextToCharLimit(item.text, MAX_MESSAGE_TEXT_LENGTH);
    if (!capped.truncated) {
      return item;
    }
    return {
      ...item,
      text: capped.text,
      editable: false,
      attachmentSummary: appendCodexTruncationNote(item.attachmentSummary),
    };
  });

  // Measure full serialized item JSON (including IDs, timestamps, and summaries)
  // so the final SessionQueueSnapshot always fits under the 1 MiB transport cap.
  const measureBytes = (list: QueuedMessageItem[]): number =>
    Buffer.byteLength(JSON.stringify(list), "utf8");
  const totalJsonBytes = measureBytes(bounded);
  if (totalJsonBytes <= CODEX_QUEUE_MAX_DISPLAY_BYTES) {
    return bounded;
  }

  let metadataBytes = 0;
  for (const item of bounded) {
    metadataBytes +=
      Buffer.byteLength(JSON.stringify({ ...item, text: "" }), "utf8") + 1;
  }
  const availableTextBytes = Math.max(
    0,
    CODEX_QUEUE_MAX_DISPLAY_BYTES - metadataBytes,
  );
  const perItemBudget = Math.floor(availableTextBytes / bounded.length);
  bounded = bounded.map((item) => {
    const truncated = truncateTextToJsonByteBudget(
      item.text,
      Math.max(16, perItemBudget),
    );
    if (!truncated.truncated) {
      return item;
    }
    return {
      ...item,
      text: truncated.text,
      editable: false,
      attachmentSummary: appendCodexTruncationNote(item.attachmentSummary),
    };
  });

  // Final safety cap in case a huge number of items still pushes total metadata
  // close to the 1 MiB snapshot envelope.
  while (
    bounded.length > 1 &&
    measureBytes(bounded) > CODEX_QUEUE_MAX_SNAPSHOT_BYTES - 16 * 1024
  ) {
    bounded = bounded.slice(0, bounded.length - 1);
  }
  return bounded;
}

function isCodexThreadNotFoundError(
  error: unknown,
  expectedThreadId?: string,
): boolean {
  if (!(error instanceof CodexRpcError)) {
    return false;
  }
  const msg = error.message.trim();
  const matchesExpectedId = (supplied: string) =>
    expectedThreadId
      ? supplied === expectedThreadId
      : /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(supplied);

  if (/^no rollout found for thread id\b/i.test(msg)) {
    const rest = msg.replace(/^no rollout found for thread id/i, "").trim();
    if (!rest) {
      return true;
    }
    const idMatch = /^(?:[:=]\s*)?["'`]?([^\s"'`,;:()]+)["'`]?\.?$/i.exec(rest);
    return Boolean(idMatch && matchesExpectedId(idMatch[1]));
  }
  if (/^thread not found\b/i.test(msg)) {
    const rest = msg.replace(/^thread not found/i, "").trim();
    if (!rest || /^\(\s*\)$/.test(rest)) {
      return true;
    }
    const idMatch = /^(?:[:(]\s*)["'`]?([^\s"'`,;:()]+)["'`]?\s*\)?\.?$/i.exec(
      rest,
    );
    return Boolean(idMatch && matchesExpectedId(idMatch[1]));
  }
  const threadIdNotFound =
    /^thread(?:\s+id)?\s+["'`]?([^\s"'`,;:()]+)["'`]?\s+not found\.?$/i.exec(
      msg,
    );
  if (threadIdNotFound) {
    return matchesExpectedId(threadIdNotFound[1]);
  }
  return false;
}

function isCodexDeleteConflictError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return (
    isActiveWriterError(error) ||
    /locked/i.test(msg) ||
    /descendant/i.test(msg) ||
    /subagent/i.test(msg) ||
    /fork/i.test(msg) ||
    /in use/i.test(msg) ||
    /busy/i.test(msg) ||
    /active turn/i.test(msg)
  );
}

function isCodexUncertainTransportError(error: unknown): boolean {
  return (
    error instanceof CodexRpcError &&
    (error.code === JSON_RPC_ERROR_TIMEOUT ||
      error.code === JSON_RPC_ERROR_TRANSPORT_CLOSED)
  );
}

function extractFilePathsFromChanges(changes: unknown): string[] {
  if (!Array.isArray(changes)) {
    return [];
  }
  const paths: string[] = [];
  for (const entry of changes) {
    const rec = asRecord(entry);
    const p =
      asString(rec?.path) ?? asString(rec?.filePath) ?? asString(rec?.file);
    if (p && !paths.includes(p)) {
      paths.push(p);
    }
  }
  return paths;
}

function parseUserInputQuestions(raw: unknown): InteractionQuestion[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const questions: InteractionQuestion[] = [];
  for (let i = 0; i < raw.length; i++) {
    const rec = asRecord(raw[i]);
    if (!rec) {
      continue;
    }
    const id = asString(rec.id) ?? `q_${i}`;
    const header = asString(rec.header) ?? "Question";
    const question = asString(rec.question) ?? "";
    const options: InteractionOption[] = [];
    if (Array.isArray(rec.options)) {
      for (let j = 0; j < rec.options.length; j++) {
        const opt = asRecord(rec.options[j]);
        if (!opt) {
          continue;
        }
        const label = asString(opt.label) ?? `Option ${j + 1}`;
        const optId = asString(opt.value) ?? asString(opt.id) ?? label;
        const description = asString(opt.description);
        options.push({
          id: optId,
          label,
          ...(description ? { description } : {}),
        });
      }
    }
    questions.push({
      id,
      header,
      question,
      options,
      ...(typeof rec.isOther === "boolean"
        ? { allowCustomAnswer: rec.isOther }
        : typeof rec.allowCustomAnswer === "boolean"
          ? { allowCustomAnswer: rec.allowCustomAnswer }
          : {}),
      ...(typeof rec.isSecret === "boolean" ? { isSecret: rec.isSecret } : {}),
    });
  }
  return questions;
}

function mapApprovalDecisionToWire(decision: ApprovalAction): string {
  switch (decision) {
    case "accept":
      return "accept";
    case "accept_session":
      return "acceptForSession";
    case "decline":
      return "decline";
    case "cancel":
      return "cancel";
  }
}

function mapWireApprovalDecisionToAction(
  raw: unknown,
): ApprovalAction | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  switch (raw.trim()) {
    case "accept":
      return "accept";
    case "acceptForSession":
    case "accept_session":
      return "accept_session";
    case "decline":
      return "decline";
    case "cancel":
      return "cancel";
    default:
      return undefined;
  }
}

function parseCodexApprovalActions(
  rawAvailable: unknown,
  fallback: ApprovalAction[],
): ApprovalAction[] {
  if (!Array.isArray(rawAvailable)) {
    return fallback;
  }
  const permitted = new Set<ApprovalAction>(fallback);
  const seen = new Set<ApprovalAction>();
  const mapped: ApprovalAction[] = [];
  for (const item of rawAvailable) {
    const action = mapWireApprovalDecisionToAction(item);
    if (action && permitted.has(action) && !seen.has(action)) {
      seen.add(action);
      mapped.push(action);
    }
  }
  return mapped;
}

function mapApprovalDecisionToOutcome(
  decision: ApprovalAction,
): InteractionOutcome {
  switch (decision) {
    case "accept":
    case "accept_session":
      return "accepted";
    case "decline":
      return "declined";
    case "cancel":
      return "cancelled";
  }
}

export class CodexDriver implements AgentDriver {
  readonly id = "codex" as const;

  private readonly getCodexHome: () => string;
  private readonly now: () => number;
  private readonly platform: NodeJS.Platform;
  private readonly watchDebounceMs: number;
  private readonly fallbackPollMs: number;
  private readonly managedIdleTimeoutMs: number;
  private readonly timeoutReconcileGraceMs: number;
  private readonly codexCommand: string;
  private readonly checkCliAvailableFn: () => Promise<boolean>;
  private readonly getCliVersionCached: (
    force?: boolean,
  ) => Promise<string | undefined>;
  private readonly checkExternalWriter: typeof codexWriter;
  private readonly probeExternalWriterForDeleteFn: (
    home: string,
    id: string,
    options?: { ignorePid?: number },
  ) => Promise<CodexWriterProbeResult>;
  private readonly checkDaemonSocketFn: (codexHome: string) => Promise<boolean>;
  private readonly createClientFn: (
    options: CodexAppServerClientOptions,
  ) => CodexAppServerClient;

  /** Metadata cache keyed by filePath for list view. */
  private readonly metaCache = new Map<string, IndexedFile>();
  /** Fast lookup from nativeId -> filePath. */
  private readonly idToPath = new Map<string, string>();
  // A disconnected reader can still hold a revision's cursor after Desktop
  // returns to the original file or the last active tail is released.
  private readonly revisedThreads = new Set<string>();
  /** Active full-file tail states keyed by nativeId. */
  private readonly activeTails = new Map<string, ActiveTailState>();
  /** Single-flight tail attachment deduplication keyed by nativeId. */
  private readonly pendingActiveTails = new Map<
    string,
    { promise: Promise<ActiveTailState | undefined>; emitInitial: boolean }
  >();
  /** Fileless/newly-created sessions tracked until rollout disk storage catches up. */
  private readonly createdSessions = new Map<string, CreatedCodexSession>();
  /** Most recent terminal runtime errors keyed by nativeId (cleared on next turn start). */
  private readonly lastErrorBySession = new Map<string, string>();
  /** Pending reconciliation timers for timed-out `turn/start` managed children. */
  private readonly reconcileTimers = new Map<string, NodeJS.Timeout>();
  /** Sessions explicitly watched by an SSE subscriber (also polled via fallback timer). */
  private readonly viewedNativeIds = new Set<string>();
  /** Read-only child transcript SSE subscribers keyed by child thread nativeId. */
  private readonly childTaskSubscribers = new Map<
    string,
    Set<(event: SessionStreamEvent) => void>
  >();
  /** Ref count of active watchers (direct session + child task subscriptions) per nativeId. */
  private readonly watchRefCounts = new Map<string, number>();

  /** Interactive runtimes keyed by nativeId (decoupled from file-watcher lifecycle). */
  private readonly runtimes = new Map<string, ThreadRuntimeState>();
  /** In-flight runtime acquisitions keyed by nativeId to prevent concurrent double-spawns. */
  private readonly pendingRuntimes = new Map<
    string,
    { promise: Promise<ThreadRuntimeState>; skipColdQueueCheck: boolean }
  >();
  /** Shared daemon client (Unix/macOS only, only used for already-loaded daemon threads). */
  private daemonClient?: CodexAppServerClient;
  private daemonConnectPromise?: Promise<CodexAppServerClient | undefined>;
  private daemonConnSeq = 0;
  /** Shared idle-timed app-server client for cold `thread/queue/*` queries (never calls `thread/resume`). */
  private queueQueryClient?: CodexAppServerClient;
  private queueQueryConnectPromise?: Promise<CodexAppServerClient | undefined>;
  private queueQueryIdleTimer?: NodeJS.Timeout;
  /** Latched to `false` if local Codex CLI rejects `thread/queue/*` as unsupported. */
  private queueRpcSupported?: boolean;
  private readonly queueGeneration = randomUUID();
  private readonly queueRevisions = new Map<string, number>();
  /** Per-thread serialization chain for native queue reads and mutations so stale reads never publish higher revisions. */
  private readonly queueChains = new Map<string, Promise<unknown>>();
  private readonly queueChangedTimers = new Map<string, NodeJS.Timeout>();
  /** Threads observed interrupted in this process so idle/cold queue snapshot reports `pauseReason: "interrupted"`. */
  private readonly interruptedQueueThreads = new Set<string>();
  private onQueueStateChangedCb?: (
    nativeId: string,
    snapshot: SessionQueueSnapshot,
  ) => void;
  private readonly taskProjection = new SessionTaskProjectionStore();
  /** Per-session coalesced `session_upsert` timers and last emitted activity summaries (covers both managed runtime and disk-only `unknown` transitions). */
  private readonly activityEmitTimers = new Map<string, NodeJS.Timeout>();
  private readonly lastEmittedActivityBySession = new Map<
    string,
    SessionActivitySummary | undefined
  >();
  private nextConnSeq = 1;
  /** Globally unique pending interactive requests keyed by `requestId`. */
  private readonly pendingInteractions = new Map<
    string,
    PendingInteractionEntry
  >();
  /** Per-thread writer lock observations. */
  private readonly lockStates = new Map<string, LockInfo>();
  /** Cached `<codexHome>/session_index.jsonl` custom thread names. */
  private sessionIndexCache?: SessionIndexCache;
  /** Whether the initial baseline of `session_index.jsonl` has been loaded. */
  private sessionIndexInitialized = false;
  /** Serialized refresh promise for `session_index.jsonl` reads. */
  private sessionIndexRefreshChain: Promise<unknown> = Promise.resolve();
  /** In-memory custom names observed from live `thread/name/set` or `thread/name/updated` notifications. */
  private readonly runtimeTitleOverrides = new Map<string, string>();
  /** Pending thread IDs whose custom title changed in `session_index.jsonl` and still need SSE broadcast. */
  private readonly pendingIndexTitleBroadcasts = new Set<string>();
  /** Short-lived app-server clients created for `thread/name/set` or config probes, tracked so `dispose()` closes them immediately. */
  private readonly ephemeralClients = new Set<CodexAppServerClient>();
  /** Per-thread rename serialization chain. */
  private readonly renameChains = new Map<string, Promise<unknown>>();
  /** Per-thread config serialization chain. */
  private readonly configChains = new Map<string, Promise<unknown>>();
  private readonly activeConfigUpdates = new Map<
    string,
    Set<Promise<unknown>>
  >();
  /** Per-thread active `resumeSessionQueue` calls so concurrent guarded `sendMessage` fails closed with `queue_conflict` instead of racing `thread/queue/start`. */
  private readonly inFlightQueueStarts = new Set<string>();
  /** Per-thread send admissions to block concurrent config mutations during send setup. */
  private readonly sendAdmissions = new Map<string, number>();
  /** In-flight managed async-question replies per thread to prevent duplicate question delivery or competing starts. */
  private readonly inFlightQuestionReplies = new Set<string>();
  /** Per-thread config overrides queued for the next `turn/start` (and reflected immediately in snapshots). */
  private readonly pendingConfigOverrides = new Map<string, SessionConfig>();
  /** Live config observed from `thread/resume` responses. */
  private readonly runtimeConfigSnapshots = new Map<string, SessionConfig>();
  /** Cached pre-turn fork sidecars (`<codexHome>/.podium-forks/<id>.json`). */
  private readonly forkSidecars = new Map<string, CodexForkSidecar>();
  /** Native IDs known not to have a fork sidecar on disk (confirmed ENOENT during discovery). */
  private readonly forkSidecarMissing = new Set<string>();
  /** Forked child IDs created by this process whose safety sidecar failed to persist. */
  private readonly unguardedForkIds = new Set<string>();
  /** Cached `model/list` + `config/read` catalog for Podium config pickers. */
  private configCatalogCache?: {
    models: SessionConfigOption[];
    defaultConfig?: SessionConfig;
    fetchedAt: number;
  };
  private configCatalogInFlight?: Promise<{
    models: SessionConfigOption[];
    defaultConfig?: SessionConfig;
  }>;
  /** Cached CLI availability (refreshed on probe or first write). */
  private cliAvailable: boolean | undefined;
  /** Per-session monotonic generation bumped on confirmed delete to discard stale async snapshots. */
  private readonly deleteGeneration = new Map<string, number>();
  /** Global monotonic delete epoch and per-session last-deleted epoch for exact uncached-read invalidation. */
  private deleteEpoch = 0;
  private readonly lastDeletedEpoch = new Map<string, number>();
  /** Managed or helper clients currently being torn down per session, retained until OS exit. */
  private readonly closingSessionGuards = new Map<
    string,
    Set<CodexAppServerClient>
  >();
  /** Clients being silently closed for delete so `handleClientClosed` skips `session_upsert` broadcasts. */
  private readonly silentClosingClients = new WeakSet<CodexAppServerClient>();
  /** Cached canonical cross-OS home check (fail-closed for symlinked cross-OS aliases). */
  private canonicalCrossOsCache?: { home: string; crossOs: boolean };
  private disposed = false;

  private watching = false;
  private onSessionCb?: (delta: SessionDelta) => void;
  private onEventCb?: (nativeId: string, event: SessionStreamEvent) => void;
  private readonly dirWatchers = new Map<string, fs.FSWatcher>();
  private readonly tailerOptions?: JsonlTailerOptions;
  private readonly loggedTailErrors = new Set<string>();
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>();
  private fallbackPollTimer?: NodeJS.Timeout;
  private watchedDayKey = "";

  constructor(options: CodexDriverOptions = {}) {
    this.getCodexHome =
      options.getCodexHome ??
      (() => process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
    this.now = options.now ?? Date.now;
    this.platform = options.platform ?? process.platform;
    this.watchDebounceMs = options.watchDebounceMs ?? WATCH_DEBOUNCE_MS;
    this.fallbackPollMs = options.fallbackPollMs ?? FALLBACK_POLL_MS;
    this.managedIdleTimeoutMs =
      options.managedIdleTimeoutMs ?? DEFAULT_MANAGED_IDLE_TIMEOUT_MS;
    this.timeoutReconcileGraceMs =
      options.timeoutReconcileGraceMs ?? CODEX_TIMEOUT_RECONCILE_GRACE_MS;
    this.codexCommand = options.codexCommand ?? "codex";
    this.checkCliAvailableFn =
      options.checkCliAvailable ??
      (() => isCodexCliAvailable(this.codexCommand, this.platform));
    // Skip spawning `--version` when unit tests stub `checkCliAvailable` without `getCliVersion`.
    const rawVersionProbe =
      options.getCliVersion ??
      (options.checkCliAvailable
        ? async () => undefined
        : () =>
            probeCliVersion(this.codexCommand, { platform: this.platform }));
    this.getCliVersionCached = createCliVersionCache(rawVersionProbe);
    this.checkExternalWriter = options.checkExternalWriter ?? codexWriter;
    this.probeExternalWriterForDeleteFn =
      options.probeExternalWriterForDelete ??
      (options.checkExternalWriter
        ? async (home, id) => {
            try {
              const writer = await options.checkExternalWriter!(home, id);
              return writer
                ? { status: "locked", writer }
                : { status: "unlocked" };
            } catch {
              return { status: "unknown" };
            }
          }
        : (home, id, probeOpts) =>
            probeCodexWriterForDelete(home, id, {
              platform: this.platform,
              ...(probeOpts?.ignorePid !== undefined
                ? { ignorePid: probeOpts.ignorePid }
                : {}),
            }));
    this.checkDaemonSocketFn =
      options.checkDaemonSocket ?? ((home) => hasCodexDaemonSocket(home));
    this.createClientFn =
      options.createAppServerClient ??
      ((opts) => new CodexAppServerClient(opts));
    this.tailerOptions = options.tailerOptions;
    this.taskProjection.setOnChanged((nativeId, snapshot) => {
      this.onTaskStateChangedCb?.(nativeId, snapshot);
      this.notifyChildTaskSubscribers(nativeId, {
        kind: "task_state",
        snapshot,
      });
    });
  }

  private notifyChildTaskSubscribers(
    nativeId: string,
    event: SessionStreamEvent,
  ): void {
    const childListeners = this.childTaskSubscribers.get(nativeId);
    if (!childListeners || childListeners.size === 0) {
      return;
    }
    for (const listener of Array.from(childListeners)) {
      try {
        listener(event);
      } catch (error) {
        logger.debug(
          `Codex child task subscriber error for ${nativeId}:`,
          error,
        );
      }
    }
  }

  private emitStreamEvent(nativeId: string, event: SessionStreamEvent): void {
    this.onEventCb?.(nativeId, event);
    this.notifyChildTaskSubscribers(nativeId, event);
  }

  setOnQueueStateChanged(
    callback: (nativeId: string, snapshot: SessionQueueSnapshot) => void,
  ): void {
    this.onQueueStateChangedCb = callback;
  }

  private onTaskStateChangedCb?: (
    nativeId: string,
    snapshot: SessionTaskSnapshot,
  ) => void;

  setOnTaskStateChanged(
    callback:
      ((nativeId: string, snapshot: SessionTaskSnapshot) => void) | undefined,
  ): void {
    this.onTaskStateChangedCb = callback;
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
    const runtime = this.runtimes.get(nativeId);
    if (runtime?.mode === "managed" && runtime.client.isOpen) {
      await this.pollCodexBackgroundTerminals(runtime);
    }
    return this.publishTaskSnapshot(nativeId, { emit: true });
  }

  private collectProjectedTasks(nativeId: string): SessionTask[] {
    const sessionTasks = new Map<string, SessionTask>();
    const activeTail = this.activeTails.get(nativeId);
    const runtime = this.runtimes.get(nativeId);
    if (activeTail) {
      for (const disk of activeTail.normalizer.getProjectedDiskTasks()) {
        const canReadDiskShell =
          disk.kind === "shell" &&
          Boolean(
            disk.hasOutput ||
            activeTail.normalizer.getDiskShellOutput(disk.id) ||
            runtime?.taskOutputBuffers.has(disk.id),
          );
        sessionTasks.set(disk.id, {
          id: disk.id,
          kind: disk.kind,
          nativeTaskId: disk.nativeTaskId,
          label: disk.label,
          ...(disk.detail ? { detail: disk.detail } : {}),
          ...(disk.resultSummary ? { resultSummary: disk.resultSummary } : {}),
          ...(disk.originCallId ? { originCallId: disk.originCallId } : {}),
          ...(disk.childSessionId
            ? { childSessionId: disk.childSessionId }
            : {}),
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
            ...(canReadDiskShell ? { readOutput: true } : {}),
          },
        });
      }
    }

    const pendingByChild = new Map<string, string[]>();
    for (const entry of this.pendingInteractions.values()) {
      if (entry.nativeId === nativeId && entry.childThreadId) {
        const list = pendingByChild.get(entry.childThreadId) ?? [];
        list.push(entry.pending.requestId);
        pendingByChild.set(entry.childThreadId, list);
      }
    }

    if (runtime?.mode === "managed") {
      const staleDiskCompletedKeys: string[] = [];
      for (const [liveKey, liveShell] of Array.from(
        runtime.liveBgTerminals.entries(),
      )) {
        const taskId = sanitizeTaskId("shell", liveShell.key);
        const existing = sessionTasks.get(taskId);
        // A terminal disk `CommandExecution` for the same `itemId` beats a
        // stale `liveBgTerminals` entry captured by an earlier poll.
        if (
          existing &&
          (existing.state === "completed" ||
            existing.state === "failed" ||
            existing.state === "cancelled")
        ) {
          staleDiskCompletedKeys.push(liveKey);
          continue;
        }
        sessionTasks.set(taskId, {
          ...(existing ?? {
            id: taskId,
            kind: "shell" as const,
            nativeTaskId: liveShell.nativeTaskId,
            label: liveShell.command || "Background command",
            capabilities: { ...PHASE1_TASK_CAPABILITIES },
          }),
          label: liveShell.command || existing?.label || "Background command",
          ...(liveShell.cwd
            ? { detail: liveShell.cwd }
            : existing?.detail
              ? { detail: existing.detail }
              : {}),
          state: "running",
          stateEvidence: "runtime",
          startedAt: existing?.startedAt ?? liveShell.startedAt,
          endedAt: undefined,
          durationMs: undefined,
          exitCode: undefined,
          capabilities: {
            ...PHASE1_TASK_CAPABILITIES,
            stop:
              !runtime.bgTerminalsListUnsupported &&
              !runtime.bgTerminalsTerminateUnsupported &&
              Boolean(liveShell.itemId && liveShell.processId),
            readOutput: true,
          },
        });
      }
      if (staleDiskCompletedKeys.length > 0) {
        this.retireStaleCodexLiveShells(runtime, staleDiskCompletedKeys);
      }

      for (const [childId, child] of runtime.childThreads) {
        const taskId = sanitizeTaskId("sub", childId);
        const existing = sessionTasks.get(taskId);
        const pendingIds = pendingByChild.get(childId);
        const resolvedLabel =
          child.label ??
          existing?.label ??
          this.resolveCachedChildLabel(runtime, childId) ??
          child.agentPath?.replace(/^\/root\//, "") ??
          "Subagent";
        const existingIsTerminal = Boolean(
          existing &&
          (existing.state === "completed" ||
            existing.state === "failed" ||
            existing.state === "cancelled"),
        );
        const existingEndedMs = existing?.endedAt
          ? Date.parse(existing.endedAt)
          : Number.NaN;
        const runtimeStartedMs = child.startedAt
          ? Date.parse(child.startedAt)
          : Number.NaN;
        const runtimeOutcomeMs =
          child.outcomeUpdatedAtMs ??
          (child.endedAt ? Date.parse(child.endedAt) : Number.NaN);
        const runtimeOutcomeIsNewer =
          child.lastOutcome !== undefined &&
          (!existingIsTerminal ||
            !Number.isFinite(existingEndedMs) ||
            (Number.isFinite(runtimeOutcomeMs) &&
              runtimeOutcomeMs >= existingEndedMs));
        // Only invalidate a disk `agent_message` summary when a confirmed new
        // invocation started strictly after the prior disk run ended (not when
        // live notification receipt time merely trails disk `completed_at_ms`
        // for the same run due to normal IPC delivery latency).
        const isConfirmedNewerInvocation =
          Number.isFinite(existingEndedMs) &&
          Number.isFinite(runtimeStartedMs) &&
          runtimeStartedMs > existingEndedMs;
        const resolvedState: SessionTaskState = child.active
          ? "running"
          : runtimeOutcomeIsNewer
            ? child.lastOutcome!
            : existingIsTerminal
              ? existing!.state
              : (child.lastOutcome ??
                (child.status === "error" ? "failed" : "unknown"));
        const stateEvidence = child.active
          ? "runtime"
          : runtimeOutcomeIsNewer
            ? "runtime"
            : existing?.stateEvidence === "transcript"
              ? "transcript"
              : "runtime";
        const resolvedStartedAt = child.active
          ? (child.startedAt ?? existing?.startedAt)
          : runtimeOutcomeIsNewer
            ? (child.startedAt ?? existing?.startedAt)
            : (existing?.startedAt ?? child.startedAt);
        const resolvedEndedAt = child.active
          ? undefined
          : runtimeOutcomeIsNewer
            ? (child.endedAt ?? existing?.endedAt)
            : (existing?.endedAt ?? child.endedAt);
        const computedRuntimeDuration =
          !child.active &&
          runtimeOutcomeIsNewer &&
          resolvedStartedAt &&
          resolvedEndedAt
            ? Math.max(
                0,
                Math.round(
                  Date.parse(resolvedEndedAt) - Date.parse(resolvedStartedAt),
                ),
              )
            : undefined;
        const resolvedDurationMs = child.active
          ? undefined
          : runtimeOutcomeIsNewer
            ? Number.isFinite(computedRuntimeDuration)
              ? computedRuntimeDuration
              : undefined
            : existing?.durationMs;
        const resolvedResultSummary = child.active
          ? undefined
          : isConfirmedNewerInvocation
            ? undefined
            : existing?.resultSummary;
        sessionTasks.set(taskId, {
          ...(existing ?? {
            id: taskId,
            kind: "subagent" as const,
            nativeTaskId: childId,
            label: resolvedLabel,
            childSessionId: makeSessionId("codex", childId),
            capabilities: {
              ...PHASE1_TASK_CAPABILITIES,
              openTranscript: true,
            },
          }),
          label: resolvedLabel,
          childSessionId:
            existing?.childSessionId ?? makeSessionId("codex", childId),
          ...(child.active && child.activeTurnId
            ? { activeChildTurnId: child.activeTurnId }
            : { activeChildTurnId: undefined }),
          state: resolvedState,
          stateEvidence,
          ...(resolvedStartedAt ? { startedAt: resolvedStartedAt } : {}),
          endedAt: resolvedEndedAt,
          durationMs: resolvedDurationMs,
          exitCode: child.active ? undefined : existing?.exitCode,
          resultSummary: resolvedResultSummary,
          ...(pendingIds && pendingIds.length > 0
            ? { pendingInteractionIds: pendingIds }
            : {}),
          capabilities: {
            ...PHASE1_TASK_CAPABILITIES,
            stop: Boolean(child.active && child.activeTurnId),
            openTranscript: true,
          },
        });
      }
    }

    return Array.from(sessionTasks.values());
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
    const tasks = this.collectProjectedTasks(nativeId);
    if (tasks.length === 0 && !hadCached) {
      return undefined;
    }
    const { snapshot } = this.taskProjection.publish(nativeId, {
      sessionId: makeSessionId("codex", nativeId),
      tasks,
      emit: options?.emit ?? true,
      rotateGeneration: options?.rotateGeneration,
    });
    if (options?.emit !== false) {
      this.scheduleActivitySessionEmitForThread(nativeId);
    }
    return snapshot;
  }

  private computeSessionActivitySummary(
    nativeId: string,
  ): SessionActivitySummary | undefined {
    const runtime = this.runtimes.get(nativeId);
    const runtimeSummary =
      runtime?.mode === "managed"
        ? runtime.backgroundTasks.toActivitySummary()
        : undefined;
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

  private ensureCodexTaskOutputBuffer(
    runtime: ThreadRuntimeState,
    taskId: string,
  ): BoundedTaskOutputBuffer {
    let buf = runtime.taskOutputBuffers.get(taskId);
    if (!buf) {
      buf = new BoundedTaskOutputBuffer();
      runtime.taskOutputBuffers.set(taskId, buf);
      runtime.evictedTaskOutputBufferIds.delete(taskId);
      if (runtime.taskOutputBuffers.size > CODEX_MAX_TASK_OUTPUT_BUFFERS) {
        const activeLiveTaskIds = new Set<string>();
        for (const liveShell of runtime.liveBgTerminals.values()) {
          activeLiveTaskIds.add(sanitizeTaskId("shell", liveShell.key));
        }
        for (const key of runtime.taskOutputBuffers.keys()) {
          if (runtime.taskOutputBuffers.size <= CODEX_MAX_TASK_OUTPUT_BUFFERS) {
            break;
          }
          if (key === taskId || activeLiveTaskIds.has(key)) {
            continue;
          }
          const evicted = runtime.taskOutputBuffers.get(key);
          runtime.taskOutputBuffers.delete(key);
          runtime.confirmedBgShellTaskIds.delete(key);
          if (evicted && evicted.totalBytes > 0) {
            runtime.evictedTaskOutputBufferIds.add(key);
          }
        }
        while (runtime.taskOutputBuffers.size > CODEX_MAX_TASK_OUTPUT_BUFFERS) {
          const oldest = runtime.taskOutputBuffers.keys().next().value;
          if (!oldest || oldest === taskId) {
            break;
          }
          const evicted = runtime.taskOutputBuffers.get(oldest);
          runtime.taskOutputBuffers.delete(oldest);
          runtime.confirmedBgShellTaskIds.delete(oldest);
          if (evicted && evicted.totalBytes > 0) {
            runtime.evictedTaskOutputBufferIds.add(oldest);
          }
        }
      }
    }
    return buf;
  }

  private appendCodexTaskOutput(
    runtime: ThreadRuntimeState,
    taskId: string,
    delta: string,
  ): void {
    const buf = this.ensureCodexTaskOutputBuffer(runtime, taskId);
    buf.append(delta);
  }

  private reconcileCodexCompletedOutput(
    runtime: ThreadRuntimeState,
    taskId: string,
    completedOutput: string,
  ): void {
    if (!completedOutput) {
      return;
    }
    const buf = this.ensureCodexTaskOutputBuffer(runtime, taskId);
    buf.reconcileCompletedOutput(completedOutput);
  }

  async readTaskOutput(
    nativeId: string,
    taskId: string,
    options?: ReadTaskOutputOptions,
  ): Promise<TaskOutputResult> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Codex driver has been disposed",
      );
    }
    let activeTail = this.activeTails.get(nativeId);
    if (!activeTail) {
      activeTail = await this.ensureActiveTail(nativeId, {
        emitInitial: false,
      });
    }
    const runtime = this.runtimes.get(nativeId);
    const projected = this.collectProjectedTasks(nativeId);
    const match = projected.find((t) => t.id === taskId);
    const isKnownLiveShell = Boolean(
      runtime?.mode === "managed" &&
      Array.from(runtime.liveBgTerminals.values()).some(
        (liveShell) => sanitizeTaskId("shell", liveShell.key) === taskId,
      ),
    );
    const isProjectedShell = match?.kind === "shell";
    const isConfirmedBgShell = Boolean(
      runtime?.mode === "managed" &&
      runtime.confirmedBgShellTaskIds.has(taskId),
    );
    const liveBuf =
      isKnownLiveShell || isProjectedShell || isConfirmedBgShell
        ? runtime?.taskOutputBuffers.get(taskId)
        : undefined;
    const diskBuf = activeTail?.normalizer.getDiskShellOutput(taskId);
    if (liveBuf && diskBuf) {
      // Prefer whichever buffer observed more bytes so a partial post-resume
      // live delta buffer never shadows a fuller disk-persisted output, while
      // an active/fuller live buffer still wins over a truncated disk summary.
      return (
        diskBuf.totalBytes > liveBuf.totalBytes ? diskBuf : liveBuf
      ).readTail(options?.tailBytes);
    }
    if (liveBuf) {
      return liveBuf.readTail(options?.tailBytes);
    }
    if (diskBuf) {
      return diskBuf.readTail(options?.tailBytes);
    }
    const wasEvictedNonEmpty = Boolean(
      runtime?.evictedTaskOutputBufferIds.has(taskId),
    );
    if ((isKnownLiveShell || isConfirmedBgShell) && !wasEvictedNonEmpty) {
      return { content: "", truncated: false, totalBytes: 0 };
    }
    if (!match) {
      throw new AgentControlError("task_not_found", "Task not found");
    }
    throw new AgentControlError(
      "unsupported",
      "Output log is not available for this task",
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
        "Codex driver has been disposed",
      );
    }
    const runtime = this.runtimes.get(nativeId);
    if (!runtime || runtime.mode !== "managed") {
      throw new AgentControlError(
        "unsupported",
        "Stopping background tasks requires a Podium-managed Codex runtime",
      );
    }
    if (!runtime.client.isOpen) {
      throw new AgentControlError(
        "task_conflict",
        "Managed Codex runtime is no longer open; refresh and try again",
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
    const expectedConnSeq = runtime.connSeq;

    if (target.kind === "shell") {
      if (
        runtime.bgTerminalsListUnsupported ||
        runtime.bgTerminalsTerminateUnsupported
      ) {
        throw new AgentControlError(
          "unsupported",
          "This Codex CLI version does not support terminating background terminals",
        );
      }
      let liveShell: CodexLiveBackgroundTerminal | undefined;
      for (const candidate of runtime.liveBgTerminals.values()) {
        if (sanitizeTaskId("shell", candidate.key) === taskId) {
          liveShell = candidate;
          break;
        }
      }
      if (!liveShell) {
        throw new AgentControlError(
          "task_conflict",
          "Background command is no longer running",
        );
      }

      // Re-verify live `(itemId, processId)` identity right before dispatching
      // `terminate` so a stale/reused `processId` can never hit an unrelated shell.
      // Require BOTH identifiers — processId-only termination is unsafe under PID reuse.
      const targetThreadId = liveShell.threadId;
      const expectedItemId = liveShell.itemId;
      const expectedProcessId = liveShell.processId;
      if (!expectedItemId || !expectedProcessId) {
        throw new AgentControlError(
          "unsupported",
          "Background command does not expose both itemId and processId required for safe termination",
        );
      }
      let verifiedProcessId: string | undefined;
      let cursor: string | undefined;
      for (let page = 0; page < CODEX_BG_TERMINALS_MAX_PAGES; page++) {
        let res: unknown;
        try {
          res = await runtime.client.request(
            "thread/backgroundTerminals/list",
            {
              threadId: targetThreadId,
              limit: CODEX_BG_TERMINALS_PAGE_LIMIT,
              ...(cursor ? { cursor } : {}),
            },
          );
        } catch (error) {
          if (isBgTerminalsUnsupportedError(error)) {
            runtime.bgTerminalsListUnsupported = true;
            runtime.liveBgTerminals.clear();
            runtime.completedBgShellSeqByKey.clear();
            runtime.backgroundTasks.reconcileTasks([], CODEX_SHELL_SCOPE);
            this.publishTaskSnapshot(nativeId);
            throw new AgentControlError(
              "unsupported",
              "This Codex CLI version does not support terminating background terminals",
            );
          }
          if (isCodexThreadNotFoundError(error, targetThreadId)) {
            break;
          }
          throw new AgentControlError(
            "runtime_unavailable",
            `Failed to verify background command before stopping: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (
          this.disposed ||
          this.runtimes.get(nativeId) !== runtime ||
          runtime.connSeq !== expectedConnSeq ||
          !runtime.client.isOpen
        ) {
          throw new AgentControlError(
            "task_conflict",
            "Managed Codex runtime changed while stopping the task",
          );
        }
        const rec = asRecord(res);
        if (!rec || !Array.isArray(rec.data)) {
          throw new AgentControlError(
            "runtime_unavailable",
            "Codex returned an invalid background terminal listing",
          );
        }
        for (const raw of rec.data) {
          const item = asRecord(raw);
          const itemProcessId = asString(item?.processId);
          const itemItemId = asString(item?.itemId);
          if (
            !itemProcessId ||
            !itemItemId ||
            itemProcessId !== expectedProcessId ||
            itemItemId !== expectedItemId
          ) {
            continue;
          }
          verifiedProcessId = itemProcessId;
          break;
        }
        if (verifiedProcessId) {
          break;
        }
        const nextCursor = asString(rec.nextCursor);
        if (!nextCursor || nextCursor === cursor) {
          break;
        }
        cursor = nextCursor;
      }

      const postListCached = this.taskProjection.getCached(nativeId);
      const stillLive = runtime.liveBgTerminals.get(liveShell.key);
      if (
        !verifiedProcessId ||
        !postListCached ||
        postListCached.generation !== input.generation ||
        !stillLive ||
        stillLive.processId !== expectedProcessId ||
        stillLive.itemId !== expectedItemId
      ) {
        await this.pollCodexBackgroundTerminals(runtime).catch(() => undefined);
        throw new AgentControlError(
          "task_conflict",
          "Background command is no longer running",
        );
      }

      let terminateRes: unknown;
      try {
        terminateRes = await runtime.client.request(
          "thread/backgroundTerminals/terminate",
          {
            threadId: targetThreadId,
            processId: verifiedProcessId,
          },
        );
      } catch (error) {
        if (isBgTerminalsUnsupportedError(error)) {
          runtime.bgTerminalsTerminateUnsupported = true;
          this.publishTaskSnapshot(nativeId);
          throw new AgentControlError(
            "unsupported",
            "This Codex CLI version does not support terminating background terminals",
          );
        }
        const msg = error instanceof Error ? error.message : String(error);
        if (
          /not found|no such|already (?:exited|stopped|terminated|completed)|not running/i.test(
            msg,
          )
        ) {
          await this.pollCodexBackgroundTerminals(runtime).catch(
            () => undefined,
          );
          throw new AgentControlError(
            "task_conflict",
            "Background command is no longer running",
          );
        }
        throw new AgentControlError(
          "runtime_unavailable",
          `Failed to stop background command: ${msg}`,
        );
      }

      const terminated = asRecord(terminateRes)?.terminated;
      if (terminated !== true) {
        await this.pollCodexBackgroundTerminals(runtime).catch(() => undefined);
        throw new AgentControlError(
          "task_conflict",
          "Background command was not terminated; refresh and try again",
        );
      }

      await this.pollCodexBackgroundTerminals(runtime).catch(() => undefined);
      return { stopped: true, action: "stopped" };
    }

    if (target.kind === "subagent") {
      const expectedTurnId = input.expectedTurnId?.trim();
      if (!expectedTurnId) {
        throw new AgentControlError(
          "task_conflict",
          "expectedTurnId is required to interrupt a Codex subagent turn",
        );
      }
      const child = runtime.childThreads.get(target.nativeTaskId);
      if (
        !child ||
        !child.active ||
        child.activeTurnId !== expectedTurnId ||
        runtime.connSeq !== expectedConnSeq
      ) {
        throw new AgentControlError(
          "task_conflict",
          "Subagent turn is no longer active; refresh and try again",
        );
      }
      try {
        await runtime.client.request("turn/interrupt", {
          threadId: target.nativeTaskId,
          turnId: expectedTurnId,
        });
      } catch (error) {
        if (
          isTurnNotRunningError(error) ||
          isCodexThreadNotFoundError(error, target.nativeTaskId)
        ) {
          throw new AgentControlError(
            "task_conflict",
            "Subagent turn is no longer running",
          );
        }
        throw new AgentControlError(
          "runtime_unavailable",
          `Failed to interrupt subagent turn: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return { stopped: true, action: "interrupted" };
    }

    throw new AgentControlError(
      "unsupported",
      `Stopping tasks of kind "${target.kind}" is not supported`,
    );
  }

  hasActiveManagedTurn(nativeId: string): boolean {
    const runtime = this.runtimes.get(nativeId);
    if (!runtime) {
      return false;
    }
    return (
      runtime.status === "running" ||
      Boolean(runtime.activeTurnId) ||
      this.getForegroundPendingInteractions(nativeId).length > 0
    );
  }

  private getSessionsRoot(): string {
    return path.join(this.getCodexHome(), "sessions");
  }

  private getSessionIndexPath(): string {
    return path.join(this.getCodexHome(), "session_index.jsonl");
  }

  private getForkSidecarDir(): string {
    return path.join(this.getCodexHome(), CODEX_FORK_SIDECAR_DIR);
  }

  private getForkSidecarPath(nativeId: string): string {
    return path.join(this.getForkSidecarDir(), `${nativeId}.json`);
  }

  private async loadForkSidecar(
    nativeId: string,
    options?: { fresh?: boolean; strict?: boolean },
  ): Promise<CodexForkSidecar | undefined> {
    if (!isSafeNativeId(nativeId)) {
      return undefined;
    }
    const fresh = Boolean(options?.fresh);
    const strict = Boolean(options?.strict);
    if (!fresh) {
      const cached = this.forkSidecars.get(nativeId);
      if (cached) {
        return cached;
      }
      if (this.forkSidecarMissing.has(nativeId)) {
        return undefined;
      }
    }
    let codexHome: string;
    try {
      codexHome = await fsPromises.realpath(this.getCodexHome());
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        if (!fresh) {
          this.forkSidecarMissing.add(nativeId);
        }
        return undefined;
      }
      if (strict) {
        throw new AgentControlError(
          "runtime_unavailable",
          "Unable to resolve Codex home directory while checking fork safety metadata",
        );
      }
      return undefined;
    }
    const dir = path.join(codexHome, CODEX_FORK_SIDECAR_DIR);
    try {
      await assertSafeDescendantDir(codexHome, dir, this.platform);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        if (!fresh) {
          this.forkSidecarMissing.add(nativeId);
        }
        return undefined;
      }
      if (strict) {
        if (err instanceof AgentControlError) {
          throw err;
        }
        throw new AgentControlError(
          "runtime_unavailable",
          "Unable to verify Codex fork metadata directory",
        );
      }
      return undefined;
    }
    const sidecarPath = path.join(dir, `${nativeId}.json`);
    try {
      await fsPromises.lstat(sidecarPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        this.forkSidecars.delete(nativeId);
        if (!fresh) {
          this.forkSidecarMissing.add(nativeId);
        }
        return undefined;
      }
      if (strict) {
        throw new AgentControlError(
          "runtime_unavailable",
          "Unable to inspect Codex fork safety metadata",
        );
      }
      return undefined;
    }
    const raw = await readSafeBoundedTextFile(
      sidecarPath,
      FORK_SIDECAR_MAX_BYTES,
    );
    if (!raw) {
      if (strict) {
        throw new AgentControlError(
          "workspace_forbidden",
          "Codex fork safety metadata is unreadable or invalid",
        );
      }
      return undefined;
    }
    const parsed = parseCodexForkSidecar(raw);
    if (!parsed) {
      if (strict) {
        throw new AgentControlError(
          "workspace_forbidden",
          "Codex fork safety metadata is malformed",
        );
      }
      return undefined;
    }
    this.forkSidecarMissing.delete(nativeId);
    this.forkSidecars.set(nativeId, parsed);
    return parsed;
  }

  private async persistForkSidecar(
    nativeId: string,
    sidecar: CodexForkSidecar,
  ): Promise<void> {
    const codexHome = await fsPromises.realpath(this.getCodexHome());
    const dir = path.join(codexHome, CODEX_FORK_SIDECAR_DIR);
    await fsPromises.mkdir(dir, { recursive: true, mode: 0o700 });
    const dirInfo = await assertSafeDescendantDir(
      codexHome,
      dir,
      this.platform,
    );
    const targetPath = path.join(dir, `${nativeId}.json`);
    await writeSafeAtomicTextFile(targetPath, `${JSON.stringify(sidecar)}\n`, {
      canonicalRoot: codexHome,
      expectedParent: dirInfo,
      platform: this.platform,
    });
    this.unguardedForkIds.delete(nativeId);
    this.forkSidecarMissing.delete(nativeId);
    this.forkSidecars.set(nativeId, sidecar);
  }

  private async removeForkSidecar(nativeId: string): Promise<void> {
    this.forkSidecars.delete(nativeId);
    this.forkSidecarMissing.add(nativeId);
    if (!isSafeNativeId(nativeId)) {
      return;
    }
    let codexHome: string;
    try {
      codexHome = await fsPromises.realpath(this.getCodexHome());
    } catch {
      return;
    }
    const dir = path.join(codexHome, CODEX_FORK_SIDECAR_DIR);
    let dirInfo: { canonicalDir: string; dev: bigint; ino: bigint };
    try {
      dirInfo = await assertSafeDescendantDir(codexHome, dir, this.platform);
    } catch {
      return;
    }
    const targetPath = path.join(dir, `${nativeId}.json`);
    let lst: fs.BigIntStats;
    try {
      lst = await fsPromises.lstat(targetPath, { bigint: true });
    } catch {
      return;
    }
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return;
    }
    const raw = await readSafeBoundedTextFile(
      targetPath,
      FORK_SIDECAR_MAX_BYTES,
    );
    if (!raw || !parseCodexForkSidecar(raw)) {
      return;
    }
    try {
      await reverifyDirIdentity(codexHome, dir, dirInfo, this.platform);
      const lstAfter = await fsPromises.lstat(targetPath, { bigint: true });
      if (
        lstAfter.isSymbolicLink() ||
        !lstAfter.isFile() ||
        (lst.ino !== 0n &&
          lstAfter.ino !== 0n &&
          (lstAfter.dev !== lst.dev || lstAfter.ino !== lst.ino))
      ) {
        return;
      }
      await fsPromises.unlink(targetPath);
    } catch {
      // Ignore concurrent deletion or identity mismatch; never delete unverified files.
    }
  }

  private async pruneStaleForkSidecars(): Promise<void> {
    let codexHome: string;
    try {
      codexHome = await fsPromises.realpath(this.getCodexHome());
    } catch {
      return;
    }
    const dir = path.join(codexHome, CODEX_FORK_SIDECAR_DIR);
    try {
      await assertSafeDescendantDir(codexHome, dir, this.platform);
    } catch {
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = await fsPromises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    let checked = 0;
    for (const entry of entries) {
      if (checked >= 64) {
        break;
      }
      if (!entry.isFile() || !entry.name.endsWith(".json")) {
        continue;
      }
      const id = entry.name.slice(0, -".json".length);
      if (!isSafeNativeId(id)) {
        continue;
      }
      checked += 1;
      const fp = this.idToPath.get(id);
      if (fp) {
        const cached = this.metaCache.get(fp);
        if (cached?.hasTurnContext) {
          await this.removeForkSidecar(id);
        }
        continue;
      }
      // Only remove an unindexed sidecar if it records an authoritative rolloutPath
      // whose `lstat` explicitly reports `ENOENT`; never prune on bounded-search misses.
      const raw = await readSafeBoundedTextFile(
        path.join(dir, entry.name),
        FORK_SIDECAR_MAX_BYTES,
      );
      const parsed = raw ? parseCodexForkSidecar(raw) : undefined;
      if (parsed?.rolloutPath) {
        try {
          await fsPromises.lstat(parsed.rolloutPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
            await this.removeForkSidecar(id);
          }
        }
      }
    }
  }

  private hasRolloutTurnContext(nativeId: string): boolean {
    const active = this.activeTails.get(nativeId);
    if (active?.initialized) {
      return active.normalizer.meta.hasTurnContext;
    }
    const fp = this.idToPath.get(nativeId);
    if (fp) {
      const cached = this.metaCache.get(fp);
      if (cached) {
        return cached.hasTurnContext;
      }
    }
    return false;
  }

  private getRolloutDiskSize(nativeId: string): number {
    const active = this.activeTails.get(nativeId);
    if (active?.initialized) {
      return active.lastSize;
    }
    const fp = this.idToPath.get(nativeId);
    if (fp) {
      const cached = this.metaCache.get(fp);
      if (cached) {
        return cached.size;
      }
    }
    return 0;
  }

  private hasPersistedHistoryForFork(nativeId: string): boolean {
    const active = this.activeTails.get(nativeId);
    if (active && active.lastSize > 0) {
      return true;
    }
    const fp = this.idToPath.get(nativeId);
    if (fp) {
      const cached = this.metaCache.get(fp);
      if (cached) {
        return cached.size > 0;
      }
      return true;
    }
    return false;
  }

  private resolveEffectiveForkPermissionMode(
    nativeId: string,
  ): string | undefined {
    if (!this.hasRolloutTurnContext(nativeId)) {
      const sidecar = this.forkSidecars.get(nativeId);
      if (sidecar) {
        return sidecar.explicitPermissionMode ?? sidecar.safePermissionMode;
      }
    }
    return this.pendingConfigOverrides.get(nativeId)?.permissionMode;
  }

  private async isCrossOsHomeCanonical(): Promise<boolean> {
    const home = this.getCodexHome();
    const crossOs = await isCrossOsStorageHome(home, this.platform);
    this.canonicalCrossOsCache = { home, crossOs };
    return crossOs;
  }

  private isCrossOsHomeCached(): boolean {
    const home = this.getCodexHome();
    if (this.canonicalCrossOsCache?.home === home) {
      return this.canonicalCrossOsCache.crossOs;
    }
    return this.isCrossOsHome();
  }

  /**
   * Reads and caches `<codexHome>/session_index.jsonl`, recording any thread IDs
   * whose disk custom name changed since the previous load into
   * `pendingIndexTitleBroadcasts` so a read (`listSessions`/`getSession`) never
   * consumes a change before the watcher broadcasts `session_upsert`.
   *
   * The very first load establishes a baseline without queuing historical entries
   * for broadcast, avoiding scanning up to 200 rollouts per archived thread.
   */
  private async refreshSessionIndex(): Promise<string[]> {
    // Serialize concurrent index reads so two overlapping callers never both
    // observe `isInitialLoad = true` or interleave stale snapshots.
    const next = this.sessionIndexRefreshChain
      .catch(() => undefined)
      .then(() => this.performRefreshSessionIndex());
    this.sessionIndexRefreshChain = next;
    return next;
  }

  private async performRefreshSessionIndex(): Promise<string[]> {
    if (this.disposed) {
      return [];
    }
    const indexPath = this.getSessionIndexPath();
    const isInitialLoad = !this.sessionIndexInitialized;
    const prevNames =
      this.sessionIndexCache?.names ?? new Map<string, string>();
    let stat: fs.Stats;
    try {
      stat = await fsPromises.lstat(indexPath);
      if (this.disposed) {
        return [];
      }
      if (!stat.isFile() || stat.isSymbolicLink()) {
        this.sessionIndexInitialized = true;
        if (this.sessionIndexCache && this.sessionIndexCache.names.size > 0) {
          const changed = Array.from(this.sessionIndexCache.names.keys());
          for (const id of changed) {
            this.runtimeTitleOverrides.delete(id);
            if (!isInitialLoad) {
              this.pendingIndexTitleBroadcasts.add(id);
            }
          }
          this.sessionIndexCache = undefined;
          return changed;
        }
        this.sessionIndexCache = undefined;
        return [];
      }
    } catch {
      if (this.disposed) {
        return [];
      }
      this.sessionIndexInitialized = true;
      if (this.sessionIndexCache && this.sessionIndexCache.names.size > 0) {
        const changed = Array.from(this.sessionIndexCache.names.keys());
        for (const id of changed) {
          this.runtimeTitleOverrides.delete(id);
          if (!isInitialLoad) {
            this.pendingIndexTitleBroadcasts.add(id);
          }
        }
        this.sessionIndexCache = undefined;
        return changed;
      }
      this.sessionIndexCache = undefined;
      return [];
    }

    if (
      this.sessionIndexCache &&
      this.sessionIndexCache.filePath === indexPath &&
      this.sessionIndexCache.mtimeMs === stat.mtimeMs &&
      this.sessionIndexCache.size === stat.size
    ) {
      return [];
    }

    let content: string;
    try {
      content = await fsPromises.readFile(indexPath, "utf8");
    } catch {
      return [];
    }
    if (this.disposed) {
      return [];
    }

    const nextNames = parseCodexSessionIndex(content);
    this.sessionIndexCache = {
      filePath: indexPath,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      names: nextNames,
    };
    this.sessionIndexInitialized = true;

    const changed: string[] = [];
    for (const [id, name] of nextNames) {
      if (prevNames.get(id) !== name) {
        changed.push(id);
        const prevOverride = this.runtimeTitleOverrides.get(id);
        this.runtimeTitleOverrides.delete(id);
        if (!isInitialLoad && prevOverride !== name) {
          this.pendingIndexTitleBroadcasts.add(id);
        }
      }
    }
    for (const id of prevNames.keys()) {
      if (!nextNames.has(id)) {
        changed.push(id);
        this.runtimeTitleOverrides.delete(id);
        if (!isInitialLoad) {
          this.pendingIndexTitleBroadcasts.add(id);
        }
      }
    }
    return changed;
  }

  private getCustomTitle(nativeId: string): string | undefined {
    return (
      this.runtimeTitleOverrides.get(nativeId) ??
      this.sessionIndexCache?.names.get(nativeId)
    );
  }

  private async ensureCliAvailable(): Promise<boolean> {
    if (this.cliAvailable === undefined) {
      this.cliAvailable = await this.checkCliAvailableFn();
    }
    return this.cliAvailable;
  }

  private isCrossOsHome(): boolean {
    return isCrossOsMount(this.getCodexHome(), this.platform);
  }

  /**
   * Projects live runtime state (controlMode, authoritative status, pending
   * interactions, lockState, capabilities) onto a base JSONL-derived session.
   */
  private decorateSession(base: UnifiedSession): UnifiedSession {
    const runtime = this.runtimes.get(base.nativeId);
    const pending = this.getPendingInteractions(base.nativeId);
    const foregroundPending = pending.filter((p) => !p.origin);
    const lock = this.lockStates.get(base.nativeId);
    const created = this.createdSessions.get(base.nativeId);
    const lastError = this.lastErrorBySession.get(base.nativeId);
    const sidecar = this.forkSidecars.get(base.nativeId);
    const hasTurnContext = this.hasRolloutTurnContext(base.nativeId);
    const diskSize = this.getRolloutDiskSize(base.nativeId);

    const controlMode: SessionControlMode = runtime
      ? runtime.mode
      : "discovered";

    // A busy Codex fork can carry a trailing `task_started` copied from the
    // source rollout before any post-fork turn runs; keep it `idle` while no
    // post-fork bytes have been written and no live runtime exists.
    const forcePreTurnForkIdle =
      !runtime &&
      !lastError &&
      sidecar !== undefined &&
      !hasTurnContext &&
      sidecar.baseSize > 0 &&
      diskSize <= sidecar.baseSize;

    let status: SessionStatus = runtime
      ? runtime.status
      : lastError
        ? "error"
        : forcePreTurnForkIdle
          ? "idle"
          : base.status;
    // An idle Desktop row is only a probe hint. The verified owner can confirm a quiet question.
    const quietDesktop =
      !runtime &&
      !forcePreTurnForkIdle &&
      status === "idle" &&
      base.source === "desktop";
    const observedRequestId =
      !foregroundPending.length &&
      (quietDesktop ||
        (status === "running" &&
          (!runtime ||
            (runtime.activeTurnId &&
              runtime.activeTurnId === base.activeTurnId))))
        ? base.observedRequestId
        : undefined;
    if (
      (observedRequestId && !quietDesktop) ||
      foregroundPending.some((p) => p.kind === "user_input")
    ) {
      status = "waiting_question";
    } else if (foregroundPending.length > 0) {
      status = "waiting_approval";
    }

    const crossOs = this.isCrossOsHomeCached();
    const canForkBase = !crossOs && this.cliAvailable !== false;
    const canFork =
      canForkBase && this.hasPersistedHistoryForFork(base.nativeId);
    const canWrite = canForkBase && lock?.state !== "busy";
    const isBusyWithTurn =
      status === "running" ||
      status === "waiting_approval" ||
      status === "waiting_question" ||
      (runtime !== undefined &&
        (runtime.status === "running" || Boolean(runtime.activeTurnId))) ||
      foregroundPending.length > 0;
    const isConfigTransitioning =
      this.pendingRuntimes.has(base.nativeId) ||
      (this.sendAdmissions.get(base.nativeId) ?? 0) > 0 ||
      (this.closingSessionGuards.get(base.nativeId)?.size ?? 0) > 0;
    const canConfigureRunningRuntime =
      !isConfigTransitioning &&
      runtime !== undefined &&
      runtime.mode === "managed" &&
      runtime.client.isOpen &&
      foregroundPending.length === 0 &&
      status !== "waiting_approval" &&
      status !== "waiting_question";
    const isSubagent = isConfirmedSubagentSession(base);
    const capabilities: AgentCapabilities = isSubagent
      ? { ...READ_ONLY_SUBAGENT_CAPABILITIES }
      : canWrite
        ? {
            ...INTERACTIVE_CODEX_CAPABILITIES,
            queueMessage: this.queueRpcSupported !== false,
            // Codex `thread/name/set` updates `session_index.jsonl` via app-server
            // without needing `thread/resume`, so it works cleanly even mid-turn.
            forkSession: canFork,
            renameSession: true,
            configureSession:
              !isConfigTransitioning &&
              (!isBusyWithTurn || canConfigureRunningRuntime),
            createSession: true,
            deleteSession: !isBusyWithTurn && controlMode !== "attached",
          }
        : {
            ...READ_ONLY_CODEX_CAPABILITIES,
            forkSession: canFork,
          };
    const customTitle = this.getCustomTitle(base.nativeId);
    const fallbackTitle =
      base.title && base.title !== "Untitled Codex Session"
        ? base.title
        : ((isSubagent ? base.lineage?.label : undefined) ??
          created?.session.title ??
          base.title);
    const effectiveCwd =
      base.cwd || sidecar?.canonicalCwd || created?.session.cwd || "";
    const forkPermissionConfig: SessionConfig | undefined =
      sidecar && !hasTurnContext
        ? {
            permissionMode:
              sidecar.explicitPermissionMode ?? sidecar.safePermissionMode,
          }
        : undefined;
    const mergedConfig = mergeConfigValues(
      mergeConfigValues(
        mergeConfigValues(
          mergeConfigValues(created?.session.config, base.config),
          forkPermissionConfig,
        ),
        runtime ? this.runtimeConfigSnapshots.get(base.nativeId) : undefined,
      ),
      this.pendingConfigOverrides.get(base.nativeId),
    );
    const forkedFrom = base.forkedFrom ?? sidecar?.forkedFrom;
    const activity = this.computeSessionActivitySummary(base.nativeId);
    const { activity: _prevActivity, ...cleanBase } = base;

    return {
      ...cleanBase,
      observedRequestId,
      title: customTitle || fallbackTitle || "Untitled Codex Session",
      cwd: effectiveCwd,
      controlMode,
      status,
      activeTurnId:
        status === "running" || (observedRequestId && runtime)
          ? runtime
            ? runtime.activeTurnId
            : base.activeTurnId
          : undefined,
      capabilities,
      ...(mergedConfig ? { config: mergedConfig } : {}),
      ...(forkedFrom ? { forkedFrom } : {}),
      ...(lock
        ? {
            lockState: lock.state,
            ...(lock.reason ? { lockReason: lock.reason } : {}),
          }
        : {}),
      ...(lastError && status === "error" ? { lastError } : {}),
      ...(pending.length > 0 ? { pendingInteractions: pending } : {}),
      ...(activity ? { activity } : {}),
    };
  }

  private publishSessionUpsert(decorated: UnifiedSession): void {
    if (!this.onSessionCb) {
      return;
    }
    this.lastEmittedActivityBySession.set(
      decorated.nativeId,
      decorated.activity ? { ...decorated.activity } : undefined,
    );
    const current = this.computeSessionActivitySummary(decorated.nativeId);
    if (activitySummariesEqual(decorated.activity, current)) {
      this.clearSessionActivityEmitTimer(decorated.nativeId);
    }
    const runtime = this.runtimes.get(decorated.nativeId);
    if (runtime && runtime.mode === "managed") {
      runtime.lastEmittedActivity = decorated.activity;
      if (activitySummariesEqual(decorated.activity, current)) {
        this.clearActivityEmitTimer(runtime);
      }
    }
    this.onSessionCb({
      type: "session_upsert",
      sessionId: decorated.id,
      session: decorated,
    });
  }

  private async emitSessionUpdateForThread(nativeId: string): Promise<void> {
    if (!this.onSessionCb) {
      return;
    }
    const gen = this.deleteGeneration.get(nativeId) ?? 0;
    const active = this.activeTails.get(nativeId);
    let base = active?.initialized ? active.session : undefined;
    if (!base) {
      const filePath = this.idToPath.get(nativeId);
      if (filePath) {
        base = this.metaCache.get(filePath)?.session;
      }
    }
    if (!base) {
      base = await this.getSession(nativeId);
    }
    if ((this.deleteGeneration.get(nativeId) ?? 0) !== gen) {
      return;
    }
    if (!base) {
      base = this.createdSessions.get(nativeId)?.session;
    }
    if (!base) {
      return;
    }
    const decorated = this.decorateSession(base);
    this.publishSessionUpsert(decorated);
  }

  async probe(options?: ProbeOptions): Promise<AgentInfo> {
    const sessionsRoot = this.getSessionsRoot();
    const warnings: string[] = [];

    this.cliAvailable = await this.checkCliAvailableFn();
    const cliVersionPromise = this.cliAvailable
      ? this.getCliVersionCached(Boolean(options?.refresh))
      : Promise.resolve(undefined);

    let storageReadable = false;
    let storageMissing = false;
    let storageReadError = false;
    let sessionCount = 0;
    let sessionCountCapped = false;
    try {
      const st = await fsPromises.stat(sessionsRoot);
      if (!st.isDirectory()) {
        storageReadError = true;
        warnings.push(
          `Codex sessions path is not a directory at ${sessionsRoot}`,
        );
      } else {
        // Require both read and traverse (search) permission on POSIX so a
        // mode-0400 directory is not misreported as healthy with 0 sessions.
        await fsPromises.access(
          sessionsRoot,
          fs.constants.R_OK | fs.constants.X_OK,
        );
        await fsPromises.readdir(sessionsRoot);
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
          `Codex sessions directory not readable at ${sessionsRoot} (${reason})`,
        );
      }
    }

    if (storageReadable) {
      try {
        const recent = await this.collectMainSessions(
          sessionsRoot,
          DEFAULT_LIST_LIMIT + 1,
        );
        sessionCount = Math.min(recent.size, DEFAULT_LIST_LIMIT);
        sessionCountCapped = recent.size > DEFAULT_LIST_LIMIT;
      } catch (err) {
        logger.debug("CodexDriver probe session count failed:", err);
      }
    }

    const installed = this.cliAvailable || storageReadable || storageReadError;
    const crossOs = await this.isCrossOsHomeCanonical();
    if (crossOs && installed) {
      warnings.push(CROSS_OS_REASON);
    } else if (!this.cliAvailable && (storageReadable || storageReadError)) {
      warnings.push(CLI_MISSING_REASON);
    }

    const cliVersion = await cliVersionPromise;
    return {
      id: "codex",
      displayName: "Codex",
      installed,
      cliAvailable: this.cliAvailable,
      ...(cliVersion ? { cliVersion } : {}),
      storagePath: sessionsRoot,
      storageReadable,
      ...(storageMissing ? { storageMissing: true } : {}),
      sessionCount,
      ...(sessionCountCapped ? { sessionCountCapped: true } : {}),
      capabilities:
        this.cliAvailable && !crossOs
          ? {
              ...INTERACTIVE_CODEX_CAPABILITIES,
              queueMessage: this.queueRpcSupported !== false,
              forkSession: true,
              deleteSession: true,
            }
          : { ...READ_ONLY_CODEX_CAPABILITIES },
      warnings,
    };
  }

  async listSessions(limit = DEFAULT_LIST_LIMIT): Promise<UnifiedSession[]> {
    await Promise.all([
      this.ensureCliAvailable(),
      this.refreshSessionIndex(),
      this.isCrossOsHomeCanonical(),
    ]);
    const boundedLimit = Math.max(1, Math.min(limit, 500));
    const discovered = await this.collectMainSessions(
      this.getSessionsRoot(),
      boundedLimit,
    );

    const results: UnifiedSession[] = [];
    for (const [nativeId, session] of discovered) {
      results.push(this.decorateSession(session));
      this.maybePruneCreatedSession(nativeId, session);
    }

    for (const [nativeId, created] of this.createdSessions.entries()) {
      if (discovered.has(nativeId)) {
        continue;
      }
      const active = this.activeTails.get(nativeId);
      results.push(
        this.decorateSession(
          active?.initialized ? active.session : created.session,
        ),
      );
    }

    results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return results.slice(0, boundedLimit);
  }

  async listSubagentSessions(
    parentNativeIds: ReadonlySet<string>,
    limit: number,
  ): Promise<UnifiedSession[]> {
    const boundedLimit = Math.max(0, Math.min(limit, 50));
    if (this.disposed || boundedLimit === 0 || parentNativeIds.size === 0) {
      return [];
    }
    const targetParentIds = new Set<string>();
    for (const nativeId of parentNativeIds) {
      targetParentIds.add(makeSessionId("codex", nativeId));
    }

    const found = new Map<string, UnifiedSession>();
    const addCandidate = (session: UnifiedSession) => {
      if (
        !isConfirmedSubagentSession(session) ||
        !session.lineage?.parentSessionId ||
        !targetParentIds.has(session.lineage.parentSessionId)
      ) {
        return;
      }
      const prev = found.get(session.nativeId);
      if (!prev || session.updatedAt > prev.updatedAt) {
        found.set(session.nativeId, this.decorateSession(session));
      }
    };

    for (const indexed of this.metaCache.values()) {
      const active = this.activeTails.get(indexed.nativeId);
      const session = active?.initialized ? active.session : indexed.session;
      addCandidate(session);
    }

    // Bounded scan of recent rollouts to find subagents whose rollouts were not
    // yet in `metaCache` (e.g. cold boot with `Show subagents` enabled).
    const maxCandidates = Math.max(DIRECT_LOOKUP_LIMIT, boundedLimit * 6);
    let scanned = 0;
    for await (const { filePath, dayRevisions } of this.recentRolloutCandidates(
      this.getSessionsRoot(),
    )) {
      scanned += 1;
      if (scanned > maxCandidates && found.size >= boundedLimit) {
        break;
      }
      if (scanned > maxCandidates * 2) {
        break;
      }
      const indexed = await this.indexFileMetadata(filePath, dayRevisions);
      if (!indexed) {
        continue;
      }
      const active = this.activeTails.get(indexed.nativeId);
      const session = active?.initialized ? active.session : indexed.session;
      addCandidate(session);
    }

    // Overlay any managed live child threads whose rollouts haven't flushed yet.
    for (const [parentId, runtime] of this.runtimes) {
      if (runtime.mode !== "managed" || !parentNativeIds.has(parentId)) {
        continue;
      }
      const activeParent = this.activeTails.get(parentId);
      const parentSession =
        (activeParent?.initialized ? activeParent.session : undefined) ??
        (this.idToPath.get(parentId)
          ? this.metaCache.get(this.idToPath.get(parentId)!)?.session
          : undefined);
      for (const [childId, child] of runtime.childThreads) {
        const existing = found.get(childId);
        const ts =
          child.endedAt ??
          child.startedAt ??
          existing?.updatedAt ??
          new Date(this.now()).toISOString();
        const label =
          child.label ??
          existing?.lineage?.label ??
          this.resolveCachedChildLabel(runtime, childId) ??
          child.agentPath?.replace(/^\/root\//, "") ??
          "Subagent";
        if (existing) {
          found.set(childId, {
            ...existing,
            status: child.active
              ? "running"
              : child.status === "error"
                ? "error"
                : existing.status,
            updatedAt: ts > existing.updatedAt ? ts : existing.updatedAt,
            lineage: {
              ...existing.lineage,
              relation: "subagent",
              parentSessionId: makeSessionId("codex", parentId),
              taskId: sanitizeTaskId("sub", childId),
              ...(label ? { label } : {}),
              ...(child.agentPath ? { agentPath: child.agentPath } : {}),
            },
          });
        } else {
          found.set(childId, {
            id: makeSessionId("codex", childId),
            agentId: "codex",
            nativeId: childId,
            title: label,
            cwd: parentSession?.cwd ?? "",
            source: "subagent",
            controlMode: "discovered",
            status: child.active
              ? "running"
              : child.status === "error"
                ? "error"
                : "idle",
            capabilities: { ...READ_ONLY_SUBAGENT_CAPABILITIES },
            lineage: {
              parentSessionId: makeSessionId("codex", parentId),
              relation: "subagent",
              taskId: sanitizeTaskId("sub", childId),
              label,
              ...(child.agentPath ? { agentPath: child.agentPath } : {}),
            },
            createdAt: child.startedAt ?? ts,
            updatedAt: ts,
          });
        }
      }
    }

    return Array.from(found.values())
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, boundedLimit);
  }

  private async resolveOwnedChildThreadId(
    parentNativeId: string,
    taskId: string,
  ): Promise<string | undefined> {
    if (!isSafeNativeId(parentNativeId)) {
      return undefined;
    }
    const parentRuntime = this.runtimes.get(parentNativeId);
    if (parentRuntime?.mode === "managed") {
      for (const childId of parentRuntime.childThreads.keys()) {
        if (sanitizeTaskId("sub", childId) === taskId) {
          return childId;
        }
      }
    }
    const parentTail = await this.ensureActiveTail(parentNativeId);
    if (parentTail) {
      await this.pollActiveTail(
        parentTail,
        this.viewedNativeIds.has(parentNativeId),
      );
      for (const disk of parentTail.normalizer.getProjectedDiskTasks()) {
        if (
          disk.kind === "subagent" &&
          disk.id === taskId &&
          isSafeNativeId(disk.nativeTaskId)
        ) {
          return disk.nativeTaskId;
        }
      }
    }
    // Fallback for subagent threads linked via `session_meta.parent_thread_id`
    // (e.g. opened from Sidebar `Show subagents` before parent tail saw a spawn record).
    const expectedParentSessionId = makeSessionId("codex", parentNativeId);
    for (const indexed of this.metaCache.values()) {
      if (
        indexed.session.lineage?.parentSessionId === expectedParentSessionId &&
        sanitizeTaskId("sub", indexed.nativeId) === taskId
      ) {
        return indexed.nativeId;
      }
    }
    if (taskId.startsWith("sub-")) {
      const candidate = taskId.slice("sub-".length);
      if (isSafeNativeId(candidate)) {
        const childSession = await this.getSession(candidate);
        if (
          childSession?.lineage?.parentSessionId === expectedParentSessionId
        ) {
          return candidate;
        }
      }
    }
    return undefined;
  }

  async getTaskEvents(
    nativeId: string,
    taskId: string,
    afterSeq = 0,
  ): Promise<UnifiedEvent[] | undefined> {
    const childThreadId = await this.resolveOwnedChildThreadId(
      nativeId,
      taskId,
    );
    if (!childThreadId) {
      return undefined;
    }
    const active = await this.ensureActiveTail(childThreadId);
    if (!active) {
      // Newly spawned live child thread may not have flushed rollout bytes yet.
      const parentRuntime = this.runtimes.get(nativeId);
      if (parentRuntime?.childThreads.has(childThreadId)) {
        return [];
      }
      return undefined;
    }
    await this.pollActiveTail(active, this.viewedNativeIds.has(childThreadId));
    if (afterSeq <= 0) {
      return active.events.slice();
    }
    return active.events.filter((event) => event.seq > afterSeq);
  }

  requiresTaskReplayOnResume(nativeId: string, taskId: string): boolean {
    const cachedChildId = this.findCachedOwnedChildThreadId(nativeId, taskId);
    return cachedChildId ? this.revisedThreads.has(cachedChildId) : false;
  }

  getCachedTaskChildSnapshot(
    nativeId: string,
    taskId: string,
  ): SessionTaskSnapshot | undefined {
    const childThreadId = this.findCachedOwnedChildThreadId(nativeId, taskId);
    if (!childThreadId) {
      return undefined;
    }
    return this.getCachedTaskSnapshot(childThreadId);
  }

  async refreshTaskChildSnapshot(
    nativeId: string,
    taskId: string,
  ): Promise<SessionTaskSnapshot | undefined> {
    const childThreadId = await this.resolveOwnedChildThreadId(
      nativeId,
      taskId,
    );
    if (!childThreadId) {
      return undefined;
    }
    return this.refreshTaskSnapshot(childThreadId);
  }

  async subscribeTaskEvents(
    nativeId: string,
    taskId: string,
    listener: (event: SessionStreamEvent) => void,
  ): Promise<(() => void) | undefined> {
    if (this.disposed) {
      return undefined;
    }
    const childThreadId = await this.resolveOwnedChildThreadId(
      nativeId,
      taskId,
    );
    if (!childThreadId || this.disposed) {
      return undefined;
    }
    let set = this.childTaskSubscribers.get(childThreadId);
    if (!set) {
      set = new Set();
      this.childTaskSubscribers.set(childThreadId, set);
    }
    set.add(listener);
    this.acquireWatch(childThreadId);
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const current = this.childTaskSubscribers.get(childThreadId);
      if (current) {
        current.delete(listener);
        if (current.size === 0) {
          this.childTaskSubscribers.delete(childThreadId);
        }
      }
      this.releaseWatch(childThreadId);
    };
  }

  private findCachedOwnedChildThreadId(
    parentNativeId: string,
    taskId: string,
  ): string | undefined {
    const parentRuntime = this.runtimes.get(parentNativeId);
    if (parentRuntime?.mode === "managed") {
      for (const childId of parentRuntime.childThreads.keys()) {
        if (sanitizeTaskId("sub", childId) === taskId) {
          return childId;
        }
      }
    }
    const parentTail = this.activeTails.get(parentNativeId);
    if (parentTail) {
      for (const disk of parentTail.normalizer.getProjectedDiskTasks()) {
        if (
          disk.kind === "subagent" &&
          disk.id === taskId &&
          isSafeNativeId(disk.nativeTaskId)
        ) {
          return disk.nativeTaskId;
        }
      }
    }
    const expectedParentSessionId = makeSessionId("codex", parentNativeId);
    for (const indexed of this.metaCache.values()) {
      if (
        indexed.session.lineage?.parentSessionId === expectedParentSessionId &&
        sanitizeTaskId("sub", indexed.nativeId) === taskId
      ) {
        return indexed.nativeId;
      }
    }
    for (const [childId, tail] of this.activeTails.entries()) {
      if (
        tail.session.lineage?.parentSessionId === expectedParentSessionId &&
        sanitizeTaskId("sub", childId) === taskId
      ) {
        return childId;
      }
    }
    return undefined;
  }

  private acquireWatch(nativeId: string): void {
    const next = (this.watchRefCounts.get(nativeId) ?? 0) + 1;
    this.watchRefCounts.set(nativeId, next);
    this.viewedNativeIds.add(nativeId);
    if (next === 1) {
      void this.ensureActiveTail(nativeId, { emitInitial: true });
    }
  }

  private releaseWatch(nativeId: string): void {
    const next = (this.watchRefCounts.get(nativeId) ?? 1) - 1;
    if (next <= 0) {
      this.watchRefCounts.delete(nativeId);
      this.viewedNativeIds.delete(nativeId);
    } else {
      this.watchRefCounts.set(nativeId, next);
    }
  }

  async getSession(nativeId: string): Promise<UnifiedSession | undefined> {
    await Promise.all([
      this.ensureCliAvailable(),
      this.refreshSessionIndex(),
      this.isCrossOsHomeCanonical(),
    ]);
    const active = this.activeTails.get(nativeId);
    if (active) {
      const selected = this.idToPath.get(nativeId) ?? active.filePath;
      if (await this.isNonEmptyRegularFile(selected)) {
        await this.pollActiveTail(active, this.viewedNativeIds.has(nativeId));
        if (this.activeTails.get(nativeId) === active && active.lastSize > 0) {
          return this.decorateSession(active.session);
        }
      } else {
        if (active.events.length > 0 || active.lastSize > 0) {
          this.emitStreamEvent(nativeId, { kind: "reset" });
        }
        this.activeTails.delete(nativeId);
        this.metaCache.delete(active.filePath);
        if (this.idToPath.get(nativeId) === active.filePath) {
          this.idToPath.delete(nativeId);
        }
      }
    }

    const filePath = await this.resolveFilePath(nativeId);
    if (filePath) {
      const indexed = await this.indexFileMetadata(filePath);
      if (indexed) {
        return this.decorateSession(indexed.session);
      }
    }
    const created = this.createdSessions.get(nativeId);
    return created ? this.decorateSession(created.session) : undefined;
  }

  getTurnJournal(nativeId: string): TurnJournal | undefined {
    return this.activeTails.get(nativeId)?.journal;
  }

  getTaskTurnJournal(
    nativeId: string,
    taskId: string,
  ): TurnJournal | undefined {
    const childThreadId = this.findCachedOwnedChildThreadId(nativeId, taskId);
    if (!childThreadId) {
      return undefined;
    }
    return this.activeTails.get(childThreadId)?.journal;
  }

  private readonly newJournal = createJournalFactory(
    () => (nativeId, event) => this.emitStreamEvent(nativeId, event),
  );

  async getEvents(nativeId: string, afterSeq = 0): Promise<UnifiedEvent[]> {
    const active = await this.ensureActiveTail(nativeId);
    if (!active) {
      return [];
    }
    await this.pollActiveTail(active, this.viewedNativeIds.has(nativeId));
    if (afterSeq <= 0) {
      return active.events.slice();
    }
    return active.events.filter((event) => event.seq > afterSeq);
  }

  requiresReplayOnResume(nativeId: string): boolean {
    return this.revisedThreads.has(nativeId);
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

  private getChildPendingInteractions(nativeId: string): PendingInteraction[] {
    const out: PendingInteraction[] = [];
    for (const entry of this.pendingInteractions.values()) {
      if (entry.nativeId === nativeId && Boolean(entry.pending.origin)) {
        out.push(entry.pending);
      }
    }
    return out;
  }

  private createManagedBackgroundTracker(): ManagedBackgroundTaskTracker {
    return new ManagedBackgroundTaskTracker({ now: this.now });
  }

  private findManagedRuntimeByClient(
    client: CodexAppServerClient,
  ): ThreadRuntimeState | undefined {
    if (client.mode !== "managed") {
      return undefined;
    }
    for (const runtime of this.runtimes.values()) {
      if (runtime.mode === "managed" && runtime.client === client) {
        return runtime;
      }
    }
    return undefined;
  }

  private clearActivityEmitTimer(runtime: ThreadRuntimeState): void {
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
      if (liveRuntime && liveRuntime.mode === "managed") {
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
    const timer = setTimeout(emitNow, CODEX_ACTIVITY_COALESCE_MS);
    timer.unref();
    this.activityEmitTimers.set(nativeId, timer);
  }

  private scheduleActivitySessionEmit(
    runtime: ThreadRuntimeState,
    options?: { immediate?: boolean },
  ): void {
    if (this.disposed || this.runtimes.get(runtime.nativeId) !== runtime) {
      return;
    }
    this.scheduleActivitySessionEmitForThread(runtime.nativeId, options);
  }

  private resolveCachedChildLabel(
    parentRuntime: ThreadRuntimeState,
    childThreadId: string,
  ): string | undefined {
    const tracked = parentRuntime.childThreads.get(childThreadId);
    if (tracked?.label) {
      return tracked.label;
    }
    const cachedPath = this.idToPath.get(childThreadId);
    if (cachedPath) {
      const indexed = this.metaCache.get(cachedPath);
      if (indexed?.agentLabel) {
        return indexed.agentLabel;
      }
    }
    for (const indexed of this.metaCache.values()) {
      if (indexed.nativeId === childThreadId && indexed.agentLabel) {
        return indexed.agentLabel;
      }
    }
    return tracked?.agentPath;
  }

  private async pollCodexBackgroundTerminals(
    runtime: ThreadRuntimeState,
  ): Promise<{
    status: "ok" | "unsupported" | "error";
    changed: boolean;
    becameEmpty: boolean;
  }> {
    if (runtime.mode !== "managed") {
      return { status: "ok", changed: false, becameEmpty: false };
    }
    if (runtime.bgTerminalsListUnsupported) {
      return { status: "unsupported", changed: false, becameEmpty: false };
    }
    if (!runtime.client.isOpen) {
      return { status: "error", changed: false, becameEmpty: false };
    }

    // Serialize terminal polls per runtime so an older poll cannot overwrite
    // newer shell evidence with a stale snapshot.
    const prev = runtime.bgPollChain ?? Promise.resolve();
    const run = prev
      .catch(() => undefined)
      .then(() => this.runCodexBackgroundTerminalsPoll(runtime));
    runtime.bgPollChain = run;
    try {
      return await run;
    } finally {
      if (runtime.bgPollChain === run) {
        runtime.bgPollChain = undefined;
      }
    }
  }

  private retireStaleCodexLiveShells(
    runtime: ThreadRuntimeState,
    liveKeys: readonly string[],
  ): boolean {
    let anyRemoved = false;
    let anyBecameEmpty = false;
    for (const liveKey of liveKeys) {
      if (runtime.liveBgTerminals.delete(liveKey)) {
        anyRemoved = true;
      }
      runtime.bgShellCompletedSeq += 1;
      runtime.completedBgShellSeqByKey.set(
        liveKey,
        runtime.bgShellCompletedSeq,
      );
      const { removed, becameEmpty } = runtime.backgroundTasks.completeTask(
        liveKey,
        { kind: "shell" },
      );
      if (removed) {
        anyRemoved = true;
      }
      if (becameEmpty) {
        anyBecameEmpty = true;
      }
    }
    if (
      anyBecameEmpty &&
      runtime.status !== "running" &&
      !runtime.activeTurnId &&
      this.getPendingInteractions(runtime.nativeId).length === 0
    ) {
      this.scheduleIdleRelease(runtime);
    }
    if (anyRemoved) {
      this.scheduleActivitySessionEmit(runtime);
    }
    return anyRemoved;
  }

  private async runCodexBackgroundTerminalsPoll(
    runtime: ThreadRuntimeState,
  ): Promise<{
    status: "ok" | "unsupported" | "error";
    changed: boolean;
    becameEmpty: boolean;
  }> {
    if (runtime.mode !== "managed") {
      return { status: "ok", changed: false, becameEmpty: false };
    }
    if (runtime.bgTerminalsListUnsupported) {
      return { status: "unsupported", changed: false, becameEmpty: false };
    }
    if (
      this.disposed ||
      this.runtimes.get(runtime.nativeId) !== runtime ||
      !runtime.client.isOpen
    ) {
      return { status: "error", changed: false, becameEmpty: false };
    }

    const pollStartedCompletedSeq = runtime.bgShellCompletedSeq;
    const entries: Array<{ id: string; kind: "shell"; label?: string }> = [];
    const nextLiveTerminals = new Map<string, CodexLiveBackgroundTerminal>();
    const seenIds = new Set<string>();
    const polledThreads = new Set<string>();
    const queue: string[] = [
      runtime.nativeId,
      ...Array.from(runtime.childThreads.keys()),
    ];
    let head = 0;

    // Drain both the initial thread set and any child threads discovered while
    // polling was in flight so a newly spawned child's shells are never omitted
    // from reconciliation.
    while (head < queue.length) {
      const targetThreadId = queue[head++];
      if (polledThreads.has(targetThreadId)) {
        continue;
      }
      polledThreads.add(targetThreadId);
      let cursor: string | undefined;

      for (let page = 0; page < CODEX_BG_TERMINALS_MAX_PAGES; page++) {
        let res: unknown;
        try {
          res = await runtime.client.request(
            "thread/backgroundTerminals/list",
            {
              threadId: targetThreadId,
              limit: CODEX_BG_TERMINALS_PAGE_LIMIT,
              ...(cursor ? { cursor } : {}),
            },
          );
        } catch (error) {
          if (isBgTerminalsUnsupportedError(error)) {
            runtime.bgTerminalsListUnsupported = true;
            runtime.bgPollErrorCount = 0;
            runtime.liveBgTerminals.clear();
            runtime.completedBgShellSeqByKey.clear();
            const reconciled = runtime.backgroundTasks.reconcileTasks(
              [],
              CODEX_SHELL_SCOPE,
            );
            if (reconciled.changed) {
              this.scheduleActivitySessionEmit(runtime);
            }
            this.publishTaskSnapshot(runtime.nativeId);
            return {
              status: "unsupported",
              changed: reconciled.changed,
              becameEmpty: reconciled.becameEmpty,
            };
          }
          // A finished child thread that is already unloaded/not found has no
          // live background terminals; skip it rather than failing the poll.
          if (
            targetThreadId !== runtime.nativeId &&
            isCodexThreadNotFoundError(error, targetThreadId)
          ) {
            break;
          }
          logger.debug(
            `Codex thread/backgroundTerminals/list failed for ${targetThreadId} (parent ${runtime.nativeId}):`,
            error,
          );
          return { status: "error", changed: false, becameEmpty: false };
        }

        if (this.disposed || this.runtimes.get(runtime.nativeId) !== runtime) {
          return { status: "error", changed: false, becameEmpty: false };
        }

        const rec = asRecord(res);
        if (!rec || !Array.isArray(rec.data)) {
          logger.debug(
            `Codex thread/backgroundTerminals/list returned malformed response for ${targetThreadId} (parent ${runtime.nativeId})`,
          );
          return { status: "error", changed: false, becameEmpty: false };
        }
        for (const raw of rec.data) {
          const item = asRecord(raw);
          const rawId = asString(item?.itemId) ?? asString(item?.processId);
          if (!item || !rawId) {
            logger.debug(
              `Codex thread/backgroundTerminals/list returned malformed terminal entry for ${targetThreadId} (parent ${runtime.nativeId})`,
            );
            return { status: "error", changed: false, becameEmpty: false };
          }
          const qualifiedId =
            targetThreadId === runtime.nativeId
              ? rawId
              : `${targetThreadId}:${rawId}`;
          if (seenIds.has(qualifiedId)) {
            continue;
          }
          seenIds.add(qualifiedId);
          const cmd = formatShellCommand(item.command);
          const prevTerm = runtime.liveBgTerminals.get(qualifiedId);
          const rawItemCwd = asString(item.cwd);
          const itemCwd = rawItemCwd?.startsWith("file://")
            ? rawItemCwd.slice("file://".length)
            : rawItemCwd;
          const itemId = asString(item.itemId);
          const processId = asString(item.processId);
          nextLiveTerminals.set(qualifiedId, {
            key: qualifiedId,
            nativeTaskId: rawId,
            ...(itemId ? { itemId } : {}),
            ...(processId ? { processId } : {}),
            threadId: targetThreadId,
            command: cmd,
            ...(itemCwd ? { cwd: itemCwd } : {}),
            startedAt:
              prevTerm?.startedAt ?? new Date(this.now()).toISOString(),
          });
          entries.push({
            id: qualifiedId,
            kind: "shell",
            ...(cmd ? { label: truncateSummary(cmd, 80) } : {}),
          });
        }

        const nextCursor = asString(rec.nextCursor);
        if (!nextCursor || nextCursor === cursor) {
          break;
        }
        cursor = nextCursor;
      }

      // Enqueue any child threads discovered during this thread's awaited RPCs.
      for (const childId of runtime.childThreads.keys()) {
        if (!polledThreads.has(childId)) {
          queue.push(childId);
        }
      }
    }

    // Final safety check: if yet another child thread appeared just before
    // reconciliation, treat this snapshot as unverified so callers retry.
    for (const childId of runtime.childThreads.keys()) {
      if (!polledThreads.has(childId)) {
        return { status: "error", changed: false, becameEmpty: false };
      }
    }

    runtime.bgPollErrorCount = 0;
    runtime.lastBgPollSuccessAtMs = this.now();
    // Filter out any shell that completed via live `item/completed` (or terminal
    // disk reconciliation) after this poll started, so an older RPC response
    // cannot resurrect a finished shell.
    const filteredEntries: Array<{
      id: string;
      kind: "shell";
      label?: string;
    }> = [];
    for (const entry of entries) {
      const completedSeq = runtime.completedBgShellSeqByKey.get(entry.id);
      if (
        completedSeq !== undefined &&
        completedSeq > pollStartedCompletedSeq
      ) {
        nextLiveTerminals.delete(entry.id);
        continue;
      }
      filteredEntries.push(entry);
    }
    // Prune older completion watermarks once superseded by a fresher poll.
    for (const [k, seq] of runtime.completedBgShellSeqByKey) {
      if (seq <= pollStartedCompletedSeq) {
        runtime.completedBgShellSeqByKey.delete(k);
      }
    }
    runtime.liveBgTerminals = nextLiveTerminals;
    for (const liveShell of nextLiveTerminals.values()) {
      runtime.confirmedBgShellTaskIds.add(
        sanitizeTaskId("shell", liveShell.key),
      );
    }
    const reconciled = runtime.backgroundTasks.reconcileTasks(
      filteredEntries,
      CODEX_SHELL_SCOPE,
    );
    if (reconciled.changed) {
      this.scheduleActivitySessionEmit(runtime);
    }
    this.publishTaskSnapshot(runtime.nativeId);
    return {
      status: "ok",
      changed: reconciled.changed,
      becameEmpty: reconciled.becameEmpty,
    };
  }

  private hasActiveManagedBackgroundWork(nativeId: string): boolean {
    const runtime = this.runtimes.get(nativeId);
    if (!runtime || runtime.mode !== "managed") {
      return false;
    }
    return (
      runtime.backgroundTasks.hasActiveWork() ||
      this.getChildPendingInteractions(nativeId).length > 0
    );
  }

  private expireChildPendingInteractionsForClient(
    nativeId: string,
    client: CodexAppServerClient,
  ): void {
    for (const [reqId, entry] of Array.from(
      this.pendingInteractions.entries(),
    )) {
      if (
        entry.nativeId === nativeId &&
        entry.client === client &&
        Boolean(entry.pending.origin)
      ) {
        this.pendingInteractions.delete(reqId);
        this.emitInteractionResolved(nativeId, reqId, "expired");
      }
    }
  }

  async createSession(
    input: Omit<CreateSessionInput, "agentId" | "clientRequestId">,
  ): Promise<CreateSessionResult> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Codex driver has been disposed",
      );
    }
    if (await this.isCrossOsHomeCanonical()) {
      throw new AgentControlError("unsupported", CROSS_OS_REASON);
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
    const requestedModel = input.config?.model?.trim() || undefined;
    const requestedEffort =
      input.config?.effort?.trim().toLowerCase() || undefined;
    if (requestedEffort && !CODEX_VALID_EFFORTS.has(requestedEffort)) {
      throw new AgentControlError(
        "unsupported",
        `Unsupported Codex reasoning effort "${input.config?.effort}"`,
      );
    }

    const explicitPermissionMode =
      input.config?.permissionMode?.trim() || undefined;
    if (
      explicitPermissionMode &&
      !codexPermissionModeToThreadStartArgs(explicitPermissionMode)
    ) {
      throw new AgentControlError(
        "unsupported",
        `Unsupported Codex permission mode "${explicitPermissionMode}"`,
      );
    }

    const connSeq = this.nextConnSeq++;
    const codexHome = this.getCodexHome();
    let resolvedNativeId: string | undefined;

    // Re-verify canonical directory identity against route-authorized `(dev, ino)` right before child spawn.
    let spawnCwd: string;
    try {
      const verified = await verifyAuthorizedDirectoryIdentity(
        rawCwd,
        input.cwdIdentity,
        { platform: this.platform },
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
    const cwd = spawnCwd;

    const client = this.createClientFn({
      mode: "managed",
      codexHome,
      cwd: spawnCwd,
      codexCommand: this.codexCommand,
      experimentalApi: true,
      onNotification: (method, params) =>
        this.handleRuntimeNotification(client, method, params),
      onServerRequest: (req) => {
        if (resolvedNativeId) {
          this.handleRuntimeServerRequest(
            client,
            connSeq,
            resolvedNativeId,
            req,
          );
        } else {
          client.respondError(
            req.id,
            JSON_RPC_ERROR_METHOD_NOT_FOUND,
            "Thread not yet initialized",
          );
        }
      },
      onClose: (reason) => this.handleClientClosed(client, reason),
    });

    this.ephemeralClients.add(client);

    try {
      await client.connect();
      if (this.disposed) {
        throw new AgentControlError(
          "runtime_unavailable",
          "Codex driver has been disposed",
        );
      }

      let resolvedPermissionMode = explicitPermissionMode;
      if (!resolvedPermissionMode) {
        // Safe server default: query `config/read` on the live managed client
        // whenever the catalog cache is absent or older than its TTL, so edits
        // to `config.toml` (e.g. switching to `"read-only"`) take effect promptly
        // while never silently inheriting `"full-access"` on omission.
        const freshCache =
          this.configCatalogCache &&
          this.now() - this.configCatalogCache.fetchedAt <
            CODEX_CONFIG_CATALOG_TTL_MS
            ? this.configCatalogCache
            : undefined;
        let effectiveDefault = freshCache?.defaultConfig?.permissionMode;
        if (!effectiveDefault) {
          const configRes = await client
            .request("config/read", {})
            .catch(() => undefined);
          if (this.disposed) {
            throw new AgentControlError(
              "runtime_unavailable",
              "Codex driver has been disposed",
            );
          }
          const cfg = asRecord(asRecord(configRes)?.config);
          effectiveDefault = normalizeCodexPermissionMode(
            cfg?.approval_policy,
            cfg?.sandbox_mode,
          );
        }
        resolvedPermissionMode =
          effectiveDefault === "read-only" ||
          effectiveDefault === "workspace-write"
            ? effectiveDefault
            : "workspace-write";
      }

      const threadPerm = codexPermissionModeToThreadStartArgs(
        resolvedPermissionMode,
      )!;
      const turnPerm = codexPermissionModeToTurnOverrides(
        resolvedPermissionMode,
      )!;

      const threadStartParams: Record<string, unknown> = {
        cwd: spawnCwd,
        approvalPolicy: threadPerm.approvalPolicy,
        sandbox: threadPerm.sandbox,
      };
      if (requestedModel) {
        threadStartParams.model = requestedModel;
      }
      if (requestedEffort) {
        threadStartParams.config = { model_reasoning_effort: requestedEffort };
      }

      const startRes = asRecord(
        await client.request("thread/start", threadStartParams),
      );
      if (this.disposed) {
        throw new AgentControlError(
          "runtime_unavailable",
          "Codex driver has been disposed",
        );
      }

      const threadRec = asRecord(startRes?.thread);
      const nativeId = asString(threadRec?.id) ?? asString(startRes?.threadId);
      if (!nativeId || !isSafeNativeId(nativeId)) {
        throw new AgentControlError(
          "runtime_unavailable",
          "Codex app-server returned an invalid thread identifier",
        );
      }
      if (this.runtimes.has(nativeId) || this.createdSessions.has(nativeId)) {
        throw new AgentControlError(
          "runtime_unavailable",
          `Codex app-server returned a colliding thread identifier: ${nativeId}`,
        );
      }
      const expectedRolloutPath = asString(threadRec?.path);
      resolvedNativeId = nativeId;

      const resolvedModel = asString(startRes?.model) ?? requestedModel;
      const resolvedEffort =
        asString(startRes?.reasoningEffort)?.toLowerCase() ?? requestedEffort;
      const resolvedPerm =
        normalizeCodexPermissionMode(
          startRes?.approvalPolicy,
          startRes?.sandbox,
        ) ?? resolvedPermissionMode;
      const initialConfig = mergeConfigValues({
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(resolvedEffort ? { effort: resolvedEffort } : {}),
        ...(resolvedPerm ? { permissionMode: resolvedPerm } : {}),
      });
      if (initialConfig) {
        this.runtimeConfigSnapshots.set(nativeId, initialConfig);
      }

      const nowIso = new Date(this.now()).toISOString();
      const initialSession: UnifiedSession = {
        id: makeSessionId("codex", nativeId),
        agentId: "codex",
        nativeId,
        title: truncateTitle(text) || "Untitled Codex Session",
        cwd,
        source: "cli",
        controlMode: "managed",
        status: "running",
        capabilities: {
          ...INTERACTIVE_CODEX_CAPABILITIES,
        },
        ...(initialConfig ? { config: initialConfig } : {}),
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      this.createdSessions.set(nativeId, {
        session: initialSession,
        ...(expectedRolloutPath ? { expectedRolloutPath } : {}),
      });
      this.lastErrorBySession.delete(nativeId);

      // Register provisional runtime BEFORE awaiting `turn/start` so fast
      // `turn/started` + `turn/completed` notifications in the same chunk are
      // handled rather than dropped.
      const runtime: ThreadRuntimeState = {
        nativeId,
        mode: "managed",
        client,
        connSeq,
        status: "running",
        idleScheduleSeq: 0,
        backgroundTasks: this.createManagedBackgroundTracker(),
        childThreads: new Map(),
        bgShellCompletedSeq: 0,
        completedBgShellSeqByKey: new Map(),
        liveBgTerminals: new Map(),
        taskOutputBuffers: new Map(),
        confirmedBgShellTaskIds: new Set(),
        evictedTaskOutputBufferIds: new Set(),
        fileChangePathsByItemId: new Map(),
      };
      this.ephemeralClients.delete(client);
      this.runtimes.set(nativeId, runtime);

      const turnStartParams: Record<string, unknown> = {
        threadId: nativeId,
        input: [{ type: "text", text }],
        approvalPolicy: turnPerm.approvalPolicy,
        sandboxPolicy: turnPerm.sandboxPolicy,
      };
      if (requestedModel) {
        turnStartParams.model = requestedModel;
      }
      if (requestedEffort) {
        turnStartParams.effort = requestedEffort;
      }

      let turnRes: Record<string, unknown> | undefined;
      const releaseCreateAdmission = this.reserveSendAdmission(nativeId);
      try {
        try {
          turnRes = asRecord(
            await client.request("turn/start", turnStartParams),
          );
        } catch (error) {
          const isUncertain =
            !this.disposed &&
            error instanceof CodexRpcError &&
            (error.code === JSON_RPC_ERROR_TIMEOUT ||
              error.code === JSON_RPC_ERROR_TRANSPORT_CLOSED);

          if (isUncertain) {
            const translated = this.translateRpcError(error);
            if (client.isOpen && !runtime.activeTurnId) {
              this.scheduleUncertainTurnReconcile(nativeId, runtime);
            }
            throw new AgentControlError(translated.code, translated.message, {
              uncertainDispatch: true,
              sessionId: makeSessionId("codex", nativeId),
            });
          }

          // Definite pre-dispatch rejection or driver disposal: tear down cleanly.
          if (this.runtimes.get(nativeId) === runtime) {
            this.clearIdleTimer(runtime);
            this.clearActivityEmitTimer(runtime);
            runtime.backgroundTasks.clear();
            runtime.childThreads.clear();
            runtime.liveBgTerminals.clear();
            runtime.lastEmittedActivity = undefined;
            this.runtimes.delete(nativeId);
            this.publishTaskSnapshot(nativeId);
          }
          this.createdSessions.delete(nativeId);
          this.runtimeConfigSnapshots.delete(nativeId);
          this.retainClosingGuard(nativeId, client);
          client.close();
          throw this.translateRpcError(error);
        }

        if (this.disposed) {
          if (this.runtimes.get(nativeId) === runtime) {
            this.clearIdleTimer(runtime);
            this.runtimes.delete(nativeId);
          }
          this.createdSessions.delete(nativeId);
          this.runtimeConfigSnapshots.delete(nativeId);
          this.retainClosingGuard(nativeId, client);
          client.close();
          throw new AgentControlError(
            "runtime_unavailable",
            "Codex driver has been disposed",
          );
        }

        const turnRec = asRecord(turnRes?.turn);
        const turnId = asString(turnRec?.id) ?? asString(turnRes?.turnId);
        // Only set `running` / `activeTurnId` if `turn/completed` has not already settled synchronously.
        if (
          this.runtimes.get(nativeId) === runtime &&
          runtime.status === "running" &&
          turnId &&
          !runtime.activeTurnId
        ) {
          runtime.activeTurnId = turnId;
        }
      } finally {
        releaseCreateAdmission();
      }
      const turnRec = asRecord(turnRes?.turn);
      const turnId = asString(turnRec?.id) ?? asString(turnRes?.turnId);

      // If a synchronous `turn/completed(failed)` or transport close already
      // tore down this fileless session before `turn/start` resumed, do NOT
      // resurrect it with `session_upsert` + `201`.
      if (
        this.runtimes.get(nativeId) !== runtime &&
        !this.createdSessions.has(nativeId) &&
        !(await this.resolveFilePath(nativeId))
      ) {
        throw new AgentControlError(
          "runtime_unavailable",
          "Codex session closed before turn 1 could complete",
          {
            uncertainDispatch: true,
            sessionId: makeSessionId("codex", nativeId),
          },
        );
      }

      if (this.watching) {
        this.refreshBoundedDirWatchers();
        void this.ensureActiveTail(nativeId, {
          emitInitial: this.viewedNativeIds.has(nativeId),
        });
      }

      const session = this.decorateSession(initialSession);
      this.publishSessionUpsert(session);
      this.scheduleQueueStateRefresh(nativeId, { onlyIfViewed: true });
      return { session, ...(turnId ? { turnId } : {}) };
    } catch (error) {
      if (this.ephemeralClients.has(client)) {
        this.ephemeralClients.delete(client);
        if (resolvedNativeId) {
          this.retainClosingGuard(resolvedNativeId, client);
        }
        client.close();
      }
      throw this.translateRpcError(error);
    }
  }

  private scheduleUncertainTurnReconcile(
    nativeId: string,
    runtime: ThreadRuntimeState,
  ): void {
    const existingTimer = this.reconcileTimers.get(nativeId);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }
    const runReconcile = async () => {
      this.reconcileTimers.delete(nativeId);
      if (this.disposed || this.runtimes.get(nativeId) !== runtime) {
        return;
      }
      if (!runtime.client.isOpen) {
        return;
      }
      // Already observed live turn progress or completion.
      if (runtime.activeTurnId || runtime.status !== "running") {
        return;
      }

      const inspection = await this.inspectLatestTurn(runtime.client, nativeId);
      if (this.disposed || this.runtimes.get(nativeId) !== runtime) {
        return;
      }
      if (runtime.activeTurnId || runtime.status !== "running") {
        return;
      }

      if (inspection.kind === "in_progress") {
        runtime.activeTurnId = inspection.turnId;
        return;
      }

      const hasDisk = await this.hasNonEmptyDiskRollout(nativeId);
      if (this.disposed || this.runtimes.get(nativeId) !== runtime) {
        return;
      }
      if (runtime.activeTurnId || runtime.status !== "running") {
        return;
      }

      if (inspection.kind === "terminal") {
        runtime.activeTurnId = undefined;
        runtime.status = inspection.status === "failed" ? "error" : "idle";
        if (hasDisk) {
          this.triggerImmediateTailPoll(nativeId);
          this.scheduleIdleRelease(runtime);
          void this.emitSessionUpdateForThread(nativeId);
        } else {
          this.runtimes.delete(nativeId);
          this.runtimeConfigSnapshots.delete(nativeId);
          this.createdSessions.delete(nativeId);
          this.activeTails.delete(nativeId);
          this.idToPath.delete(nativeId);
          this.retainClosingGuard(nativeId, runtime.client);
          runtime.client.close();
          this.onSessionCb?.({
            type: "session_removed",
            sessionId: makeSessionId("codex", nativeId),
            reason: "Turn ended before writing session history",
          });
        }
        return;
      }

      // `empty` or `lookup_failed`: release stuck child cleanly.
      runtime.activeTurnId = undefined;
      runtime.status = "idle";
      this.clearIdleTimer(runtime);
      this.runtimes.delete(nativeId);
      this.runtimeConfigSnapshots.delete(nativeId);
      this.retainClosingGuard(nativeId, runtime.client);
      runtime.client.close();
      if (hasDisk) {
        void this.emitSessionUpdateForThread(nativeId);
      } else {
        this.createdSessions.delete(nativeId);
        this.activeTails.delete(nativeId);
        this.idToPath.delete(nativeId);
        this.onSessionCb?.({
          type: "session_removed",
          sessionId: makeSessionId("codex", nativeId),
          reason: "Session timed out before starting turn 1",
        });
      }
    };

    const delay = Math.max(0, this.timeoutReconcileGraceMs);
    const timer = setTimeout(() => {
      void runReconcile();
    }, delay);
    timer.unref();
    this.reconcileTimers.set(nativeId, timer);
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
      diskSession.title !== "Untitled Codex Session";
    const hasCwd = Boolean(diskSession.cwd);
    if (hasTitle && hasCwd && this.idToPath.has(nativeId)) {
      this.createdSessions.delete(nativeId);
    }
  }

  async forkSession(
    nativeId: string,
    input: DriverForkSessionInput,
  ): Promise<UnifiedSession> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Codex driver has been disposed",
      );
    }
    if (!isSafeNativeId(nativeId)) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    if (await this.isCrossOsHomeCanonical()) {
      throw new AgentControlError("unsupported", CROSS_OS_REASON);
    }
    const available = await this.ensureCliAvailable();
    if (!available) {
      throw new AgentControlError("runtime_unavailable", CLI_MISSING_REASON);
    }

    const verifiedCwd = await verifyAuthorizedDirectoryIdentity(
      input.canonicalCwd,
      input.cwdIdentity,
      { platform: this.platform },
    );

    await this.refreshSessionIndex();
    const sourcePath = await this.resolveFilePath(nativeId);
    if (!sourcePath) {
      throw new AgentControlError(
        "unsupported",
        "Session has no persisted rollout on disk yet",
      );
    }
    const configuredSessionsRoot = this.getSessionsRoot();
    const canonicalSessionsRoot = await fsPromises
      .realpath(configuredSessionsRoot)
      .catch(() => undefined);
    if (!canonicalSessionsRoot) {
      throw new AgentControlError(
        "unsupported",
        "Codex sessions directory is not accessible",
      );
    }
    const mappedSourcePath = mapDescendantToCanonicalRoot(
      configuredSessionsRoot,
      canonicalSessionsRoot,
      sourcePath,
      this.platform,
    );
    await assertSafeDescendantDir(
      canonicalSessionsRoot,
      path.dirname(mappedSourcePath),
      this.platform,
    );
    const sourceOpened = await openSafeRegularFile(
      mappedSourcePath,
      FORK_SOURCE_MAX_BYTES,
    );
    await sourceOpened.fh.close().catch(() => undefined);
    if (sourceOpened.size <= 0) {
      throw new AgentControlError(
        "unsupported",
        "Session has no persisted rollout on disk yet",
      );
    }

    const indexedSource = await this.indexFileMetadata(sourcePath);
    const activeSource = this.activeTails.get(nativeId);
    const sourceSession = activeSource?.initialized
      ? this.decorateSession(activeSource.session)
      : indexedSource
        ? this.decorateSession(indexedSource.session)
        : undefined;

    const sourceModel = sourceSession?.config?.model;
    const sourceEffort = sourceSession?.config?.effort;

    const codexHome = this.getCodexHome();
    const client = this.createClientFn({
      mode: "managed",
      codexHome,
      cwd: verifiedCwd.canonicalPath,
      codexCommand: this.codexCommand,
    });
    this.ephemeralClients.add(client);

    let forkedNativeId: string | undefined;
    let forkDispatched = false;
    let helperExited = false;
    let closeTimedOut = false;
    try {
      await client.connect();
      if (this.disposed) {
        throw new AgentControlError(
          "runtime_unavailable",
          "Codex driver has been disposed",
        );
      }

      // Determine safe sandbox: preserve `read-only` if configured on source,
      // effective `config/read` (resolving active TOML profiles), or top-level
      // `config.toml`; otherwise default to `workspace-write` (never inheriting
      // `danger-full-access` or `approval_policy: never`).
      let safeSandbox: "read-only" | "workspace-write" = "workspace-write";
      if (sourceSession?.config?.permissionMode === "read-only") {
        safeSandbox = "read-only";
      } else {
        const configRes = await client
          .request("config/read", {})
          .catch(() => undefined);
        if (this.disposed) {
          throw new AgentControlError(
            "runtime_unavailable",
            "Codex driver has been disposed",
          );
        }
        const cfg = asRecord(asRecord(configRes)?.config);
        const effectiveDefault = normalizeCodexPermissionMode(
          cfg?.approval_policy,
          cfg?.sandbox_mode,
        );
        if (effectiveDefault === "read-only") {
          safeSandbox = "read-only";
        } else if (!effectiveDefault) {
          const configToml = await readSafeBoundedTextFile(
            path.join(codexHome, "config.toml"),
            256 * 1024,
          );
          if (
            configToml &&
            readCodexConfigTomlSandbox(configToml) === "read-only"
          ) {
            safeSandbox = "read-only";
          }
        }
      }

      const forkParams: Record<string, unknown> = {
        threadId: nativeId,
        cwd: verifiedCwd.canonicalPath,
        approvalPolicy: "on-request",
        sandbox: safeSandbox,
      };
      if (sourceModel) {
        forkParams.model = sourceModel;
      }

      let forkRes: Record<string, unknown> | undefined;
      try {
        const forkPromise = client.request("thread/fork", forkParams);
        forkDispatched = true;
        forkRes = asRecord(await forkPromise);
      } catch (error) {
        if (isUnsupportedMethodError(error)) {
          throw new AgentControlError(
            "unsupported",
            "Installed Codex CLI does not support thread/fork",
          );
        }
        const isUncertain =
          !this.disposed &&
          error instanceof CodexRpcError &&
          (error.code === JSON_RPC_ERROR_TIMEOUT ||
            error.code === JSON_RPC_ERROR_TRANSPORT_CLOSED);
        const translated = this.translateRpcError(error);
        if (isUncertain) {
          throw new AgentControlError(translated.code, translated.message, {
            uncertainDispatch: true,
          });
        }
        throw translated;
      }

      if (this.disposed) {
        const earlyId =
          asString(asRecord(forkRes?.thread)?.id) ??
          asString(forkRes?.threadId) ??
          asString(forkRes?.id);
        throw new AgentControlError(
          "runtime_unavailable",
          "Codex driver has been disposed",
          {
            uncertainDispatch: true,
            ...(earlyId && isSafeNativeId(earlyId)
              ? { sessionId: makeSessionId("codex", earlyId) }
              : {}),
          },
        );
      }

      const threadRec = asRecord(forkRes?.thread);
      const rawForkId =
        asString(threadRec?.id) ??
        asString(forkRes?.threadId) ??
        asString(forkRes?.id);
      if (!rawForkId || !isSafeNativeId(rawForkId) || rawForkId === nativeId) {
        throw new AgentControlError(
          "runtime_unavailable",
          "Codex thread/fork returned an invalid session identifier",
        );
      }
      forkedNativeId = rawForkId;
      // Mark as unguarded until its safety sidecar is durably persisted on disk.
      this.unguardedForkIds.add(forkedNativeId);

      const rawForkedPath =
        asString(threadRec?.path) ?? asString(forkRes?.path);
      const forkedPath =
        rawForkedPath || (await this.resolveFilePath(forkedNativeId));
      if (!forkedPath) {
        throw new AgentControlError(
          "runtime_unavailable",
          "Forked Codex rollout file was not found on disk",
          {
            uncertainDispatch: true,
            sessionId: makeSessionId("codex", forkedNativeId),
          },
        );
      }

      // Validate forked rollout path ancestor dirs (no symlinks inside sessionsRoot),
      // regular file (`O_NOFOLLOW` + `lstat`/`fstat` dev/ino match), size > 0, and
      // line 1 `session_meta.id` via bounded reader (supports metadata lines > 64 KiB).
      let baseSize = 0;
      let canonicalForkedPath = forkedPath;
      let openedFork:
        Awaited<ReturnType<typeof openSafeRegularFile>> | undefined;
      try {
        const mappedForkedPath = mapDescendantToCanonicalRoot(
          configuredSessionsRoot,
          canonicalSessionsRoot,
          forkedPath,
          this.platform,
        );
        const forkedParentInfo = await assertSafeDescendantDir(
          canonicalSessionsRoot,
          path.dirname(mappedForkedPath),
          this.platform,
        );
        openedFork = await openSafeRegularFile(
          mappedForkedPath,
          FORK_SOURCE_MAX_BYTES,
        );
        if (openedFork.size <= 0) {
          throw new Error("empty rollout");
        }
        await reverifyDirIdentity(
          canonicalSessionsRoot,
          path.dirname(mappedForkedPath),
          forkedParentInfo,
          this.platform,
        );
        canonicalForkedPath = path.join(
          forkedParentInfo.canonicalDir,
          path.basename(mappedForkedPath),
        );
        baseSize = openedFork.size;
        const firstLine = await readFirstLineBounded(
          openedFork.fh,
          openedFork.size,
        );
        const firstObj = firstLine
          ? asRecord(JSON.parse(firstLine))
          : undefined;
        const firstPayload = asRecord(firstObj?.payload);
        const firstId =
          asString(firstPayload?.id) ?? asString(firstPayload?.session_id);
        if (firstObj?.type !== "session_meta" || firstId !== forkedNativeId) {
          throw new Error("session_meta.id mismatch");
        }
      } catch (err) {
        throw new AgentControlError(
          "runtime_unavailable",
          `Invalid forked Codex rollout: ${err instanceof Error ? err.message : String(err)}`,
          {
            uncertainDispatch: true,
            sessionId: makeSessionId("codex", forkedNativeId),
          },
        );
      } finally {
        await openedFork?.fh.close().catch(() => undefined);
      }

      const forkedTitle = deriveForkTitle(sourceSession?.title, input.title);
      try {
        await client.request("thread/name/set", {
          threadId: forkedNativeId,
          name: forkedTitle,
        });
      } catch (err) {
        logger.debug(
          `Best-effort Codex thread/name/set after fork failed for ${forkedNativeId}:`,
          err,
        );
      }
      this.runtimeTitleOverrides.set(forkedNativeId, forkedTitle);

      // Persist fork sidecar BEFORE closing the ephemeral helper so even a
      // closeAndWait timeout never leaves an unguarded child rollout on disk.
      const sidecar: CodexForkSidecar = {
        safePermissionMode: safeSandbox,
        baseSize,
        forkedFrom: makeSessionId("codex", nativeId),
        canonicalCwd: verifiedCwd.canonicalPath,
        rolloutPath: canonicalForkedPath,
        cwdIdentity: serializeCwdIdentity(verifiedCwd),
        createdAt: new Date(this.now()).toISOString(),
      };
      try {
        await this.persistForkSidecar(forkedNativeId, sidecar);
      } catch (err) {
        throw new AgentControlError(
          "runtime_unavailable",
          `Failed to persist Codex fork safety sidecar: ${err instanceof Error ? err.message : String(err)}`,
          {
            uncertainDispatch: true,
            sessionId: makeSessionId("codex", forkedNativeId),
          },
        );
      }

      const exited = await client.closeAndWait(CODEX_FORK_CLOSE_TIMEOUT_MS);
      if (exited) {
        helperExited = true;
        this.ephemeralClients.delete(client);
      } else {
        closeTimedOut = true;
        throw new AgentControlError(
          "runtime_unavailable",
          "Codex fork helper did not release writer lock in time",
          {
            uncertainDispatch: true,
            sessionId: makeSessionId("codex", forkedNativeId),
          },
        );
      }

      if (this.disposed) {
        throw new AgentControlError(
          "runtime_unavailable",
          "Codex driver has been disposed",
          {
            uncertainDispatch: true,
            sessionId: makeSessionId("codex", forkedNativeId),
          },
        );
      }

      // Queue non-permission overrides (model/effort) while letting the persisted
      // sidecar remain the durable source of truth for permissionMode until turn 1.
      const initialNonPerm = mergeConfigValues({
        ...(sourceModel ? { model: sourceModel } : {}),
        ...(sourceEffort ? { effort: sourceEffort } : {}),
      });
      if (initialNonPerm) {
        this.pendingConfigOverrides.set(forkedNativeId, initialNonPerm);
      }

      void this.pruneStaleForkSidecars().catch(() => undefined);
      await this.refreshSessionIndex();
      if (this.disposed) {
        throw new AgentControlError(
          "runtime_unavailable",
          "Codex driver has been disposed",
          {
            uncertainDispatch: true,
            sessionId: makeSessionId("codex", forkedNativeId),
          },
        );
      }
      if (this.watching) {
        this.refreshBoundedDirWatchers();
      }
      const indexedFork = await this.indexFileMetadata(canonicalForkedPath);
      if (this.disposed) {
        throw new AgentControlError(
          "runtime_unavailable",
          "Codex driver has been disposed",
          {
            uncertainDispatch: true,
            sessionId: makeSessionId("codex", forkedNativeId),
          },
        );
      }
      if (!indexedFork) {
        throw new AgentControlError(
          "runtime_unavailable",
          "Unable to index forked Codex rollout",
          {
            uncertainDispatch: true,
            sessionId: makeSessionId("codex", forkedNativeId),
          },
        );
      }
      const decorated = this.decorateSession(indexedFork.session);
      this.publishSessionUpsert(decorated);
      return decorated;
    } catch (error) {
      if (
        !helperExited &&
        !closeTimedOut &&
        this.ephemeralClients.has(client)
      ) {
        this.ephemeralClients.delete(client);
        client.close();
      }
      if (error instanceof AgentControlError) {
        throw error;
      }
      const translated = this.translateRpcError(error);
      if (forkDispatched && forkedNativeId) {
        throw new AgentControlError(translated.code, translated.message, {
          uncertainDispatch: true,
          sessionId: makeSessionId("codex", forkedNativeId),
        });
      }
      throw translated;
    }
  }

  private canReplyExternally(id: string): boolean {
    return (
      !this.disposed &&
      !this.runtimes.has(id) &&
      !this.pendingRuntimes.has(id) &&
      !this.createdSessions.has(id) &&
      !this.pendingConfigOverrides.has(id) &&
      !this.activeConfigUpdates.has(id) &&
      !this.configChains.has(id) &&
      !this.renameChains.has(id) &&
      !this.sendAdmissions.has(id) &&
      this.hasRolloutTurnContext(id) &&
      !this.unguardedForkIds.has(id) &&
      !this.getPendingInteractions(id).length
    );
  }

  private createReplyClient(home: string) {
    const client = this.createClientFn({
      mode: "managed",
      codexHome: home,
      codexCommand: this.codexCommand,
      experimentalApi: true,
      requestTimeoutMs: 5000,
    });
    this.ephemeralClients.add(client);
    return client;
  }

  async getExternalReplyStatus(
    id: string,
    input: ReplyLookup,
  ): Promise<ReplyStatus> {
    // The original writer may have closed or moved to a new turn. Never resume it.
    if (
      !isSafeNativeId(id) ||
      this.platform !== "darwin" ||
      (await this.isCrossOsHomeCanonical()) ||
      !(await this.ensureCliAvailable()) ||
      this.disposed
    ) {
      return "unknown";
    }
    const home = this.getCodexHome();
    const client = this.createReplyClient(home);
    try {
      await client.connect();
      const status = await lookupCodexReply(client, id, input);
      return this.getCodexHome() === home ? status : "unknown";
    } finally {
      this.ephemeralClients.delete(client);
      client.close();
    }
  }

  private async withExternalWriter(
    id: string,
    questionId?: string,
    send?: { expected: string; text: string; clientRequestId: string },
  ): Promise<ExternalReplyState> {
    if (
      !isSafeNativeId(id) ||
      this.platform !== "darwin" ||
      !this.canReplyExternally(id) ||
      (await this.isCrossOsHomeCanonical()) ||
      !(await this.ensureCliAvailable())
    ) {
      return;
    }
    const home = this.getCodexHome();
    const writer = await this.checkExternalWriter(home, id);
    if (!writer) {
      return;
    }
    // Once an external writer is known, an inconclusive idle check cannot grant a managed resume.
    const unconfirmed = {
      blockedReason: questionId
        ? "Podium couldn't verify this question. Check the original Codex window."
        : IDLE_UNCONFIRMED,
    };
    if (questionId && !writer.startsWith("desktop:")) {
      return unconfirmed;
    }
    let client: CodexAppServerClient | undefined;
    let dispatching = false;
    try {
      if (await this.loadForkSidecar(id, { fresh: true, strict: true })) {
        return unconfirmed;
      }
      const rollout = await this.resolveFilePath(id);
      if (!rollout) {
        return unconfirmed;
      }
      const readTurn = async () => {
        if (!questionId) {
          const completedTurn = await probeRolloutCompletion(rollout);
          if (typeof completedTurn !== "string") {
            return completedTurn;
          }
          if (send && isCodexQuestionReplyEnvelope(send.text)) {
            const pending = await pendingCodexQuestions(rollout, {
              allowFinished: true,
            });
            if (
              !pending ||
              pending.turnId !== completedTurn ||
              !matchesCodexQuestionReply(send.text, pending.prompts)
            ) {
              return;
            }
          }
          return completedTurn;
        }
        const pending = await pendingCodexQuestions(rollout, {
          allowFinished: false,
        });
        const latest = pending?.prompts[pending.prompts.length - 1];
        if (
          !pending ||
          latest?.callId !== questionId ||
          (send && !matchesCodexQuestionReply(send.text, pending.prompts))
        ) {
          return;
        }
        return pending.turnId;
      };
      const last = await readTurn();
      if (typeof last !== "string") {
        return last ?? unconfirmed;
      }
      if (this.disposed) {
        return unconfirmed;
      }
      client = this.createReplyClient(home);
      await client.connect();
      const observation = await completedThreadState(
        client,
        id,
        writer,
        last,
        questionId,
      );
      if (typeof observation !== "string") {
        return observation ?? unconfirmed;
      }
      if (!this.canReplyExternally(id) || this.getCodexHome() !== home) {
        return unconfirmed;
      }
      if (!send && (await this.resolveFilePath(id)) !== rollout) {
        return unconfirmed;
      }
      const state = JSON.stringify([home, rollout, observation]);
      if (!send) {
        return state;
      }
      if (
        send.expected !== state ||
        (await this.checkExternalWriter(home, id)) !== writer
      ) {
        return;
      }
      if (
        (await this.resolveFilePath(id)) !== rollout ||
        (await readTurn()) !== last
      ) {
        return unconfirmed;
      }
      if (
        (await this.loadForkSidecar(id, { fresh: true, strict: true })) ||
        this.getCodexHome() !== home ||
        !this.canReplyExternally(id)
      ) {
        return;
      }
      this.sendAdmissions.set(id, (this.sendAdmissions.get(id) ?? 0) + 1);
      try {
        dispatching = true;
        return await submitCodexReply(
          client,
          id,
          send.text,
          send.clientRequestId,
        );
      } finally {
        const count = (this.sendAdmissions.get(id) ?? 1) - 1;
        if (count > 0) {
          this.sendAdmissions.set(id, count);
        } else {
          this.sendAdmissions.delete(id);
        }
      }
    } catch (error) {
      if (dispatching || (send && error instanceof AgentControlError)) {
        throw error;
      }
      if (isUnsupportedMethodError(error)) {
        return {
          blockedReason:
            "This Codex CLI lacks reply support. Check the CLI in Doctor.",
        };
      }
      return unconfirmed;
    } finally {
      if (client) {
        this.ephemeralClients.delete(client);
        client.close();
      }
    }
  }

  private readonly externalProbes = new Map<
    string,
    Promise<ExternalReplyState>
  >();
  externalReplyState(
    id: string,
    questionId?: string,
  ): Promise<ExternalReplyState> {
    const key = JSON.stringify([id, questionId]);
    const active = this.externalProbes.get(key);
    if (active) {
      return active;
    }
    const pending = this.withExternalWriter(id, questionId).finally(() =>
      this.externalProbes.delete(key),
    );
    this.externalProbes.set(key, pending);
    return pending;
  }

  async sendExternalReply(
    id: string,
    expected: string,
    text: string,
    clientRequestId: string,
    questionId?: string,
  ) {
    const receipt = await this.withExternalWriter(id, questionId, {
      expected,
      text,
      clientRequestId,
    });
    if (typeof receipt !== "string" || !receipt) {
      throw new AgentControlError(
        "session_busy",
        questionId
          ? "This question is no longer available in the original Codex window."
          : typeof receipt === "object"
            ? receipt.blockedReason
            : "The original Codex session changed. Check the conversation before retrying.",
      );
    }
    return receipt;
  }

  private async awaitPendingConfigUpdates(
    nativeId: string,
    pendingConfigsOnEntry: Promise<unknown>[],
    actionLabel: string,
  ): Promise<void> {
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
              ? `Aborted ${actionLabel} because pending configuration update failed: ${err.message}`
              : `Aborted ${actionLabel} because pending configuration update failed`,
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
  }

  private reserveSendAdmission(nativeId: string): () => void {
    this.sendAdmissions.set(
      nativeId,
      (this.sendAdmissions.get(nativeId) ?? 0) + 1,
    );
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const remaining = (this.sendAdmissions.get(nativeId) ?? 1) - 1;
      if (remaining <= 0) {
        this.sendAdmissions.delete(nativeId);
        if (!this.disposed) {
          void this.emitSessionUpdateForThread(nativeId);
        }
      } else {
        this.sendAdmissions.set(nativeId, remaining);
      }
    };
  }

  async sendMessage(
    nativeId: string,
    input: SendMessageInput,
  ): Promise<SendMessageResult> {
    // Capture in-flight config updates synchronously BEFORE any await so a
    // concurrent permission downgrade that rejects during the home check
    // cannot be missed.
    const pendingConfigsOnEntry = Array.from(
      this.activeConfigUpdates.get(nativeId) ?? [],
    );
    if (await this.isCrossOsHomeCanonical()) {
      throw new AgentControlError("unsupported", CROSS_OS_REASON);
    }
    this.lastErrorBySession.delete(nativeId);
    const text = input.text.trim();
    if (!text) {
      throw new AgentControlError(
        "unsupported",
        "Message text cannot be empty",
      );
    }

    const available = await this.ensureCliAvailable();
    if (!available) {
      throw new AgentControlError("runtime_unavailable", CLI_MISSING_REASON);
    }

    await this.awaitPendingConfigUpdates(
      nativeId,
      pendingConfigsOnEntry,
      "send",
    );

    const releaseAdmission = this.reserveSendAdmission(nativeId);
    const isQuestionReply = isCodexQuestionReplyEnvelope(text);
    let reservedQuestionReply = false;
    let runtime: ThreadRuntimeState | undefined;
    try {
      const mode = input.mode ?? "auto";
      let dispatchMode = mode;
      if (isQuestionReply) {
        if (
          this.inFlightQuestionReplies.has(nativeId) ||
          (this.sendAdmissions.get(nativeId) ?? 0) > 1
        ) {
          throw new AgentControlError(
            "session_busy",
            "A message or question reply is already in progress for this session.",
          );
        }
        this.inFlightQuestionReplies.add(nativeId);
        reservedQuestionReply = true;
        const file = await this.resolveFilePath(nativeId);
        if (mode === "steer") {
          // A steer card can only target its existing writer. Never resume an expired one to check an answer.
          runtime = this.runtimes.get(nativeId);
          const current =
            file &&
            (await pendingCodexQuestions(file, { allowFinished: false }));
          if (
            !runtime ||
            !current ||
            !input.expectedTurnId ||
            this.runtimes.get(nativeId) !== runtime ||
            runtime.status !== "running" ||
            runtime.activeTurnId !== input.expectedTurnId ||
            current.turnId !== input.expectedTurnId ||
            !matchesCodexQuestionReply(text, current.prompts) ||
            this.getForegroundPendingInteractions(nativeId).length
          ) {
            throw new AgentControlError(
              "session_busy",
              "This question is no longer available. Refresh the session.",
            );
          }
        } else {
          // Answering an async question after its turn completed starts the next turn.
          // Recheck disk first so a stale or invalid card never resumes a session.
          dispatchMode = "start";
          const completedTurn = file
            ? await probeRolloutCompletion(file)
            : undefined;
          const current =
            file && typeof completedTurn === "string"
              ? await pendingCodexQuestions(file, { allowFinished: true })
              : undefined;
          if (
            !file ||
            typeof completedTurn !== "string" ||
            !current ||
            !current.finished ||
            current.turnId !== completedTurn ||
            !matchesCodexQuestionReply(text, current.prompts) ||
            this.getForegroundPendingInteractions(nativeId).length
          ) {
            throw new AgentControlError(
              "session_busy",
              "This question is no longer available. Refresh the session.",
            );
          }
          const existing = this.runtimes.get(nativeId);
          if (existing?.activeTurnId || existing?.status === "running") {
            throw new AgentControlError(
              "session_busy",
              "This question is no longer available. Refresh the session.",
            );
          }
          try {
            runtime = await this.ensureThreadRuntime(nativeId);
          } catch (error) {
            if (
              error instanceof AgentControlError &&
              error.code === "queue_conflict"
            ) {
              // Emit a serialized queue_state refresh AFTER `pendingRuntimes`
              // has settled so tabs immediately receive the cold queue snapshot
              // without holding `pendingRuntimes` across `queueChains`.
              await this.refreshQueueStateAfterColdConflict(nativeId);
            }
            throw error;
          }
          const recheckRollout = await this.resolveFilePath(nativeId);
          const recheckCompleted =
            recheckRollout === file
              ? await probeRolloutCompletion(recheckRollout)
              : undefined;
          const rechecked =
            recheckRollout === file && typeof recheckCompleted === "string"
              ? await pendingCodexQuestions(recheckRollout, {
                  allowFinished: true,
                })
              : undefined;
          if (
            this.runtimes.get(nativeId) !== runtime ||
            runtime.activeTurnId ||
            runtime.status === "running" ||
            this.getForegroundPendingInteractions(nativeId).length ||
            recheckRollout !== file ||
            recheckCompleted !== completedTurn ||
            !rechecked ||
            !rechecked.finished ||
            rechecked.turnId !== current.turnId ||
            !matchesCodexQuestionReply(text, rechecked.prompts)
          ) {
            if (
              this.runtimes.get(nativeId) === runtime &&
              runtime.status !== "running" &&
              !runtime.activeTurnId &&
              this.getPendingInteractions(nativeId).length === 0
            ) {
              this.scheduleIdleRelease(runtime);
            }
            throw new AgentControlError(
              "session_busy",
              "This question is no longer available. Refresh the session.",
            );
          }
        }
      } else {
        if (this.inFlightQuestionReplies.has(nativeId)) {
          throw new AgentControlError(
            "session_busy",
            "A question reply is already in progress for this session.",
          );
        }
        if (this.inFlightQueueStarts.has(nativeId)) {
          throw new AgentControlError(
            "queue_conflict",
            "This Codex session is starting a queued message. Wait for it to start before sending another message.",
          );
        }
        // `ensureThreadRuntime` first attempts attaching to an already-loaded
        // daemon thread (no cold queue check needed), and on cold managed spawn
        // checks `thread/queue/list` on the same client BEFORE `thread/resume`.
        try {
          runtime = await this.ensureThreadRuntime(nativeId);
        } catch (error) {
          if (
            error instanceof AgentControlError &&
            error.code === "queue_conflict"
          ) {
            // Emit a serialized queue_state refresh AFTER `pendingRuntimes`
            // has settled so tabs immediately receive the cold queue snapshot
            // without holding `pendingRuntimes` across `queueChains`.
            await this.refreshQueueStateAfterColdConflict(nativeId);
          }
          throw error;
        }
        if (this.inFlightQueueStarts.has(nativeId)) {
          throw new AgentControlError(
            "queue_conflict",
            "This Codex session is starting a queued message. Wait for it to start before sending another message.",
          );
        }
        if (this.inFlightQuestionReplies.has(nativeId)) {
          if (
            this.runtimes.get(nativeId) === runtime &&
            runtime.status !== "running" &&
            !runtime.activeTurnId &&
            this.getPendingInteractions(nativeId).length === 0
          ) {
            this.scheduleIdleRelease(runtime);
          }
          throw new AgentControlError(
            "session_busy",
            "A question reply is already in progress for this session.",
          );
        }
      }
      this.clearIdleTimer(runtime);
      void this.ensureActiveTail(nativeId);
      const wireInput = [{ type: "text", text }];
      if (runtime.activeTurnId && dispatchMode !== "start") {
        if (
          input.expectedTurnId &&
          runtime.activeTurnId !== input.expectedTurnId
        ) {
          throw new AgentControlError(
            "turn_not_running",
            "The turn changed. Review your draft before steering again.",
          );
        }
        try {
          const res = asRecord(
            await runtime.client.request("turn/steer", {
              threadId: nativeId,
              expectedTurnId: runtime.activeTurnId,
              input: wireInput,
            }),
          );
          const turnId = asString(res?.turnId) ?? runtime.activeTurnId;
          runtime.status = "running";
          runtime.activeTurnId = turnId;
          void this.emitSessionUpdateForThread(nativeId);
          return { action: "steered", turnId };
        } catch (error) {
          if (isUnsupportedMethodError(error)) {
            throw new AgentControlError(
              "unsupported",
              "Installed Codex CLI does not support turn/steer",
            );
          }
          if (dispatchMode === "steer" || !isTurnNotRunningError(error)) {
            throw this.translateRpcError(error);
          }
          // Turn ended just before steer arrived; fall through to turn/start in auto mode.
          runtime.activeTurnId = undefined;
        }
      }

      if (dispatchMode === "steer" && !runtime.activeTurnId) {
        throw new AgentControlError(
          "turn_not_running",
          "No active turn to steer",
        );
      }

      try {
        const pendingOverride = this.pendingConfigOverrides.get(nativeId);
        const activeForkSidecar = !this.hasRolloutTurnContext(nativeId)
          ? this.forkSidecars.get(nativeId)
          : undefined;
        const effectiveForkPermMode =
          this.resolveEffectiveForkPermissionMode(nativeId);
        const uncertainFields = runtime.uncertainSettingsFields;
        const cachedSnapshot = uncertainFields?.size
          ? this.runtimeConfigSnapshots.get(nativeId)
          : undefined;
        const turnStartParams: Record<string, unknown> = {
          threadId: nativeId,
          input: wireInput,
        };
        const modelForTurn =
          pendingOverride?.model ??
          (uncertainFields?.has("model") ? cachedSnapshot?.model : undefined);
        if (modelForTurn) {
          turnStartParams.model = modelForTurn;
        }
        const effortForTurn =
          pendingOverride?.effort ??
          (uncertainFields?.has("effort") ? cachedSnapshot?.effort : undefined);
        if (effortForTurn) {
          turnStartParams.effort = effortForTurn;
        }
        // For pre-turn forks, the freshly re-read sidecar (`effectiveForkPermMode`)
        // is authoritative over any stale in-memory `pendingConfigOverrides` so
        // another host's downgrade is never overridden by an older local cache.
        const explicitPermissionModeForTurn =
          effectiveForkPermMode ?? pendingOverride?.permissionMode;
        const permissionModeForTurn =
          explicitPermissionModeForTurn ??
          (uncertainFields?.has("permissionMode")
            ? cachedSnapshot?.permissionMode
            : undefined);
        // Preserve a confirmed `"untrusted"` wire `approvalPolicy` when
        // recovering an uncertain field OR re-asserting the same sandbox
        // baseline (e.g. pre-turn fork Turn 1 whose sidecar matches the resumed
        // thread's sandbox) without a new user permission override. Never
        // preserve inherited `"never"` on a safe pre-turn fork even after an
        // ambiguous settings timeout marks `permissionMode` uncertain.
        const forkDisallowsNever =
          Boolean(activeForkSidecar) &&
          permissionModeForTurn !== "full-access" &&
          runtime.confirmedApprovalPolicy === "never";
        const currentSnapshot = this.runtimeConfigSnapshots.get(nativeId);
        const sameSandboxUntrusted =
          permissionModeForTurn !== undefined &&
          permissionModeForTurn === currentSnapshot?.permissionMode &&
          runtime.confirmedApprovalPolicy === "untrusted";
        const preserveConfirmedApproval =
          !forkDisallowsNever &&
          !pendingOverride?.permissionMode &&
          (!explicitPermissionModeForTurn ||
            Boolean(uncertainFields?.has("permissionMode")) ||
            sameSandboxUntrusted);
        let appliedApprovalPolicy: string | undefined;
        if (permissionModeForTurn) {
          const permOverrides = codexPermissionModeToTurnOverrides(
            permissionModeForTurn,
            {
              confirmedApprovalPolicy: preserveConfirmedApproval
                ? runtime.confirmedApprovalPolicy
                : undefined,
            },
          );
          if (permOverrides) {
            turnStartParams.approvalPolicy = permOverrides.approvalPolicy;
            turnStartParams.sandboxPolicy = permOverrides.sandboxPolicy;
            appliedApprovalPolicy = permOverrides.approvalPolicy;
          }
        }

        const res = asRecord(
          await runtime.client.request("turn/start", turnStartParams),
        );
        if (appliedApprovalPolicy) {
          runtime.confirmedApprovalPolicy = appliedApprovalPolicy;
        }
        const appliedConfig = mergeConfigValues(
          {
            ...(modelForTurn ? { model: modelForTurn } : {}),
            ...(effortForTurn ? { effort: effortForTurn } : {}),
          },
          permissionModeForTurn
            ? { permissionMode: permissionModeForTurn }
            : undefined,
        );
        if (appliedConfig) {
          this.runtimeConfigSnapshots.set(
            nativeId,
            mergeConfigValues(
              this.runtimeConfigSnapshots.get(nativeId),
              appliedConfig,
            ) ?? appliedConfig,
          );
          if (runtime.mode === "managed") {
            runtime.unpersistedSettings =
              mergeConfigValues(runtime.unpersistedSettings, appliedConfig) ??
              appliedConfig;
          }
        }
        if (
          pendingOverride &&
          this.pendingConfigOverrides.get(nativeId) === pendingOverride
        ) {
          this.pendingConfigOverrides.delete(nativeId);
        }
        const turnRec = asRecord(res?.turn);
        const turnId = asString(turnRec?.id) ?? asString(res?.turnId);
        runtime.status = "running";
        if (runtime.uncertainSettingsFields) {
          if (modelForTurn) {
            runtime.uncertainSettingsFields.delete("model");
          }
          if (effortForTurn) {
            runtime.uncertainSettingsFields.delete("effort");
          }
          if (permissionModeForTurn) {
            runtime.uncertainSettingsFields.delete("permissionMode");
          }
          if (runtime.uncertainSettingsFields.size === 0) {
            runtime.uncertainSettingsFields = undefined;
          }
        }
        if (turnId) {
          runtime.activeTurnId = turnId;
        }
        void this.emitSessionUpdateForThread(nativeId);
        this.scheduleQueueStateRefresh(nativeId, { onlyIfViewed: true });
        return { action: "started", ...(turnId ? { turnId } : {}) };
      } catch (error) {
        if (!runtime.activeTurnId) {
          runtime.status = "idle";
        }
        throw this.translateRpcError(error);
      }
    } finally {
      if (reservedQuestionReply) {
        this.inFlightQuestionReplies.delete(nativeId);
      }
      releaseAdmission();
      if (
        runtime &&
        (this.sendAdmissions.get(nativeId) ?? 0) === 0 &&
        this.runtimes.get(nativeId) === runtime &&
        runtime.status !== "running" &&
        !runtime.activeTurnId &&
        !runtime.idleTimer &&
        this.getPendingInteractions(nativeId).length === 0
      ) {
        this.scheduleIdleRelease(runtime);
      }
    }
  }

  async interruptTurn(nativeId: string): Promise<void> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Codex driver has been disposed",
      );
    }
    let runtime = this.runtimes.get(nativeId);
    if (!runtime || !runtime.client.isOpen) {
      const inflight = this.pendingRuntimes.get(nativeId);
      if (inflight) {
        runtime = await inflight.promise.catch(() => undefined);
      }
    }
    if (!runtime || !runtime.client.isOpen) {
      // Never attach an unverified pre-turn fork to the shared daemon on Stop
      // (which could cache an unguarded runtime for subsequent sends).
      const preTurnSidecar = !this.hasRolloutTurnContext(nativeId)
        ? await this.loadForkSidecar(nativeId, { fresh: true })
        : undefined;
      if (!preTurnSidecar && !this.unguardedForkIds.has(nativeId)) {
        // If the thread is already loaded in the shared local daemon (e.g. started
        // from Codex TUI), attach on demand so Stop works without a prior send.
        runtime = await this.tryAttachDaemonThread(nativeId);
      }
    }
    if (!runtime || !runtime.client.isOpen) {
      throw new AgentControlError(
        "turn_not_running",
        "No active Codex turn controlled by Agent Maestro",
      );
    }
    let turnId = runtime.activeTurnId;
    if (!turnId && runtime.status === "running") {
      turnId = await this.backfillActiveTurnId(runtime.client, nativeId);
      if (turnId) {
        runtime.activeTurnId = turnId;
      }
    }
    if (!turnId) {
      throw new AgentControlError(
        "turn_not_running",
        "No active turn ID available to interrupt",
      );
    }

    try {
      await runtime.client.request("turn/interrupt", {
        threadId: nativeId,
        turnId,
      });
      this.interruptedQueueThreads.add(nativeId);
      this.scheduleQueueStateRefresh(nativeId);
    } catch (error) {
      if (isTurnNotRunningError(error)) {
        throw new AgentControlError("turn_not_running", "Turn is not running");
      }
      throw this.translateRpcError(error);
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

    if (!entry.client.isOpen) {
      this.pendingInteractions.delete(requestId);
      this.emitInteractionResolved(nativeId, requestId, "expired");
      throw new AgentControlError(
        "runtime_unavailable",
        "Codex app-server runtime is no longer connected",
      );
    }

    let wireResult: Record<string, unknown>;
    let outcome: InteractionOutcome;

    if (entry.pending.kind === "user_input") {
      if (reply.kind === "cancel") {
        throw new AgentControlError(
          "unsupported",
          "Codex user_input requests cannot be cancelled directly; interrupt the turn instead",
        );
      }
      if (reply.kind !== "user_input") {
        throw new AgentControlError(
          "unsupported",
          "Expected user_input reply for question request",
        );
      }
      const answers: Record<string, { answers: string[] }> = {};
      for (const [qId, values] of Object.entries(reply.answers)) {
        answers[qId] = { answers: values };
      }
      wireResult = { answers };
      outcome = "answered";
    } else if (reply.kind === "cancel") {
      if (entry.pending.actions && !entry.pending.actions.includes("cancel")) {
        throw new AgentControlError(
          "unsupported",
          "Cancel is not available for this approval request",
        );
      }
      wireResult = { decision: "cancel" };
      outcome = "cancelled";
    } else {
      if (reply.kind !== "approval") {
        throw new AgentControlError(
          "unsupported",
          "Expected approval reply for approval request",
        );
      }
      if (
        entry.pending.actions &&
        !entry.pending.actions.includes(reply.decision)
      ) {
        throw new AgentControlError(
          "unsupported",
          `Decision "${reply.decision}" is not available for this approval request`,
        );
      }
      wireResult = { decision: mapApprovalDecisionToWire(reply.decision) };
      outcome = mapApprovalDecisionToOutcome(reply.decision);
    }

    try {
      entry.client.respond(entry.rpcId, wireResult);
    } catch (error) {
      this.pendingInteractions.delete(requestId);
      this.emitInteractionResolved(nativeId, requestId, "expired");
      throw new AgentControlError(
        "runtime_unavailable",
        error instanceof Error ? error.message : String(error),
      );
    }

    this.pendingInteractions.delete(requestId);
    this.emitInteractionResolved(nativeId, requestId, outcome);
    if (entry.childThreadId) {
      this.publishTaskSnapshot(nativeId);
    }

    const runtime = this.runtimes.get(nativeId);
    if (runtime) {
      if (
        runtime.status !== "running" &&
        !runtime.activeTurnId &&
        this.getPendingInteractions(nativeId).length === 0
      ) {
        this.scheduleIdleRelease(runtime);
      }
    }
    void this.emitSessionUpdateForThread(nativeId);
  }

  private nextQueueRevision(nativeId: string): number {
    const next = (this.queueRevisions.get(nativeId) ?? 0) + 1;
    this.queueRevisions.set(nativeId, next);
    return next;
  }

  private async serializeQueueOp<T>(
    nativeId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = this.queueChains.get(nativeId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    this.queueChains.set(nativeId, run);
    try {
      return await run;
    } finally {
      if (this.queueChains.get(nativeId) === run) {
        this.queueChains.delete(nativeId);
      }
    }
  }

  private latchQueueUnsupported(nativeId?: string): void {
    const wasSupported = this.queueRpcSupported !== false;
    this.queueRpcSupported = false;
    if (wasSupported && nativeId) {
      void this.emitSessionUpdateForThread(nativeId);
    }
  }

  private translateCodexQueueError(
    error: unknown,
    nativeId: string,
  ): AgentControlError {
    if (error instanceof AgentControlError) {
      return error;
    }
    if (isQueueUnsupportedError(error)) {
      this.latchQueueUnsupported(nativeId);
      return new AgentControlError(
        "unsupported",
        "Installed Codex CLI does not support native message queues (thread/queue/*). Update Codex CLI to use queued messages.",
      );
    }
    if (isCodexQueueItemNotFoundError(error)) {
      return new AgentControlError(
        "queue_item_not_found",
        error instanceof Error ? error.message : "Queued message not found",
      );
    }
    if (isCodexQueueConflictError(error)) {
      return new AgentControlError(
        "queue_conflict",
        error instanceof Error
          ? error.message
          : "Queue changed concurrently; refresh and try again",
      );
    }
    if (isCodexThreadNotFoundError(error, nativeId)) {
      return new AgentControlError("session_not_found", "Session not found");
    }
    return this.translateRpcError(error);
  }

  private resetQueueQueryIdleTimer(): void {
    if (this.queueQueryIdleTimer) {
      clearTimeout(this.queueQueryIdleTimer);
      this.queueQueryIdleTimer = undefined;
    }
    if (!this.queueQueryClient || this.disposed) {
      return;
    }
    this.queueQueryIdleTimer = setTimeout(() => {
      this.queueQueryIdleTimer = undefined;
      this.closeQueueQueryClient();
    }, CODEX_QUEUE_QUERY_IDLE_MS);
    this.queueQueryIdleTimer.unref();
  }

  private closeQueueQueryClient(): void {
    if (this.queueQueryIdleTimer) {
      clearTimeout(this.queueQueryIdleTimer);
      this.queueQueryIdleTimer = undefined;
    }
    if (this.queueQueryClient) {
      const client = this.queueQueryClient;
      this.queueQueryClient = undefined;
      this.ephemeralClients.delete(client);
      client.close();
    }
    this.queueQueryConnectPromise = undefined;
  }

  /**
   * Acquires an open `CodexAppServerClient` for cold `thread/queue/*` RPCs
   * without ever calling `thread/resume` (preventing unwanted auto-dispatch).
   */
  private async ensureQueueQueryClient(): Promise<CodexAppServerClient> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Codex driver has been disposed",
      );
    }
    if (this.queueQueryClient?.isOpen) {
      this.resetQueueQueryIdleTimer();
      return this.queueQueryClient;
    }
    if (this.queueQueryConnectPromise) {
      const existing = await this.queueQueryConnectPromise;
      if (existing?.isOpen) {
        this.resetQueueQueryIdleTimer();
        return existing;
      }
    }

    const codexHome = this.getCodexHome();
    const task = (async (): Promise<CodexAppServerClient | undefined> => {
      const client = this.createClientFn({
        mode: "managed",
        codexHome,
        codexCommand: this.codexCommand,
        experimentalApi: true,
        onNotification: (method, params) =>
          this.handleRuntimeNotification(client, method, params),
        onClose: () => {
          if (this.queueQueryClient === client) {
            this.queueQueryClient = undefined;
          }
          this.ephemeralClients.delete(client);
          if (this.queueQueryIdleTimer) {
            clearTimeout(this.queueQueryIdleTimer);
            this.queueQueryIdleTimer = undefined;
          }
        },
      });
      this.ephemeralClients.add(client);
      try {
        await client.connect();
        if (this.disposed) {
          this.ephemeralClients.delete(client);
          client.close();
          return undefined;
        }
        this.queueQueryClient = client;
        this.resetQueueQueryIdleTimer();
        return client;
      } catch (error) {
        this.ephemeralClients.delete(client);
        client.close();
        throw error;
      }
    })().finally(() => {
      if (this.queueQueryConnectPromise === task) {
        this.queueQueryConnectPromise = undefined;
      }
    });

    this.queueQueryConnectPromise = task;
    const connected = await task;
    if (!connected || !connected.isOpen) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Failed to connect to Codex app-server for queue inspection",
      );
    }
    return connected;
  }

  private async getQueueRpcClient(nativeId: string): Promise<{
    client: CodexAppServerClient;
    runtime?: ThreadRuntimeState;
  }> {
    const existing = this.runtimes.get(nativeId);
    if (existing?.client.isOpen) {
      return { client: existing.client, runtime: existing };
    }
    const codexHome = this.getCodexHome();
    if (this.daemonClient?.isOpen) {
      return { client: this.daemonClient };
    }
    if (await this.checkDaemonSocketFn(codexHome)) {
      const daemon = await this.ensureDaemonClient(codexHome);
      if (daemon?.isOpen) {
        return { client: daemon };
      }
    }
    const queryClient = await this.ensureQueueQueryClient();
    return { client: queryClient };
  }

  private async tryAttachDaemonThreadIfSafe(
    nativeId: string,
  ): Promise<ThreadRuntimeState | undefined> {
    if (this.unguardedForkIds.has(nativeId)) {
      return undefined;
    }
    const resolvedRolloutPath = await this.resolveFilePath(nativeId);
    if (resolvedRolloutPath) {
      await this.indexFileMetadata(resolvedRolloutPath);
    }
    const preTurnSidecar = !this.hasRolloutTurnContext(nativeId)
      ? await this.loadForkSidecar(nativeId, { fresh: true, strict: true })
      : undefined;
    if (preTurnSidecar) {
      return undefined;
    }
    return this.tryAttachDaemonThread(nativeId);
  }

  /**
   * Fails closed before cold `thread/resume` if the thread has persisted queued
   * items, preventing `sendMessage` from silently waking Codex's persisted queue.
   * Runs directly on the freshly connected managed client so no second
   * `codex app-server` child process is spawned.
   */
  private async assertColdThreadHasNoPendingQueueOnClient(
    client: CodexAppServerClient,
    nativeId: string,
  ): Promise<void> {
    if (this.queueRpcSupported === false) {
      return;
    }
    let res: unknown;
    try {
      res = await client.request("thread/queue/list", {
        threadId: nativeId,
        limit: 1,
      });
    } catch (error) {
      if (isQueueUnsupportedError(error)) {
        this.latchQueueUnsupported(nativeId);
        return;
      }
      if (isCodexThreadNotFoundError(error, nativeId)) {
        return;
      }
      throw new AgentControlError(
        "runtime_unavailable",
        `Unable to verify whether this Codex session has queued messages before resuming: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const rec = asRecord(res);
    const data = Array.isArray(rec?.data) ? rec.data : [];
    if (data.length > 0 || Boolean(rec?.nextCursor)) {
      // Do NOT await `queueChains` from inside runtime acquisition: callers
      // like `resumeSessionQueue` / `enqueueSessionMessage` hold `queueChains`
      // while awaiting `pendingRuntimes`. Callers of `ensureThreadRuntime`
      // emit the serialized queue_state refresh after `pendingRuntimes` clears.
      throw new AgentControlError(
        "queue_conflict",
        "This Codex session has queued messages that would run automatically on load. Start next or clear the queue first.",
      );
    }
  }

  /**
   * Serialized queue_state refresh invoked by callers after a cold
   * `queue_conflict` has exited `ensureThreadRuntime` (and released
   * `pendingRuntimes`), so it cannot deadlock with concurrent `queueChains`
   * holders (`resumeSessionQueue` / `enqueueSessionMessage`).
   */
  private async refreshQueueStateAfterColdConflict(
    nativeId: string,
  ): Promise<void> {
    if (this.disposed || !this.onQueueStateChangedCb) {
      return;
    }
    try {
      const snapshot = await this.serializeQueueOp(nativeId, () =>
        this.getSessionQueueUnlocked(nativeId, { bumpRevision: true }),
      );
      this.onQueueStateChangedCb?.(nativeId, snapshot);
    } catch (refreshError) {
      logger.debug(
        `Failed to refresh Codex queue after cold send conflict for ${nativeId}:`,
        refreshError,
      );
    }
  }

  /**
   * Applies any pending model/effort/permission overrides onto an already-loaded
   * Codex runtime using experimental `thread/settings/update`.
   *
   * - `strict: true` (used before `thread/queue/start`, `thread/queue/add`,
   *   mid-turn `updateSessionConfig`, and pre-turn fork permission commits):
   *   fails closed on ANY error (including unsupported CLI) so queued turns
   *   never execute under stale/broader permissions.
   * - `strict: false` (used eagerly inside idle non-fork `updateSessionConfig`):
   *   ignores unsupported-method errors to preserve deferred `turn/start`
   *   behavior on older CLIs, while rethrowing real RPC errors so the caller
   *   rolls back.
   */
  private async applyPendingConfigOverridesToLoadedRuntime(
    runtime: ThreadRuntimeState,
    nativeId: string,
    options: { strict: boolean; explicitPermissionMode?: string },
  ): Promise<void> {
    if (
      !options.explicitPermissionMode &&
      !this.hasRolloutTurnContext(nativeId)
    ) {
      if (this.unguardedForkIds.has(nativeId)) {
        throw new AgentControlError(
          "runtime_unavailable",
          "Forked Codex session is missing its safety sidecar — cannot safely resume",
        );
      }
      await this.loadForkSidecar(nativeId, { fresh: true, strict: true });
    }
    const pendingOverride = this.pendingConfigOverrides.get(nativeId);
    const activeForkSidecar = !this.hasRolloutTurnContext(nativeId)
      ? this.forkSidecars.get(nativeId)
      : undefined;
    const effectiveForkPermMode = activeForkSidecar
      ? (activeForkSidecar.explicitPermissionMode ??
        activeForkSidecar.safePermissionMode)
      : undefined;
    const currentConfig = this.runtimeConfigSnapshots.get(nativeId);
    const uncertainFields = runtime.uncertainSettingsFields;
    const modelUncertain = Boolean(uncertainFields?.has("model"));
    const effortUncertain = Boolean(uncertainFields?.has("effort"));
    const permUncertain = Boolean(uncertainFields?.has("permissionMode"));
    // During an explicit `updateSessionConfig` edit, honor the caller's target
    // permissionMode BEFORE committing the sidecar; on all dispatch paths
    // (`enqueueSessionMessage`, `resumeSessionQueue`), keep the freshly loaded
    // pre-turn fork sidecar authoritative over any stale in-memory override.
    // For fields marked in `uncertainSettingsFields` after an ambiguous mid-turn
    // settings failure, fall back to the last confirmed cached value and bypass
    // equality checks ONLY for those specific fields.
    const targetModel =
      pendingOverride?.model ??
      (modelUncertain ? currentConfig?.model : undefined);
    const targetEffort =
      pendingOverride?.effort ??
      (effortUncertain ? currentConfig?.effort : undefined);
    const explicitTargetPerm =
      options.explicitPermissionMode ??
      effectiveForkPermMode ??
      pendingOverride?.permissionMode;
    const targetPermissionMode =
      explicitTargetPerm ??
      (permUncertain ? currentConfig?.permissionMode : undefined);
    const needsModelUpdate =
      Boolean(targetModel) &&
      (modelUncertain || targetModel !== currentConfig?.model);
    const needsEffortUpdate =
      Boolean(targetEffort) &&
      (effortUncertain || targetEffort !== currentConfig?.effort);
    const forkDisallowsNever =
      Boolean(activeForkSidecar) &&
      targetPermissionMode !== "full-access" &&
      runtime.confirmedApprovalPolicy === "never";
    const needsPermUpdate =
      Boolean(targetPermissionMode) &&
      (permUncertain ||
        forkDisallowsNever ||
        targetPermissionMode !== currentConfig?.permissionMode);
    if (!needsModelUpdate && !needsEffortUpdate && !needsPermUpdate) {
      if (pendingOverride) {
        this.pendingConfigOverrides.delete(nativeId);
      }
      return;
    }

    const params: Record<string, unknown> = {
      threadId: nativeId,
    };
    const attemptedFields: Array<keyof SessionConfig> = [];
    if (needsModelUpdate && targetModel) {
      params.model = targetModel;
      attemptedFields.push("model");
    }
    if (needsEffortUpdate && targetEffort) {
      params.effort = targetEffort;
      attemptedFields.push("effort");
    }
    let appliedApprovalPolicy: string | undefined;
    const preserveConfirmedApproval =
      !forkDisallowsNever &&
      !options.explicitPermissionMode &&
      !pendingOverride?.permissionMode &&
      (!explicitTargetPerm || permUncertain);
    if (needsPermUpdate && targetPermissionMode) {
      const turnPerm = codexPermissionModeToTurnOverrides(
        targetPermissionMode,
        {
          confirmedApprovalPolicy: preserveConfirmedApproval
            ? runtime.confirmedApprovalPolicy
            : undefined,
        },
      );
      if (turnPerm) {
        params.approvalPolicy = turnPerm.approvalPolicy;
        params.sandboxPolicy = turnPerm.sandboxPolicy;
        appliedApprovalPolicy = turnPerm.approvalPolicy;
        attemptedFields.push("permissionMode");
      }
    }

    try {
      await runtime.client.request("thread/settings/update", params);
    } catch (error) {
      if (!options.strict && isQueueUnsupportedError(error)) {
        return;
      }
      if (isQueueUnsupportedError(error)) {
        throw new AgentControlError(
          "unsupported",
          "Installed Codex CLI does not support updating settings on a loaded thread before starting queued messages (thread/settings/update).",
        );
      }
      const translated = this.translateRpcError(error);
      const isAmbiguous =
        !(error instanceof AgentControlError) ||
        translated.code === "runtime_unavailable" ||
        translated.code === "endpoint_outcome_unknown" ||
        Boolean(translated.uncertainDispatch);
      if (
        isAmbiguous &&
        (runtime.status === "running" ||
          Boolean(runtime.activeTurnId) ||
          this.hasActiveManagedBackgroundWork(nativeId)) &&
        attemptedFields.length > 0
      ) {
        const set =
          runtime.uncertainSettingsFields ?? new Set<keyof SessionConfig>();
        for (const field of attemptedFields) {
          set.add(field);
        }
        runtime.uncertainSettingsFields = set;
      }
      throw translated;
    }

    if (appliedApprovalPolicy) {
      runtime.confirmedApprovalPolicy = appliedApprovalPolicy;
    }

    if (runtime.uncertainSettingsFields) {
      for (const field of attemptedFields) {
        runtime.uncertainSettingsFields.delete(field);
      }
      if (runtime.uncertainSettingsFields.size === 0) {
        runtime.uncertainSettingsFields = undefined;
      }
    }
    const applied = mergeConfigValues(
      {
        ...(needsModelUpdate && targetModel ? { model: targetModel } : {}),
        ...(needsEffortUpdate && targetEffort ? { effort: targetEffort } : {}),
      },
      needsPermUpdate && targetPermissionMode
        ? { permissionMode: targetPermissionMode }
        : undefined,
    );
    if (applied) {
      this.runtimeConfigSnapshots.set(
        nativeId,
        mergeConfigValues(this.runtimeConfigSnapshots.get(nativeId), applied) ??
          applied,
      );
      if (runtime.mode === "managed") {
        runtime.unpersistedSettings =
          mergeConfigValues(runtime.unpersistedSettings, applied) ?? applied;
      }
    }
    if (
      pendingOverride &&
      this.pendingConfigOverrides.get(nativeId) === pendingOverride
    ) {
      this.pendingConfigOverrides.delete(nativeId);
    }
  }

  private async fetchAllCodexQueuedItemsWithRaw(
    client: CodexAppServerClient,
    nativeId: string,
  ): Promise<{
    items: QueuedMessageItem[];
    rawById: Map<string, Record<string, unknown>>;
    byClientMessageId: Map<
      string,
      { item: QueuedMessageItem; raw: Record<string, unknown> }
    >;
  }> {
    const rawItems: QueuedMessageItem[] = [];
    const rawById = new Map<string, Record<string, unknown>>();
    const byClientMessageId = new Map<
      string,
      { item: QueuedMessageItem; raw: Record<string, unknown> }
    >();
    let cursor: string | undefined;
    for (let page = 0; page < CODEX_QUEUE_MAX_PAGES; page++) {
      const params: Record<string, unknown> = {
        threadId: nativeId,
        limit: CODEX_QUEUE_PAGE_LIMIT,
        ...(cursor ? { cursor } : {}),
      };
      const res = asRecord(await client.request("thread/queue/list", params));
      const data = Array.isArray(res?.data) ? res.data : [];
      for (const raw of data) {
        const parsed = parseCodexQueuedMessageItem(raw);
        if (parsed) {
          rawItems.push(parsed);
          const rawRec = asRecord(raw);
          if (rawRec) {
            rawById.set(parsed.id, rawRec);
            const clientMessageId = extractCodexQueuedClientMessageId(rawRec);
            if (clientMessageId && !byClientMessageId.has(clientMessageId)) {
              byClientMessageId.set(clientMessageId, {
                item: parsed,
                raw: rawRec,
              });
            }
          }
        }
      }
      const nextCursor = asString(res?.nextCursor);
      if (!nextCursor || nextCursor === cursor) {
        break;
      }
      cursor = nextCursor;
    }
    return {
      items: enforceCodexQueueDisplayBudget(rawItems),
      rawById,
      byClientMessageId,
    };
  }

  private async fetchAllCodexQueuedItems(
    client: CodexAppServerClient,
    nativeId: string,
  ): Promise<QueuedMessageItem[]> {
    const { items } = await this.fetchAllCodexQueuedItemsWithRaw(
      client,
      nativeId,
    );
    return items;
  }

  private async reconcileCodexEnqueueClientRequestId(
    client: CodexAppServerClient,
    nativeId: string,
    clientRequestId: string,
    text: string,
  ): Promise<EnqueueSessionMessageResult | undefined> {
    const listed = await this.fetchAllCodexQueuedItemsWithRaw(client, nativeId);
    const queued = listed.byClientMessageId.get(clientRequestId);
    if (queued) {
      if (!matchesCodexReply(queued.raw.input, text)) {
        throw new AgentControlError(
          "idempotency_conflict",
          "clientRequestId was already used with a different queued message",
        );
      }
      const boundedItem =
        listed.items.find((i) => i.id === queued.item.id) ?? queued.item;
      const session = await this.getSession(nativeId);
      const queue = this.buildCodexQueueSnapshot(
        nativeId,
        listed.items,
        session,
      );
      return { item: boundedItem, queue, deduplicated: true };
    }

    // If Codex already drained the queued message into a turn right after add,
    // check recent turns by `clientId` before issuing another `thread/queue/add`.
    // Only ignore explicit unsupported-method errors; fail closed with
    // `uncertainDispatch: true` on transport/transient failures so an uncertain
    // retry cannot silently execute a duplicate submission.
    try {
      const turns = asRecord(
        await client.request("thread/turns/list", {
          threadId: nativeId,
          limit: 5,
          sortDirection: "desc",
          itemsView: "full",
        }),
      );
      const data = Array.isArray(turns?.data) ? turns.data : [];
      for (const turn of data) {
        const turnRec = asRecord(turn);
        const turnItems = Array.isArray(turnRec?.items) ? turnRec.items : [];
        for (const entry of turnItems) {
          const itemRec = asRecord(entry);
          if (
            itemRec?.type === "userMessage" &&
            asString(itemRec.clientId) === clientRequestId
          ) {
            if (!matchesCodexReply(itemRec.content, text)) {
              throw new AgentControlError(
                "idempotency_conflict",
                "clientRequestId was already used with a different queued message",
              );
            }
            const nowIso = new Date(this.now()).toISOString();
            const session = await this.getSession(nativeId);
            const queue = this.buildCodexQueueSnapshot(
              nativeId,
              listed.items,
              session,
            );
            return {
              item: {
                id: asString(itemRec.id) ?? clientRequestId,
                text,
                status: "queued",
                createdAt: nowIso,
                updatedAt: nowIso,
                editable: true,
              },
              queue,
              deduplicated: true,
            };
          }
        }
      }
    } catch (error) {
      if (error instanceof AgentControlError) {
        throw error;
      }
      if (!isQueueUnsupportedError(error)) {
        throw new AgentControlError(
          "runtime_unavailable",
          `Could not verify whether queued message ${clientRequestId} was already delivered: ${error instanceof Error ? error.message : String(error)}`,
          { uncertainDispatch: true },
        );
      }
    }

    return undefined;
  }

  private buildCodexQueueSnapshot(
    nativeId: string,
    items: QueuedMessageItem[],
    session: UnifiedSession | undefined,
    options?: { bumpRevision?: boolean; error?: string },
  ): SessionQueueSnapshot {
    const revision = options?.bumpRevision
      ? this.nextQueueRevision(nativeId)
      : (this.queueRevisions.get(nativeId) ?? this.nextQueueRevision(nativeId));
    const runtime = this.runtimes.get(nativeId);
    const hasOpenRuntime = Boolean(runtime?.client.isOpen);
    const isRunning =
      (hasOpenRuntime &&
        (runtime!.status === "running" || Boolean(runtime!.activeTurnId))) ||
      session?.status === "running" ||
      session?.status === "waiting_approval" ||
      session?.status === "waiting_question";
    const lock = this.lockStates.get(nativeId);
    const crossOs = this.isCrossOsHomeCached();
    const supported = this.queueRpcSupported !== false;
    const canWrite =
      supported &&
      !crossOs &&
      this.cliAvailable !== false &&
      lock?.state !== "busy";

    let paused = false;
    let pauseReason: QueuePauseReason | undefined;
    if (items.length > 0 && !isRunning) {
      if (!hasOpenRuntime) {
        paused = true;
        pauseReason = "native_resumes_on_load";
      } else if (this.interruptedQueueThreads.has(nativeId)) {
        paused = true;
        pauseReason = "interrupted";
      }
    }

    const canResume = canWrite && items.length > 0 && !isRunning;
    // Codex native `thread/queue/add` requires an already-loaded thread runtime
    // (or running turn) so adding to a cold thread never silently auto-runs old items.
    const canEnqueue = canWrite && (hasOpenRuntime || isRunning);

    return {
      sessionId: makeSessionId("codex", nativeId),
      backend: "native",
      generation: this.queueGeneration,
      revision,
      items,
      paused,
      ...(pauseReason ? { pauseReason } : {}),
      canResume,
      writable: canWrite,
      canEnqueue,
      ...(options?.error ? { error: options.error } : {}),
    };
  }

  private scheduleQueueStateRefresh(
    nativeId: string,
    options?: { onlyIfViewed?: boolean },
  ): void {
    if (this.disposed || !this.onQueueStateChangedCb) {
      return;
    }
    if (options?.onlyIfViewed && !this.viewedNativeIds.has(nativeId)) {
      return;
    }
    const existing = this.queueChangedTimers.get(nativeId);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      this.queueChangedTimers.delete(nativeId);
      if (this.disposed) {
        return;
      }
      if (options?.onlyIfViewed && !this.viewedNativeIds.has(nativeId)) {
        return;
      }
      void this.serializeQueueOp(nativeId, async () => {
        if (this.disposed) {
          return;
        }
        if (options?.onlyIfViewed && !this.viewedNativeIds.has(nativeId)) {
          return;
        }
        const snapshot = await this.getSessionQueueUnlocked(nativeId, {
          bumpRevision: true,
        });
        this.onQueueStateChangedCb?.(nativeId, snapshot);
      }).catch((error) => {
        logger.debug(
          `Codex queue refresh after thread/queue/changed failed for ${nativeId}:`,
          error,
        );
      });
    }, CODEX_QUEUE_CHANGED_DEBOUNCE_MS);
    timer.unref();
    this.queueChangedTimers.set(nativeId, timer);
  }

  private async ensureCodexQueueReady(nativeId: string): Promise<void> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Codex driver has been disposed",
      );
    }
    if (!isSafeNativeId(nativeId)) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    if (await this.isCrossOsHomeCanonical()) {
      throw new AgentControlError("unsupported", CROSS_OS_REASON);
    }
    const available = await this.ensureCliAvailable();
    if (!available) {
      throw new AgentControlError("runtime_unavailable", CLI_MISSING_REASON);
    }
    if (this.queueRpcSupported === false) {
      throw new AgentControlError(
        "unsupported",
        "Installed Codex CLI does not support native message queues (thread/queue/*).",
      );
    }
    const lock = this.lockStates.get(nativeId);
    if (lock?.state === "busy") {
      throw new AgentControlError(
        "session_busy",
        lock.reason ?? BUSY_LOCK_REASON,
      );
    }
  }

  async getSessionQueue(
    nativeId: string,
    options?: { bumpRevision?: boolean },
  ): Promise<SessionQueueSnapshot> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Codex driver has been disposed",
      );
    }
    if (!isSafeNativeId(nativeId)) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    return this.serializeQueueOp(nativeId, () =>
      this.getSessionQueueUnlocked(nativeId, options),
    );
  }

  private async getSessionQueueUnlocked(
    nativeId: string,
    options?: { bumpRevision?: boolean },
  ): Promise<SessionQueueSnapshot> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Codex driver has been disposed",
      );
    }
    if (!isSafeNativeId(nativeId)) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    const session = await this.getSession(nativeId);
    if (!session) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    if (
      (await this.isCrossOsHomeCanonical()) ||
      !(await this.ensureCliAvailable()) ||
      this.queueRpcSupported === false
    ) {
      return this.buildCodexQueueSnapshot(nativeId, [], session, {
        bumpRevision: options?.bumpRevision,
      });
    }

    try {
      const { client } = await this.getQueueRpcClient(nativeId);
      const items = await this.fetchAllCodexQueuedItems(client, nativeId);
      if (this.queueRpcSupported === undefined) {
        this.queueRpcSupported = true;
      }
      return this.buildCodexQueueSnapshot(nativeId, items, session, {
        bumpRevision: options?.bumpRevision,
      });
    } catch (error) {
      if (isQueueUnsupportedError(error)) {
        this.latchQueueUnsupported(nativeId);
        return this.buildCodexQueueSnapshot(nativeId, [], session, {
          bumpRevision: options?.bumpRevision,
        });
      }
      if (isCodexThreadNotFoundError(error, nativeId)) {
        return this.buildCodexQueueSnapshot(nativeId, [], session, {
          bumpRevision: options?.bumpRevision,
        });
      }
      throw this.translateCodexQueueError(error, nativeId);
    }
  }

  async enqueueSessionMessage(
    nativeId: string,
    input: EnqueueSessionMessageInput,
  ): Promise<EnqueueSessionMessageResult> {
    // Capture in-flight config updates synchronously BEFORE any await so a
    // concurrent permission downgrade cannot race `thread/queue/add`.
    const pendingConfigsOnEntry = Array.from(
      this.activeConfigUpdates.get(nativeId) ?? [],
    );
    await this.ensureCodexQueueReady(nativeId);
    const text = input.text.trim();
    if (!text) {
      throw new AgentControlError(
        "unsupported",
        "Message text cannot be empty",
      );
    }

    await this.awaitPendingConfigUpdates(
      nativeId,
      pendingConfigsOnEntry,
      "queueing",
    );
    return this.serializeQueueOp(nativeId, async () => {
      // Capture any config updates started while waiting for `queueChains`
      // before any await inside the callback, then re-await them right before
      // reserving send admission so an in-flight permission downgrade cannot
      // slip past `sendAdmissions` and suspend before publishing its override.
      const pendingConfigsInQueue = Array.from(
        this.activeConfigUpdates.get(nativeId) ?? [],
      );
      await this.ensureCodexQueueReady(nativeId);
      await this.awaitPendingConfigUpdates(
        nativeId,
        pendingConfigsInQueue,
        "queueing",
      );
      const releaseAdmission = this.reserveSendAdmission(nativeId);
      let runtime: ThreadRuntimeState | undefined;
      try {
        // Native `thread/queue/add` requires an already-loaded runtime (or attaching
        // to a thread already loaded in the shared daemon). Cold threads must use
        // normal Send or Start next rather than implicitly waking persisted queues.
        runtime = this.runtimes.get(nativeId);
        if (!runtime || !runtime.client.isOpen) {
          const inflight = this.pendingRuntimes.get(nativeId);
          if (inflight) {
            runtime = await inflight.promise.catch(() => undefined);
          }
        }
        if (!runtime || !runtime.client.isOpen) {
          runtime = await this.tryAttachDaemonThreadIfSafe(nativeId);
        }
        if (!runtime || !runtime.client.isOpen) {
          throw new AgentControlError(
            "queue_conflict",
            "Cannot queue a message while this Codex session is not loaded. Send normally or click Start next to resume existing queued items.",
          );
        }

        // Disarm the managed idle-release timer while settings application,
        // retry reconciliation, and `thread/queue/add` are in flight so the
        // client cannot be closed out from under an active enqueue admission.
        this.clearIdleTimer(runtime);

        // Adding to an idle loaded thread triggers immediate turn execution via
        // Codex's `wake_if_loaded`. Apply any pending config/permission overrides
        // strictly BEFORE `thread/queue/add` (fail closed on error).
        await this.applyPendingConfigOverridesToLoadedRuntime(
          runtime,
          nativeId,
          {
            strict: true,
          },
        );

        const clientUserMessageId =
          input.clientRequestId?.trim() || randomUUID();

        try {
          // Reconcile retries against Codex's persisted queue & recent turns so a
          // retry after a cache miss or post-add list error never enqueues twice.
          if (input.clientRequestId?.trim()) {
            const reconciled = await this.reconcileCodexEnqueueClientRequestId(
              runtime.client,
              nativeId,
              clientUserMessageId,
              text,
            );
            if (reconciled) {
              return reconciled;
            }
          }

          const res = asRecord(
            await runtime.client.request("thread/queue/add", {
              threadId: nativeId,
              clientUserMessageId,
              input: [{ type: "text", text, text_elements: [] }],
            }),
          );
          if (this.queueRpcSupported === undefined) {
            this.queueRpcSupported = true;
          }
          const rawItem =
            res?.queuedSubmission ?? res?.message ?? res?.item ?? res;
          const addedItem = parseCodexQueuedMessageItem(rawItem);
          if (!addedItem) {
            throw new AgentControlError(
              "runtime_unavailable",
              "Codex returned an invalid response to thread/queue/add (missing queuedSubmission.id).",
            );
          }

          let items: QueuedMessageItem[];
          try {
            items = await this.fetchAllCodexQueuedItems(
              runtime.client,
              nativeId,
            );
          } catch (listErr) {
            // `thread/queue/add` already committed in Codex; return the confirmed
            // item with a fallback snapshot and trigger an async refresh rather
            // than surfacing a failure that would drop idempotency tracking.
            logger.debug(
              `Post-add thread/queue/list failed for ${nativeId}; scheduling refresh:`,
              listErr,
            );
            items = enforceCodexQueueDisplayBudget([addedItem]);
            this.scheduleQueueStateRefresh(nativeId);
          }
          const session = await this.getSession(nativeId);
          const queue = this.buildCodexQueueSnapshot(nativeId, items, session, {
            bumpRevision: true,
          });
          this.onQueueStateChangedCb?.(nativeId, queue);
          const boundedAdded =
            items.find((i) => i.id === addedItem.id) ??
            enforceCodexQueueDisplayBudget([addedItem])[0];
          return { item: boundedAdded, queue };
        } catch (error) {
          throw this.translateCodexQueueError(error, nativeId);
        }
      } finally {
        if (
          runtime &&
          this.runtimes.get(nativeId) === runtime &&
          runtime.status !== "running" &&
          !runtime.activeTurnId &&
          this.getPendingInteractions(nativeId).length === 0
        ) {
          this.scheduleIdleRelease(runtime);
        }
        releaseAdmission();
      }
    });
  }

  async updateSessionQueueItem(
    nativeId: string,
    itemId: string,
    text: string,
  ): Promise<UpdateSessionQueueItemResult> {
    await this.ensureCodexQueueReady(nativeId);
    const trimmed = text.trim();
    if (!trimmed) {
      throw new AgentControlError(
        "unsupported",
        "Message text cannot be empty",
      );
    }
    return this.serializeQueueOp(nativeId, async () => {
      await this.ensureCodexQueueReady(nativeId);
      try {
        const { client } = await this.getQueueRpcClient(nativeId);
        // Verify the target item is plain-text editable before overwriting it.
        const before = await this.fetchAllCodexQueuedItems(client, nativeId);
        const existing = before.find((i) => i.id === itemId);
        if (!existing) {
          throw new AgentControlError(
            "queue_item_not_found",
            "Queued message not found",
          );
        }
        if (!existing.editable) {
          throw new AgentControlError(
            "queue_conflict",
            "This queued message contains attachments, structured mentions, or was truncated for display and cannot be edited in Podium.",
          );
        }

        const res = asRecord(
          await client.request("thread/queue/update", {
            threadId: nativeId,
            queuedSubmissionId: itemId,
            input: [{ type: "text", text: trimmed, text_elements: [] }],
          }),
        );
        const updatedItem = parseCodexQueuedMessageItem(
          res?.queuedSubmission ?? res?.message ?? res?.item ?? res,
        ) ?? {
          ...existing,
          text: trimmed,
          updatedAt: new Date(this.now()).toISOString(),
        };
        const items = await this.fetchAllCodexQueuedItems(client, nativeId);
        const session = await this.getSession(nativeId);
        const queue = this.buildCodexQueueSnapshot(nativeId, items, session, {
          bumpRevision: true,
        });
        this.onQueueStateChangedCb?.(nativeId, queue);
        return { item: updatedItem, queue };
      } catch (error) {
        throw this.translateCodexQueueError(error, nativeId);
      }
    });
  }

  async deleteSessionQueueItem(
    nativeId: string,
    itemId: string,
  ): Promise<SessionQueueSnapshot> {
    await this.ensureCodexQueueReady(nativeId);
    return this.serializeQueueOp(nativeId, async () => {
      await this.ensureCodexQueueReady(nativeId);
      try {
        const { client } = await this.getQueueRpcClient(nativeId);
        const res = asRecord(
          await client.request("thread/queue/delete", {
            threadId: nativeId,
            queuedSubmissionId: itemId,
          }),
        );
        if (res && typeof res.deleted === "boolean" && !res.deleted) {
          throw new AgentControlError(
            "queue_item_not_found",
            "Queued message not found",
          );
        }
        const items = await this.fetchAllCodexQueuedItems(client, nativeId);
        const session = await this.getSession(nativeId);
        const queue = this.buildCodexQueueSnapshot(nativeId, items, session, {
          bumpRevision: true,
        });
        this.onQueueStateChangedCb?.(nativeId, queue);
        return queue;
      } catch (error) {
        throw this.translateCodexQueueError(error, nativeId);
      }
    });
  }

  async reorderSessionQueue(
    nativeId: string,
    itemIds: string[],
  ): Promise<SessionQueueSnapshot> {
    await this.ensureCodexQueueReady(nativeId);
    return this.serializeQueueOp(nativeId, async () => {
      await this.ensureCodexQueueReady(nativeId);
      try {
        const { client } = await this.getQueueRpcClient(nativeId);
        await client.request("thread/queue/reorder", {
          threadId: nativeId,
          queuedSubmissionIds: itemIds,
        });
        const items = await this.fetchAllCodexQueuedItems(client, nativeId);
        const session = await this.getSession(nativeId);
        const queue = this.buildCodexQueueSnapshot(nativeId, items, session, {
          bumpRevision: true,
        });
        this.onQueueStateChangedCb?.(nativeId, queue);
        return queue;
      } catch (error) {
        throw this.translateCodexQueueError(error, nativeId);
      }
    });
  }

  async resumeSessionQueue(
    nativeId: string,
    _input?: ResumeSessionQueueInput,
  ): Promise<SessionQueueSnapshot> {
    // Capture in-flight config updates synchronously BEFORE any await so a
    // concurrent permission downgrade settles before the queued turn starts.
    const pendingConfigsOnEntry = Array.from(
      this.activeConfigUpdates.get(nativeId) ?? [],
    );
    await this.ensureCodexQueueReady(nativeId);
    await this.awaitPendingConfigUpdates(
      nativeId,
      pendingConfigsOnEntry,
      "queue start",
    );
    // Fail closed if another `resumeSessionQueue` is already in flight so two
    // overlapping Start next calls cannot clear the shared guard early and let
    // a normal Send race `thread/queue/start`.
    if (this.inFlightQueueStarts.has(nativeId)) {
      throw new AgentControlError(
        "queue_conflict",
        "This Codex session is already starting a queued message.",
      );
    }
    const releaseAdmission = this.reserveSendAdmission(nativeId);
    this.inFlightQueueStarts.add(nativeId);
    let runtime: ThreadRuntimeState | undefined;
    try {
      return await this.serializeQueueOp(nativeId, async () => {
        await this.ensureCodexQueueReady(nativeId);
        const wasCold = !this.runtimes.get(nativeId)?.client.isOpen;
        let coldOriginalHead:
          { id: string; text: string; clientMessageId?: string } | undefined;
        if (wasCold) {
          try {
            const { client: preClient } =
              await this.getQueueRpcClient(nativeId);
            const preList = asRecord(
              await preClient.request("thread/queue/list", {
                threadId: nativeId,
                limit: 1,
              }),
            );
            const preData = Array.isArray(preList?.data) ? preList.data : [];
            const firstRaw = asRecord(preData[0]);
            const parsedHead = firstRaw
              ? parseCodexQueuedMessageItem(firstRaw)
              : undefined;
            if (parsedHead && firstRaw) {
              coldOriginalHead = {
                id: parsedHead.id,
                text: parsedHead.text,
                clientMessageId: extractCodexQueuedClientMessageId(firstRaw),
              };
            }
          } catch {
            // Best-effort pre-resume probe; `thread/resume` + `thread/queue/start` remain authoritative.
          }
        }
        runtime = await this.ensureThreadRuntime(nativeId, {
          skipColdQueueCheck: true,
        });

        // Disarm the managed idle-release timer BEFORE applying pending config
        // overrides or calling `thread/queue/start` so an already-loaded idle
        // runtime cannot be closed mid-RPC.
        this.clearIdleTimer(runtime);

        // If cold managed `thread/resume` did NOT confirm all requested
        // overrides (including a pre-turn fork sidecar restriction), remember
        // that before `applyPendingConfigOverridesToLoadedRuntime` consumes
        // `pendingConfigOverrides`. If the CLI already auto-started (or
        // consumed) the queued head during `thread/resume`, the head ran under
        // stale settings before Podium's follow-up `thread/settings/update`
        // arrived, so we still reconcile runtime/turn state (keeping Stop
        // working and preserving 409 `queue_conflict` if the head was deleted)
        // and then fail closed instead of reporting a clean start.
        const coldHadUnconfirmedOverridesAfterResume =
          wasCold &&
          runtime.mode === "managed" &&
          Boolean(runtime.unconfirmedResumeOverrides);
        runtime.unconfirmedResumeOverrides = undefined;
        const coldAutoStartedUnconfirmed =
          coldHadUnconfirmedOverridesAfterResume &&
          runtime.status === "running";

        const activeRuntime = runtime;
        const findColdOriginalHeadInRecentTurns = async (): Promise<{
          matched: boolean;
          inProgressTurnId?: string;
        }> => {
          if (!coldOriginalHead) {
            return { matched: false };
          }
          const turns = asRecord(
            await activeRuntime.client.request("thread/turns/list", {
              threadId: nativeId,
              limit: 5,
              sortDirection: "desc",
              itemsView: "full",
            }),
          );
          const turnData = Array.isArray(turns?.data) ? turns.data : [];
          for (const turn of turnData) {
            const turnRec = asRecord(turn);
            const turnItems = Array.isArray(turnRec?.items)
              ? turnRec.items
              : [];
            for (const entry of turnItems) {
              const itemRec = asRecord(entry);
              if (itemRec?.type !== "userMessage") {
                continue;
              }
              // When `clientMessageId` is known, require an exact `clientId`
              // match (never fall back to text matching, which could match
              // an unrelated older prompt with identical text like "continue").
              const matchedHead = coldOriginalHead.clientMessageId
                ? asString(itemRec.clientId) ===
                  coldOriginalHead.clientMessageId
                : matchesCodexReply(itemRec.content, coldOriginalHead.text);
              if (matchedHead) {
                const status = asString(turnRec?.status);
                const inProgressTurnId =
                  status === "inProgress" || status === "in_progress"
                    ? asString(turnRec?.id)
                    : undefined;
                return { matched: true, inProgressTurnId };
              }
            }
          }
          return { matched: false };
        };
        const reconcileColdActiveTurnBestEffort = async (): Promise<void> => {
          let observedTurnId = activeRuntime.activeTurnId;
          try {
            const latestTurn = await this.inspectLatestTurn(
              activeRuntime.client,
              nativeId,
            );
            if (latestTurn.kind === "in_progress") {
              activeRuntime.status = "running";
              activeRuntime.activeTurnId = latestTurn.turnId;
              observedTurnId = latestTurn.turnId;
              this.interruptedQueueThreads.delete(nativeId);
            }
          } catch {
            // Best-effort turnId capture so Stop remains available.
          }
          if (!observedTurnId && coldOriginalHead) {
            try {
              const found = await findColdOriginalHeadInRecentTurns();
              if (found.matched) {
                this.interruptedQueueThreads.delete(nativeId);
                if (found.inProgressTurnId) {
                  activeRuntime.status = "running";
                  activeRuntime.activeTurnId = found.inProgressTurnId;
                }
              }
            } catch {
              // Best-effort fallback when settings correction fails.
            }
          }
          try {
            const remaining = await this.fetchAllCodexQueuedItems(
              activeRuntime.client,
              nativeId,
            );
            const session = await this.getSession(nativeId);
            const snapshot = this.buildCodexQueueSnapshot(
              nativeId,
              remaining,
              session,
              { bumpRevision: true },
            );
            this.onQueueStateChangedCb?.(nativeId, snapshot);
          } catch {
            this.scheduleQueueStateRefresh(nativeId);
          }
          void this.emitSessionUpdateForThread(nativeId);
        };

        // Apply any pending config/permission overrides strictly BEFORE starting
        // the next queued item (critical for daemon-attached threads where
        // `thread/resume` ignores permission/config overrides). If settings
        // correction fails after a cold `thread/resume`, still reconcile any
        // auto-started active turn and publish updated queue/session state so
        // Stop remains available before rethrowing the settings failure.
        try {
          await this.applyPendingConfigOverridesToLoadedRuntime(
            runtime,
            nativeId,
            {
              strict: true,
            },
          );
        } catch (settingsError) {
          if (wasCold && runtime.client.isOpen) {
            void this.ensureActiveTail(nativeId);
            await reconcileColdActiveTurnBestEffort();
          }
          throw settingsError;
        }

        void this.ensureActiveTail(nativeId);

        const refreshQueueAndThrowAutoStartWarning = async (
          skipTurnProbe = false,
        ): Promise<never> => {
          if (!skipTurnProbe && !activeRuntime.activeTurnId) {
            try {
              const latestTurn = await this.inspectLatestTurn(
                activeRuntime.client,
                nativeId,
              );
              if (latestTurn.kind === "in_progress") {
                activeRuntime.status = "running";
                activeRuntime.activeTurnId = latestTurn.turnId;
              }
            } catch {
              // Best-effort turnId capture so Stop remains available.
            }
          }
          try {
            const remaining = await this.fetchAllCodexQueuedItems(
              activeRuntime.client,
              nativeId,
            );
            const session = await this.getSession(nativeId);
            const snapshot = this.buildCodexQueueSnapshot(
              nativeId,
              remaining,
              session,
              { bumpRevision: true },
            );
            this.onQueueStateChangedCb?.(nativeId, snapshot);
          } catch {
            this.scheduleQueueStateRefresh(nativeId);
          }
          void this.emitSessionUpdateForThread(nativeId);
          throw new AgentControlError(
            "unsupported",
            "Codex CLI auto-started the queued turn during thread/resume before confirming all pending configuration overrides; updated settings will apply to subsequent turns.",
          );
        };

        if (coldAutoStartedUnconfirmed) {
          this.interruptedQueueThreads.delete(nativeId);
          await refreshQueueAndThrowAutoStartWarning();
        }

        try {
          const startRes = asRecord(
            await runtime.client.request("thread/queue/start", {
              threadId: nativeId,
            }),
          );
          const startedTurn = asRecord(startRes?.turn);
          const startedTurnId = asString(startedTurn?.id);
          if (startedTurnId) {
            runtime.status = "running";
            runtime.activeTurnId = startedTurnId;
          }
          this.interruptedQueueThreads.delete(nativeId);
        } catch (error) {
          // Cold `thread/resume` may have already started (and even consumed the
          // sole queued item) right before `thread/queue/start` arrived; confirm
          // whether a turn is now active or the pre-existing head actually ran.
          // Always reconcile runtime state / `409 queue_conflict` first so Stop
          // works and concurrently deleted queues are never misreported, then
          // fail closed if `thread/resume` left requested overrides unconfirmed.
          const canReconcileColdEmpty =
            wasCold &&
            Boolean(coldOriginalHead) &&
            isCodexQueueEmptyStartError(error);
          if (
            wasCold &&
            (isCodexAlreadyActiveQueueStartError(error) ||
              canReconcileColdEmpty)
          ) {
            const latestTurn = await this.inspectLatestTurn(
              runtime.client,
              nativeId,
            );
            if (!canReconcileColdEmpty && latestTurn.kind === "in_progress") {
              this.interruptedQueueThreads.delete(nativeId);
              runtime.status = "running";
              runtime.activeTurnId = latestTurn.turnId;
              if (coldHadUnconfirmedOverridesAfterResume) {
                await refreshQueueAndThrowAutoStartWarning();
              }
            } else {
              let headConfirmedInHistory = !canReconcileColdEmpty;
              let matchedInProgressTurnId: string | undefined;
              if (canReconcileColdEmpty && coldOriginalHead) {
                try {
                  const found = await findColdOriginalHeadInRecentTurns();
                  headConfirmedInHistory = found.matched;
                  matchedInProgressTurnId = found.inProgressTurnId;
                } catch {
                  headConfirmedInHistory = false;
                }
              }
              if (!headConfirmedInHistory) {
                // Queue was cleared/deleted concurrently rather than dispatched;
                // refresh snapshot and surface `409 queue_conflict`.
                try {
                  const remaining = await this.fetchAllCodexQueuedItems(
                    runtime.client,
                    nativeId,
                  );
                  const session = await this.getSession(nativeId);
                  const snapshot = this.buildCodexQueueSnapshot(
                    nativeId,
                    remaining,
                    session,
                    { bumpRevision: true },
                  );
                  this.onQueueStateChangedCb?.(nativeId, snapshot);
                } catch {
                  this.scheduleQueueStateRefresh(nativeId);
                }
                throw this.translateCodexQueueError(error, nativeId);
              }
              this.interruptedQueueThreads.delete(nativeId);
              if (matchedInProgressTurnId) {
                runtime.status = "running";
                runtime.activeTurnId = matchedInProgressTurnId;
              }
              if (coldHadUnconfirmedOverridesAfterResume) {
                await refreshQueueAndThrowAutoStartWarning(true);
              }
              if (!matchedInProgressTurnId) {
                const remaining = await this.fetchAllCodexQueuedItems(
                  runtime.client,
                  nativeId,
                );
                const session = await this.getSession(nativeId);
                const queue = this.buildCodexQueueSnapshot(
                  nativeId,
                  remaining,
                  session,
                  { bumpRevision: true },
                );
                this.onQueueStateChangedCb?.(nativeId, queue);
                void this.emitSessionUpdateForThread(nativeId);
                return queue;
              }
            }
          } else {
            throw this.translateCodexQueueError(error, nativeId);
          }
        }

        const items = await this.fetchAllCodexQueuedItems(
          runtime.client,
          nativeId,
        );
        const session = await this.getSession(nativeId);
        const queue = this.buildCodexQueueSnapshot(nativeId, items, session, {
          bumpRevision: true,
        });
        this.onQueueStateChangedCb?.(nativeId, queue);
        void this.emitSessionUpdateForThread(nativeId);
        return queue;
      });
    } finally {
      this.inFlightQueueStarts.delete(nativeId);
      if (
        runtime &&
        this.runtimes.get(nativeId) === runtime &&
        runtime.status !== "running" &&
        !runtime.activeTurnId &&
        this.getPendingInteractions(nativeId).length === 0
      ) {
        this.scheduleIdleRelease(runtime);
      }
      releaseAdmission();
    }
  }

  async clearSessionQueue(nativeId: string): Promise<SessionQueueSnapshot> {
    await this.ensureCodexQueueReady(nativeId);
    return this.serializeQueueOp(nativeId, async () => {
      await this.ensureCodexQueueReady(nativeId);
      try {
        const { client } = await this.getQueueRpcClient(nativeId);
        const current = await this.fetchAllCodexQueuedItems(client, nativeId);
        for (const item of current) {
          try {
            await client.request("thread/queue/delete", {
              threadId: nativeId,
              queuedSubmissionId: item.id,
            });
          } catch (err) {
            if (!isCodexQueueItemNotFoundError(err)) {
              throw err;
            }
          }
        }
        const remaining = await this.fetchAllCodexQueuedItems(client, nativeId);
        const session = await this.getSession(nativeId);
        const queue = this.buildCodexQueueSnapshot(
          nativeId,
          remaining,
          session,
          {
            bumpRevision: true,
          },
        );
        this.onQueueStateChangedCb?.(nativeId, queue);
        return queue;
      } catch (error) {
        throw this.translateCodexQueueError(error, nativeId);
      }
    });
  }

  async renameSession(
    nativeId: string,
    title: string,
  ): Promise<UnifiedSession> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Codex driver has been disposed",
      );
    }
    const normalized = normalizeSessionTitle(title);
    if (!normalized) {
      throw new AgentControlError(
        "unsupported",
        "Session title cannot be empty",
      );
    }
    if (normalized.length > TITLE_MAX_LENGTH) {
      throw new AgentControlError(
        "unsupported",
        `Session title must be ${TITLE_MAX_LENGTH} characters or fewer`,
      );
    }

    if (await this.isCrossOsHomeCanonical()) {
      throw new AgentControlError("unsupported", CROSS_OS_REASON);
    }

    const available = await this.ensureCliAvailable();
    if (!available) {
      throw new AgentControlError("runtime_unavailable", CLI_MISSING_REASON);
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

  private async performRenameSession(
    nativeId: string,
    title: string,
  ): Promise<UnifiedSession> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Codex driver has been disposed",
      );
    }

    const filePath = await this.resolveFilePath(nativeId);
    if (!filePath) {
      throw new AgentControlError("session_not_found", "Session not found");
    }

    // Reuse an in-flight runtime acquisition if `sendMessage` is already starting
    // a client for this thread instead of spawning a duplicate app-server.
    let existingRuntime = this.runtimes.get(nativeId);
    if (!existingRuntime || !existingRuntime.client.isOpen) {
      const inflight = this.pendingRuntimes.get(nativeId);
      if (inflight) {
        existingRuntime = await inflight.promise.catch(() => undefined);
      }
    }

    const codexHome = this.getCodexHome();
    let client: CodexAppServerClient | undefined;
    let ephemeralClient: CodexAppServerClient | undefined;

    if (existingRuntime?.client.isOpen) {
      client = existingRuntime.client;
    } else if (this.daemonClient?.isOpen) {
      client = this.daemonClient;
    } else if (await this.checkDaemonSocketFn(codexHome)) {
      client = await this.ensureDaemonClient(codexHome);
    }

    if (!client) {
      if (this.disposed) {
        throw new AgentControlError(
          "runtime_unavailable",
          "Codex driver has been disposed",
        );
      }
      ephemeralClient = this.createClientFn({
        mode: "managed",
        codexHome,
        codexCommand: this.codexCommand,
      });
      this.ephemeralClients.add(ephemeralClient);
      try {
        await ephemeralClient.connect();
      } catch (error) {
        this.ephemeralClients.delete(ephemeralClient);
        ephemeralClient.close();
        throw new AgentControlError(
          "runtime_unavailable",
          error instanceof Error
            ? error.message
            : "Failed to start codex app-server",
        );
      }
      client = ephemeralClient;
    }

    // Refresh the disk baseline before calling `thread/name/set` so post-RPC
    // comparison sees the actual pre-RPC entry for this thread.
    await this.refreshSessionIndex();
    const preDiskTitle = this.sessionIndexCache?.names.get(nativeId);

    // Wait for `thread/name/set` to verify whether the lock is still held; only
    // clear any previously cached `busy` state once the RPC actually succeeds.
    try {
      if (this.disposed) {
        throw new AgentControlError(
          "runtime_unavailable",
          "Codex driver has been disposed",
        );
      }
      await client.request("thread/name/set", {
        threadId: nativeId,
        name: title,
      });
      this.lockStates.delete(nativeId);
    } catch (error) {
      if (isActiveWriterError(error)) {
        this.lockStates.set(nativeId, {
          state: "busy",
          reason: BUSY_LOCK_REASON,
        });
        void this.emitSessionUpdateForThread(nativeId);
      }
      throw this.translateRpcError(error);
    } finally {
      if (ephemeralClient) {
        this.ephemeralClients.delete(ephemeralClient);
        ephemeralClient.close();
      }
    }

    await this.refreshSessionIndex();
    const postDiskTitle = this.sessionIndexCache?.names.get(nativeId);
    if (postDiskTitle === title) {
      // Disk already reflects the confirmed rename; drop any stale in-memory
      // override from an earlier un-flushed rename (e.g. A -> B -> A).
      this.runtimeTitleOverrides.delete(nativeId);
    } else if (postDiskTitle === preDiskTitle) {
      // Disk still holds the pre-RPC title (async flush hasn't landed yet);
      // hold the confirmed RPC title in memory until disk catches up.
      this.runtimeTitleOverrides.set(nativeId, title);
    }
    this.pendingIndexTitleBroadcasts.delete(nativeId);

    // Build the updated session snapshot without silently polling an active
    // tailer with `emitEvents = false` (which would consume rollout lines and
    // hide them from connected live SSE viewers during a mid-turn rename).
    const active = this.activeTails.get(nativeId);
    let updated: UnifiedSession | undefined;
    if (active?.initialized) {
      updated = this.decorateSession(active.session);
    } else {
      const indexed = await this.indexFileMetadata(filePath);
      updated = indexed ? this.decorateSession(indexed.session) : undefined;
    }
    if (!updated) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    this.publishSessionUpsert(updated);
    return updated;
  }

  private retainClosingGuard(
    nativeId: string,
    client: CodexAppServerClient,
  ): void {
    let guards = this.closingSessionGuards.get(nativeId);
    if (!guards) {
      guards = new Set();
      this.closingSessionGuards.set(nativeId, guards);
    }
    guards.add(client);
    void client
      .waitForExit()
      .catch(() => undefined)
      .finally(() => {
        const current = this.closingSessionGuards.get(nativeId);
        if (!current) {
          return;
        }
        current.delete(client);
        if (current.size === 0) {
          this.closingSessionGuards.delete(nativeId);
          if (!this.disposed) {
            void this.emitSessionUpdateForThread(nativeId);
          }
        }
      });
  }

  private createDeleteClient(home: string): CodexAppServerClient {
    const client = this.createClientFn({
      mode: "managed",
      codexHome: home,
      codexCommand: this.codexCommand,
      experimentalApi: true,
      requestTimeoutMs: CODEX_DELETE_RPC_TIMEOUT_MS,
    });
    this.ephemeralClients.add(client);
    return client;
  }

  private async verifyThreadAbsentForDelete(
    home: string,
    nativeId: string,
  ): Promise<boolean> {
    if (this.disposed) {
      return false;
    }
    const probeClient = this.createDeleteClient(home);
    try {
      try {
        await probeClient.connect();
      } catch {
        // Connection / initialize failure never confirms thread absence.
        return false;
      }
      await probeClient.request("thread/read", { threadId: nativeId });
      // Thread still readable -> not deleted.
      return false;
    } catch (error) {
      if (isUnsupportedMethodError(error)) {
        return false;
      }
      if (isCodexThreadNotFoundError(error, nativeId)) {
        return true;
      }
      return false;
    } finally {
      this.ephemeralClients.delete(probeClient);
      const exited = await probeClient
        .closeAndWait(CODEX_DELETE_CLOSE_TIMEOUT_MS)
        .catch(() => false);
      if (!exited) {
        this.retainClosingGuard(nativeId, probeClient);
      }
    }
  }

  private async finalizeDeletedThread(nativeId: string): Promise<void> {
    this.deleteEpoch += 1;
    this.lastDeletedEpoch.set(nativeId, this.deleteEpoch);
    const nextGen = (this.deleteGeneration.get(nativeId) ?? 0) + 1;
    this.deleteGeneration.set(nativeId, nextGen);

    await this.removeForkSidecar(nativeId);

    this.runtimeTitleOverrides.delete(nativeId);
    this.pendingIndexTitleBroadcasts.delete(nativeId);
    this.lockStates.delete(nativeId);
    this.lastErrorBySession.delete(nativeId);
    this.pendingConfigOverrides.delete(nativeId);
    this.runtimeConfigSnapshots.delete(nativeId);
    this.forkSidecars.delete(nativeId);
    this.forkSidecarMissing.delete(nativeId);
    this.unguardedForkIds.delete(nativeId);
    this.activeTails.delete(nativeId);
    this.pendingActiveTails.delete(nativeId);
    this.taskProjection.delete(nativeId);
    this.clearSessionActivityEmitTimer(nativeId);
    this.lastEmittedActivityBySession.delete(nativeId);
    this.createdSessions.delete(nativeId);
    this.revisedThreads.delete(nativeId);
    this.viewedNativeIds.delete(nativeId);
    const timer = this.reconcileTimers.get(nativeId);
    if (timer) {
      clearTimeout(timer);
      this.reconcileTimers.delete(nativeId);
    }

    const mapped = this.idToPath.get(nativeId);
    if (mapped) {
      this.metaCache.delete(mapped);
      this.idToPath.delete(nativeId);
    }
    for (const [fp, entry] of Array.from(this.metaCache.entries())) {
      if (entry.nativeId === nativeId) {
        this.metaCache.delete(fp);
      }
    }
  }

  private assertCanDeleteThreadState(
    nativeId: string,
    runtimeReleased: boolean,
  ): void {
    const opts = runtimeReleased ? { runtimeReleased: true } : undefined;
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Codex driver has been disposed",
        opts,
      );
    }
    if ((this.closingSessionGuards.get(nativeId)?.size ?? 0) > 0) {
      throw new AgentControlError(
        "session_busy",
        "Codex session process is still shutting down; try again shortly",
        opts,
      );
    }
    if (
      this.pendingRuntimes.has(nativeId) ||
      (this.sendAdmissions.get(nativeId) ?? 0) > 0 ||
      this.inFlightQuestionReplies.has(nativeId) ||
      this.getForegroundPendingInteractions(nativeId).length > 0
    ) {
      throw new AgentControlError(
        "turn_in_progress",
        "Cannot delete a session while a turn or pending request is active",
        opts,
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
        opts,
      );
    }
    const rt = this.runtimes.get(nativeId);
    if (rt) {
      if (rt.mode === "attached") {
        throw new AgentControlError("session_busy", BUSY_LOCK_REASON, opts);
      }
      if (rt.status === "running" || rt.activeTurnId) {
        throw new AgentControlError(
          "turn_in_progress",
          "Cannot delete a session while a turn is running",
          opts,
        );
      }
    }
  }

  private async verifyCodexQueueEmptyForDelete(
    client: CodexAppServerClient,
    nativeId: string,
    opts?: { runtimeReleased?: boolean },
  ): Promise<void> {
    let queueRes: unknown;
    try {
      queueRes = await client.request("thread/queue/list", {
        threadId: nativeId,
        limit: 1,
      });
    } catch (error) {
      if (isQueueUnsupportedError(error)) {
        throw new AgentControlError(
          "unsupported",
          "This Codex CLI version does not support thread/queue/list required for safe deletion. Update Codex CLI to delete sessions.",
          opts,
        );
      }
      if (isCodexThreadNotFoundError(error, nativeId)) {
        throw new AgentControlError(
          "session_not_found",
          "Session not found",
          opts,
        );
      }
      throw new AgentControlError(
        "session_busy",
        "Unable to verify Codex message queue is empty before deletion",
        opts,
      );
    }

    const queueRec = asRecord(queueRes);
    if (
      !queueRec ||
      !Array.isArray(queueRec.data) ||
      queueRec.data.length > 0 ||
      Boolean(queueRec.nextCursor)
    ) {
      throw new AgentControlError(
        "session_busy",
        "Codex has queued messages for this session. Clear the queue or wait for them to finish before deleting.",
        opts,
      );
    }
  }

  async deleteSession(
    nativeId: string,
    options?: DeleteSessionOptions,
  ): Promise<void> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Codex driver has been disposed",
      );
    }
    if (!isCanonicalCodexDeleteId(nativeId)) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    if (await this.isCrossOsHomeCanonical()) {
      throw new AgentControlError("unsupported", CROSS_OS_REASON);
    }
    const available = await this.ensureCliAvailable();
    if (!available) {
      throw new AgentControlError("runtime_unavailable", CLI_MISSING_REASON);
    }

    this.assertCanDeleteThreadState(nativeId, false);

    const codexHome = this.getCodexHome();
    const existingRuntime = this.runtimes.get(nativeId);
    const ownedIdlePid =
      existingRuntime?.mode === "managed"
        ? existingRuntime.client.pid
        : undefined;
    if (this.platform === "darwin") {
      const probe = await this.probeExternalWriterForDeleteFn(
        codexHome,
        nativeId,
        ownedIdlePid !== undefined ? { ignorePid: ownedIdlePid } : undefined,
      ).catch((): CodexWriterProbeResult => ({ status: "unknown" }));
      if (probe.status === "locked") {
        throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
      }
      if (probe.status === "unknown") {
        throw new AgentControlError(
          "session_busy",
          "Unable to verify whether Codex is open in another terminal",
        );
      }
    }

    let runtimeReleased = false;
    this.assertCanDeleteThreadState(nativeId, false);
    const currentRuntime = this.runtimes.get(nativeId);
    if (currentRuntime) {
      if (currentRuntime.mode === "attached") {
        throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
      }
      if (
        currentRuntime.status === "running" ||
        currentRuntime.activeTurnId ||
        this.getForegroundPendingInteractions(nativeId).length > 0
      ) {
        throw new AgentControlError(
          "turn_in_progress",
          "Cannot delete a session while a turn or pending request is active",
        );
      }

      // Actively refresh live background terminals before deciding whether
      // owner confirmation is required or tearing down the managed child.
      const bgPoll = await this.pollCodexBackgroundTerminals(currentRuntime);
      this.assertCanDeleteThreadState(nativeId, false);
      if (this.runtimes.get(nativeId) !== currentRuntime) {
        throw new AgentControlError(
          "session_busy",
          "Codex session state changed during deletion; retry shortly",
        );
      }
      if (bgPoll.status === "error" && !options?.confirmBackgroundStop) {
        throw new AgentControlError(
          "session_busy",
          "Unable to verify whether Codex background commands are running before deletion; retry shortly",
        );
      }

      const hasBackgroundWork =
        this.hasActiveManagedBackgroundWork(nativeId) ||
        bgPoll.status === "error";
      if (hasBackgroundWork && !options?.confirmBackgroundStop) {
        this.scheduleActivitySessionEmit(currentRuntime, { immediate: true });
        throw new AgentControlError(
          "background_tasks_running",
          "This Codex session has active background commands or subagents. Confirm deletion to stop them and delete the session.",
        );
      }

      if (hasBackgroundWork) {
        // Preflight `thread/queue/list` on the live managed client BEFORE
        // stopping background terminals or tearing down the runtime so a paused
        // message queue never kills running tasks and then refuses deletion.
        await this.verifyCodexQueueEmptyForDelete(
          currentRuntime.client,
          nativeId,
        );
        this.assertCanDeleteThreadState(nativeId, false);
        if (this.runtimes.get(nativeId) !== currentRuntime) {
          throw new AgentControlError(
            "session_busy",
            "Codex session state changed during deletion; retry shortly",
          );
        }
        const cleanThreadIds = [
          nativeId,
          ...Array.from(currentRuntime.childThreads.keys()),
        ];
        for (const cleanTargetId of cleanThreadIds) {
          await currentRuntime.client
            .request("thread/backgroundTerminals/clean", {
              threadId: cleanTargetId,
            })
            .catch(() => undefined);
          // Recheck state and runtime identity after each awaited `clean` so a
          // foreground turn or approval arriving mid-RPC is never torn down or orphaned.
          this.assertCanDeleteThreadState(nativeId, false);
          if (this.runtimes.get(nativeId) !== currentRuntime) {
            throw new AgentControlError(
              "session_busy",
              "Codex session state changed during deletion; retry shortly",
            );
          }
        }
      }

      // Unconditionally expire bubbled child interactions belonging to this
      // runtime before `closeAndWait` (which suppresses `onClose`) and before
      // post-close `assertCanDeleteThreadState`.
      this.expireChildPendingInteractionsForClient(
        nativeId,
        currentRuntime.client,
      );

      runtimeReleased = true;
      this.clearIdleTimer(currentRuntime);
      this.clearActivityEmitTimer(currentRuntime);
      currentRuntime.backgroundTasks.clear();
      currentRuntime.childThreads.clear();
      currentRuntime.liveBgTerminals.clear();
      currentRuntime.lastEmittedActivity = undefined;
      this.runtimes.delete(nativeId);
      this.runtimeConfigSnapshots.delete(nativeId);
      this.publishTaskSnapshot(nativeId);
      this.silentClosingClients.add(currentRuntime.client);
      const exited = await currentRuntime.client
        .closeAndWait(CODEX_DELETE_CLOSE_TIMEOUT_MS)
        .catch(() => false);
      if (!exited) {
        this.retainClosingGuard(nativeId, currentRuntime.client);
        throw new AgentControlError(
          "session_busy",
          "Managed Codex runtime did not exit in time for deletion",
          { runtimeReleased: true },
        );
      }
    }

    // Re-verify state and external writer after releasing any idle managed child.
    this.assertCanDeleteThreadState(nativeId, runtimeReleased);
    if (this.platform === "darwin") {
      const probe = await this.probeExternalWriterForDeleteFn(
        codexHome,
        nativeId,
      ).catch((): CodexWriterProbeResult => ({ status: "unknown" }));
      if (probe.status === "locked") {
        throw new AgentControlError(
          "session_busy",
          BUSY_LOCK_REASON,
          runtimeReleased ? { runtimeReleased: true } : undefined,
        );
      }
      if (probe.status === "unknown") {
        throw new AgentControlError(
          "session_busy",
          "Unable to verify whether Codex is open in another terminal",
          runtimeReleased ? { runtimeReleased: true } : undefined,
        );
      }
    }

    const opts = runtimeReleased ? { runtimeReleased: true } : undefined;
    const client = this.createDeleteClient(codexHome);
    let deleteSucceeded = false;
    let deleteDispatched = false;
    let helperClosed = false;

    try {
      try {
        await client.connect();
      } catch (error) {
        throw new AgentControlError(
          "runtime_unavailable",
          error instanceof Error
            ? error.message
            : "Failed to start codex app-server",
          opts,
        );
      }

      if (this.disposed) {
        throw new AgentControlError(
          "runtime_unavailable",
          "Codex driver has been disposed",
          opts,
        );
      }

      // Fail closed unless `thread/queue/list` positively confirms no queued replies.
      await this.verifyCodexQueueEmptyForDelete(client, nativeId, opts);

      deleteDispatched = true;
      await client.request("thread/delete", { threadId: nativeId });
      deleteSucceeded = true;
    } catch (error) {
      if (error instanceof AgentControlError) {
        throw error;
      }
      if (isUnsupportedMethodError(error)) {
        throw new AgentControlError(
          "unsupported",
          "This Codex CLI version does not support native session deletion (thread/delete). Update Codex CLI to delete sessions.",
          opts,
        );
      }
      if (isCodexThreadNotFoundError(error, nativeId)) {
        throw new AgentControlError(
          "session_not_found",
          "Session not found",
          opts,
        );
      }
      if (isCodexDeleteConflictError(error)) {
        if (isActiveWriterError(error)) {
          this.lockStates.set(nativeId, {
            state: "busy",
            reason: BUSY_LOCK_REASON,
          });
        }
        throw new AgentControlError(
          "session_busy",
          error instanceof Error ? error.message : BUSY_LOCK_REASON,
          opts,
        );
      }
      if (deleteDispatched && isCodexUncertainTransportError(error)) {
        this.ephemeralClients.delete(client);
        helperClosed = true;
        const exited = await client
          .closeAndWait(CODEX_DELETE_CLOSE_TIMEOUT_MS)
          .catch(() => false);
        if (!exited) {
          this.retainClosingGuard(nativeId, client);
          throw new AgentControlError(
            "endpoint_outcome_unknown",
            "Codex delete timed out and the helper process is still exiting. Refresh to verify whether the session was deleted.",
            opts,
          );
        }
        const confirmedAbsent = await this.verifyThreadAbsentForDelete(
          codexHome,
          nativeId,
        );
        if (confirmedAbsent) {
          await this.finalizeDeletedThread(nativeId);
          return;
        }
        throw new AgentControlError(
          "endpoint_outcome_unknown",
          "Codex delete timed out before confirmation. Refresh to check whether the session was deleted.",
          opts,
        );
      }
      const translated = this.translateRpcError(error);
      throw new AgentControlError(translated.code, translated.message, opts);
    } finally {
      if (!helperClosed) {
        this.ephemeralClients.delete(client);
        const exited = await client
          .closeAndWait(CODEX_DELETE_CLOSE_TIMEOUT_MS)
          .catch(() => false);
        if (!exited) {
          this.retainClosingGuard(nativeId, client);
          if (deleteSucceeded) {
            logger.warn(
              `Codex delete helper for ${nativeId} did not exit promptly after thread/delete succeeded`,
            );
          }
        }
      }
    }

    await this.finalizeDeletedThread(nativeId);
  }

  /**
   * Stops file watchers only. Intentionally does NOT close active managed or
   * attached app-server runtimes so in-flight turns and pending approvals stay
   * alive even when all browser tabs close temporarily.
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

    // Release full event buffers when Podium has no active subscribers.
    for (const nativeId of Array.from(this.activeTails.keys())) {
      this.activeTails.delete(nativeId);
      if (!this.runtimes.has(nativeId)) {
        this.taskProjection.delete(nativeId);
      }
    }
    for (const timer of this.activityEmitTimers.values()) {
      clearTimeout(timer);
    }
    this.activityEmitTimers.clear();
    this.lastEmittedActivityBySession.clear();
    this.viewedNativeIds.clear();
    this.watchRefCounts.clear();
    this.childTaskSubscribers.clear();
    this.watchedDayKey = "";
  }

  /** Terminates all managed and proxy app-server clients on server shutdown. */
  dispose(): void {
    this.disposed = true;
    this.stopWatching();

    for (const guards of this.closingSessionGuards.values()) {
      for (const client of guards) {
        client.close();
      }
    }
    for (const runtime of Array.from(this.runtimes.values())) {
      this.clearIdleTimer(runtime);
      this.clearActivityEmitTimer(runtime);
      runtime.backgroundTasks.clear();
      runtime.childThreads.clear();
      runtime.liveBgTerminals.clear();
      if (runtime.mode === "managed") {
        runtime.client.close();
      }
    }
    this.taskProjection.clear();
    this.runtimes.clear();
    this.pendingRuntimes.clear();

    for (const ephemeral of Array.from(this.ephemeralClients)) {
      ephemeral.close();
    }
    this.ephemeralClients.clear();

    if (this.daemonClient) {
      this.daemonClient.close();
      this.daemonClient = undefined;
    }
    this.daemonConnectPromise = undefined;

    this.closeQueueQueryClient();
    for (const timer of this.queueChangedTimers.values()) {
      clearTimeout(timer);
    }
    this.queueChangedTimers.clear();
    this.queueChains.clear();
    this.queueRevisions.clear();
    this.interruptedQueueThreads.clear();
    this.loggedTailErrors.clear();

    this.inFlightQueueStarts.clear();
    this.pendingInteractions.clear();
    this.lockStates.clear();
    this.createdSessions.clear();
    this.lastErrorBySession.clear();
    for (const timer of this.reconcileTimers.values()) {
      clearTimeout(timer);
    }
    this.reconcileTimers.clear();
    this.pendingActiveTails.clear();
    this.revisedThreads.clear();
    this.runtimeTitleOverrides.clear();
    this.pendingIndexTitleBroadcasts.clear();
    this.pendingConfigOverrides.clear();
    this.runtimeConfigSnapshots.clear();
    this.forkSidecars.clear();
    this.forkSidecarMissing.clear();
    this.configCatalogCache = undefined;
    this.configCatalogInFlight = undefined;
    this.sessionIndexCache = undefined;
    this.sessionIndexInitialized = false;
  }

  private captureResumeConfig(nativeId: string, resumeRes: unknown): void {
    const rec = asRecord(resumeRes);
    if (!rec) {
      return;
    }
    const model = asString(rec.model);
    const effort = asString(rec.reasoningEffort);
    const permissionMode = normalizeCodexPermissionMode(
      rec.approvalPolicy,
      rec.sandbox,
    );
    const extracted = mergeConfigValues({
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(permissionMode ? { permissionMode } : {}),
    });
    if (extracted) {
      this.runtimeConfigSnapshots.set(nativeId, extracted);
    }
  }

  private async fetchCodexConfigCatalog(): Promise<{
    models: SessionConfigOption[];
    defaultConfig?: SessionConfig;
  }> {
    if (
      this.configCatalogCache &&
      this.now() - this.configCatalogCache.fetchedAt <
        CODEX_CONFIG_CATALOG_TTL_MS
    ) {
      return {
        models: this.configCatalogCache.models,
        defaultConfig: this.configCatalogCache.defaultConfig,
      };
    }
    if (this.configCatalogInFlight) {
      return this.configCatalogInFlight;
    }

    const task = (async () => {
      const available = await this.ensureCliAvailable();
      if (!available || this.disposed) {
        return { models: [] as SessionConfigOption[] };
      }

      const codexHome = this.getCodexHome();
      let client: CodexAppServerClient | undefined;
      let ephemeralClient: CodexAppServerClient | undefined;

      for (const rt of this.runtimes.values()) {
        if (rt.client.isOpen) {
          client = rt.client;
          break;
        }
      }
      if (!client && this.daemonClient?.isOpen) {
        client = this.daemonClient;
      }
      if (!client && (await this.checkDaemonSocketFn(codexHome))) {
        client = await this.ensureDaemonClient(codexHome);
      }
      if (!client) {
        if (this.disposed) {
          return { models: [] as SessionConfigOption[] };
        }
        ephemeralClient = this.createClientFn({
          mode: "managed",
          codexHome,
          codexCommand: this.codexCommand,
        });
        this.ephemeralClients.add(ephemeralClient);
        try {
          await ephemeralClient.connect();
          if (this.disposed) {
            this.ephemeralClients.delete(ephemeralClient);
            ephemeralClient.close();
            return { models: [] as SessionConfigOption[] };
          }
          client = ephemeralClient;
        } catch (error) {
          logger.debug("Codex config catalog probe failed to connect:", error);
          this.ephemeralClients.delete(ephemeralClient);
          ephemeralClient.close();
          return { models: [] as SessionConfigOption[] };
        }
      }

      try {
        const models: SessionConfigOption[] = [];
        const seenModels = new Set<string>();
        const configPromise = client
          .request("config/read", {})
          .catch(() => undefined);

        let cursor: string | undefined;
        for (let page = 0; page < CODEX_MODEL_LIST_MAX_PAGES; page++) {
          const modelsRes = await client
            .request("model/list", cursor ? { cursor } : {})
            .catch(() => undefined);
          if (this.disposed) {
            return { models: [] as SessionConfigOption[] };
          }
          const parsedPage = parseCodexModelsPage(modelsRes);
          for (const m of parsedPage.models) {
            if (!seenModels.has(m.value)) {
              seenModels.add(m.value);
              models.push(m);
            }
          }
          if (!parsedPage.nextCursor || parsedPage.nextCursor === cursor) {
            break;
          }
          cursor = parsedPage.nextCursor;
        }

        const configRes = await configPromise;
        if (this.disposed) {
          return { models: [] as SessionConfigOption[] };
        }
        const cfg = asRecord(asRecord(configRes)?.config);
        const defaultModel = asString(cfg?.model);
        const defaultEffort = asString(cfg?.model_reasoning_effort);
        const defaultPerm = normalizeCodexPermissionMode(
          cfg?.approval_policy,
          cfg?.sandbox_mode,
        );
        const defaultConfig = mergeConfigValues({
          ...(defaultModel ? { model: defaultModel } : {}),
          ...(defaultEffort ? { effort: defaultEffort } : {}),
          ...(defaultPerm ? { permissionMode: defaultPerm } : {}),
        });

        this.configCatalogCache = {
          models,
          defaultConfig,
          fetchedAt: this.now(),
        };
        return { models, defaultConfig };
      } finally {
        if (ephemeralClient) {
          this.ephemeralClients.delete(ephemeralClient);
          ephemeralClient.close();
        }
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
    const crossOs = await this.isCrossOsHomeCanonical();
    const available = await this.ensureCliAvailable();
    let session: UnifiedSession | undefined;
    if (nativeId) {
      session = await this.getSession(nativeId);
    }

    const catalog =
      available && !crossOs
        ? await this.fetchCodexConfigCatalog()
        : { models: [] as SessionConfigOption[], defaultConfig: undefined };

    const current = mergeConfigValues(catalog.defaultConfig, session?.config);
    const models = catalog.models.slice();
    // Ensure the session's current custom model (e.g. from custom provider) is selectable.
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
      : CODEX_DEFAULT_EFFORTS.slice();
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

    return {
      models,
      efforts,
      permissionModes: CODEX_PERMISSION_MODES.slice(),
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
        "Codex driver has been disposed",
      );
    }
    if (
      patch.permissionMode !== undefined &&
      !codexPermissionModeToTurnOverrides(patch.permissionMode)
    ) {
      throw new AgentControlError(
        "unsupported",
        `Unsupported Codex permission mode "${patch.permissionMode}"`,
      );
    }
    if (
      patch.effort !== undefined &&
      !CODEX_VALID_EFFORTS.has(patch.effort.toLowerCase())
    ) {
      throw new AgentControlError(
        "unsupported",
        `Unsupported Codex reasoning effort "${patch.effort}"`,
      );
    }

    // Register into `configChains` / `activeConfigUpdates` synchronously BEFORE
    // any await (`isCrossOsHomeCanonical`, `ensureCliAvailable`, etc.) so a
    // concurrent `sendMessage` / `enqueueSessionMessage` / `resumeSessionQueue`
    // can never slip ahead of an in-flight permission downgrade.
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
        "Codex driver has been disposed",
      );
    }
    if (await this.isCrossOsHomeCanonical()) {
      throw new AgentControlError("unsupported", CROSS_OS_REASON);
    }
    const available = await this.ensureCliAvailable();
    if (!available) {
      throw new AgentControlError("runtime_unavailable", CLI_MISSING_REASON);
    }
    const lock = this.lockStates.get(nativeId);
    if (lock?.state === "busy") {
      throw new AgentControlError(
        "session_busy",
        lock.reason ?? BUSY_LOCK_REASON,
      );
    }
    if (
      this.getForegroundPendingInteractions(nativeId).length > 0 ||
      this.pendingRuntimes.has(nativeId) ||
      (this.sendAdmissions.get(nativeId) ?? 0) > 0 ||
      (this.closingSessionGuards.get(nativeId)?.size ?? 0) > 0
    ) {
      throw new AgentControlError(
        "turn_in_progress",
        "Cannot change configuration while a turn is starting or waiting for input; wait for completion first",
      );
    }

    const filePath = await this.resolveFilePath(nativeId);
    const createdEntry = this.createdSessions.get(nativeId);
    if (!filePath && !createdEntry) {
      throw new AgentControlError("session_not_found", "Session not found");
    }

    const runtime = this.runtimes.get(nativeId);
    const hasOpenManagedRuntime = Boolean(
      runtime?.client.isOpen && runtime.mode === "managed",
    );
    const activeBefore = this.activeTails.get(nativeId);
    let currentSnap: UnifiedSession | undefined;
    if (activeBefore?.initialized) {
      currentSnap = this.decorateSession(activeBefore.session);
    } else if (filePath) {
      const indexedBefore = await this.indexFileMetadata(filePath);
      currentSnap = indexedBefore
        ? this.decorateSession(indexedBefore.session)
        : undefined;
    } else if (createdEntry) {
      currentSnap = this.decorateSession(createdEntry.session);
    }
    if (
      currentSnap &&
      (currentSnap.status === "waiting_approval" ||
        currentSnap.status === "waiting_question" ||
        (currentSnap.status === "running" && !hasOpenManagedRuntime))
    ) {
      throw new AgentControlError(
        "turn_in_progress",
        "Cannot change configuration while a turn is running; wait for completion first",
      );
    }
    if (
      this.getForegroundPendingInteractions(nativeId).length > 0 ||
      this.pendingRuntimes.has(nativeId) ||
      (this.sendAdmissions.get(nativeId) ?? 0) > 0 ||
      (this.closingSessionGuards.get(nativeId)?.size ?? 0) > 0
    ) {
      throw new AgentControlError(
        "turn_in_progress",
        "Cannot change configuration while a turn is starting or waiting for input; wait for completion first",
      );
    }

    const previousPending = this.pendingConfigOverrides.get(nativeId);
    const nextOverride = mergeConfigValues(previousPending, {
      ...(patch.model ? { model: patch.model } : {}),
      ...(patch.effort ? { effort: patch.effort.toLowerCase() } : {}),
      ...(patch.permissionMode ? { permissionMode: patch.permissionMode } : {}),
    });

    // Prepare pre-turn fork sidecar update in strict mode (re-read fresh from disk
    // so corrupt sidecars fail closed and cross-host updates are respected).
    let existingForkSidecar: CodexForkSidecar | undefined;
    let pendingForkSidecarUpdate: CodexForkSidecar | undefined;
    if (
      filePath &&
      patch.permissionMode &&
      !this.hasRolloutTurnContext(nativeId)
    ) {
      existingForkSidecar = await this.loadForkSidecar(nativeId, {
        fresh: true,
        strict: true,
      });
      if (
        existingForkSidecar &&
        CODEX_ALL_PERMISSION_MODES.has(patch.permissionMode)
      ) {
        pendingForkSidecarUpdate = {
          ...existingForkSidecar,
          explicitPermissionMode: patch.permissionMode as
            "read-only" | "workspace-write" | "full-access",
        };
      }
    }

    const liveRuntime = this.runtimes.get(nativeId);
    const isLiveRuntimeRunning = Boolean(
      liveRuntime &&
      (liveRuntime.status === "running" || Boolean(liveRuntime.activeTurnId)),
    );
    if (isLiveRuntimeRunning && liveRuntime?.mode !== "managed") {
      throw new AgentControlError(
        "turn_in_progress",
        "Cannot change configuration while an externally attached turn is running; wait for completion first",
      );
    }
    const hasOpenLiveRuntime = Boolean(
      liveRuntime && liveRuntime.client.isOpen && nextOverride,
    );

    if (hasOpenLiveRuntime && liveRuntime && nextOverride) {
      const hasActiveOrUnverifiedBgWork = async (): Promise<boolean> => {
        if (this.hasActiveManagedBackgroundWork(nativeId)) {
          return true;
        }
        if (
          this.runtimes.get(nativeId) !== liveRuntime ||
          liveRuntime.mode !== "managed" ||
          !liveRuntime.client.isOpen
        ) {
          return false;
        }
        const poll = await this.pollCodexBackgroundTerminals(liveRuntime);
        if (this.runtimes.get(nativeId) !== liveRuntime) {
          return false;
        }
        return (
          poll.status === "error" ||
          this.hasActiveManagedBackgroundWork(nativeId)
        );
      };
      const markPatchFieldsUncertain = (): void => {
        const set =
          liveRuntime.uncertainSettingsFields ?? new Set<keyof SessionConfig>();
        if (patch.model !== undefined) {
          set.add("model");
        }
        if (patch.effort !== undefined) {
          set.add("effort");
        }
        if (patch.permissionMode !== undefined) {
          set.add("permissionMode");
        }
        if (set.size > 0) {
          liveRuntime.uncertainSettingsFields = set;
        }
      };
      // On a running pre-turn fork, reject permission UPGRADES while Turn 1 is
      // still active: pushing a broader mode to Codex before the fork sidecar is
      // durable on disk could let Codex's native queue auto-drain Turn 2 under an
      // unpersisted higher permission mode if Turn 1 completes mid-write.
      if (isLiveRuntimeRunning && pendingForkSidecarUpdate) {
        const baselineForkPerm =
          existingForkSidecar?.explicitPermissionMode ??
          existingForkSidecar?.safePermissionMode;
        const targetForkPerm = pendingForkSidecarUpdate.explicitPermissionMode;
        if (
          codexPermissionModeRank(targetForkPerm) >
          codexPermissionModeRank(baselineForkPerm)
        ) {
          throw new AgentControlError(
            "turn_in_progress",
            "Cannot widen permissions on a newly forked Codex session while its first turn is still running; wait for completion first",
          );
        }
      }

      // Disarm the managed idle-release timer across `thread/settings/update`
      // and pre-turn fork sidecar persistence so the idle client cannot be
      // closed mid-RPC, then restore it in `finally` if still idle and current.
      this.clearIdleTimer(liveRuntime);
      const previousRuntimeSnapshot = this.runtimeConfigSnapshots.get(nativeId);
      const previousUnpersisted = liveRuntime.unpersistedSettings;
      const previousConfirmedApprovalPolicy =
        liveRuntime.confirmedApprovalPolicy;
      try {
        // Eagerly push overrides to the loaded runtime BEFORE persisting a
        // pre-turn fork sidecar permission update, so a rejected RPC or mid-RPC
        // crash can NEVER leave an unapproved mode durable on disk.
        // Require `thread/settings/update` strictly (`strict: true`) whenever a
        // turn is running (so Codex's native queue drains subsequent turns with
        // the new settings instead of silently running under stale settings) or
        // when committing a pre-turn fork permission update.
        this.pendingConfigOverrides.set(nativeId, nextOverride);
        try {
          await this.applyPendingConfigOverridesToLoadedRuntime(
            liveRuntime,
            nativeId,
            {
              strict: isLiveRuntimeRunning || Boolean(pendingForkSidecarUpdate),
              explicitPermissionMode: patch.permissionMode,
            },
          );
        } catch (error) {
          if (previousPending) {
            this.pendingConfigOverrides.set(nativeId, previousPending);
          } else {
            this.pendingConfigOverrides.delete(nativeId);
          }
          // If the `thread/settings/update` outcome was ambiguous (timeout / transport
          // disconnect where Codex may have already applied a broader permission mode),
          // evict an IDLE managed runtime + cached settings snapshot so the next turn
          // reloads strictly from durable disk state instead of running with diverged access.
          // Preserve any earlier confirmed unpersisted settings (e.g. a prior mid-turn
          // `read-only` downgrade) when the runtime already crashed mid-RPC OR is being
          // evicted here.
          const isAmbiguousSettingsWrite =
            !(error instanceof AgentControlError) ||
            error.code === "runtime_unavailable" ||
            error.code === "endpoint_outcome_unknown" ||
            Boolean(error.uncertainDispatch);
          const stillRunning =
            liveRuntime.status === "running" ||
            Boolean(liveRuntime.activeTurnId);
          let evictedOrClosed = this.runtimes.get(nativeId) !== liveRuntime;
          if (isAmbiguousSettingsWrite && !stillRunning && !evictedOrClosed) {
            const hasBgWork = await hasActiveOrUnverifiedBgWork();
            evictedOrClosed = this.runtimes.get(nativeId) !== liveRuntime;
            const runningNow =
              liveRuntime.status === "running" ||
              Boolean(liveRuntime.activeTurnId);
            if ((hasBgWork || runningNow) && !evictedOrClosed) {
              markPatchFieldsUncertain();
            } else if (!runningNow && !evictedOrClosed) {
              this.runtimeConfigSnapshots.delete(nativeId);
              if (
                this.runtimes.get(nativeId) === liveRuntime &&
                liveRuntime.mode === "managed"
              ) {
                this.clearIdleTimer(liveRuntime);
                this.clearActivityEmitTimer(liveRuntime);
                liveRuntime.backgroundTasks.clear();
                liveRuntime.childThreads.clear();
                liveRuntime.liveBgTerminals.clear();
                liveRuntime.lastEmittedActivity = undefined;
                this.expireChildPendingInteractionsForClient(
                  nativeId,
                  liveRuntime.client,
                );
                this.runtimes.delete(nativeId);
                this.publishTaskSnapshot(nativeId);
                this.retainClosingGuard(nativeId, liveRuntime.client);
                liveRuntime.client.close();
                evictedOrClosed = true;
              }
            }
          }
          if (evictedOrClosed && liveRuntime.mode === "managed") {
            this.carryUnpersistedSettingsToPending({
              ...liveRuntime,
              unpersistedSettings: previousUnpersisted,
            });
          }
          throw error;
        }

        // Now commit the pre-turn fork sidecar durably. If disk persistence fails
        // after Codex already accepted the live update, close an idle runtime or
        // roll back only the live permission mode on a running child (retaining
        // any confirmed model/effort changes from the same mixed-field patch).
        if (pendingForkSidecarUpdate) {
          try {
            await this.persistForkSidecar(nativeId, pendingForkSidecarUpdate);
          } catch (err) {
            const hasBgOrUnverified =
              liveRuntime.status === "running" ||
              Boolean(liveRuntime.activeTurnId) ||
              (await hasActiveOrUnverifiedBgWork());
            // Re-check foreground turn status AFTER awaiting the terminal probe
            // so a native queued turn starting mid-probe is never evicted.
            const keepLiveRuntime =
              hasBgOrUnverified ||
              liveRuntime.status === "running" ||
              Boolean(liveRuntime.activeTurnId);
            const currentSnapshot = this.runtimeConfigSnapshots.get(nativeId);
            const rollbackMode =
              existingForkSidecar?.explicitPermissionMode ??
              existingForkSidecar?.safePermissionMode ??
              previousRuntimeSnapshot?.permissionMode;
            if (
              keepLiveRuntime &&
              this.runtimes.get(nativeId) === liveRuntime
            ) {
              // Restore only `permissionMode` in `pendingConfigOverrides`,
              // `runtimeConfigSnapshots`, and `unpersistedSettings`, keeping
              // any already-confirmed model/effort from this PATCH in sync.
              if (previousPending?.permissionMode) {
                this.pendingConfigOverrides.set(
                  nativeId,
                  mergeConfigValues(this.pendingConfigOverrides.get(nativeId), {
                    permissionMode: previousPending.permissionMode,
                  }) ?? { permissionMode: previousPending.permissionMode },
                );
              }
              const revertedSnapshot: SessionConfig = {
                ...(currentSnapshot?.model
                  ? { model: currentSnapshot.model }
                  : {}),
                ...(currentSnapshot?.effort
                  ? { effort: currentSnapshot.effort }
                  : {}),
                ...(rollbackMode ? { permissionMode: rollbackMode } : {}),
              };
              if (Object.keys(revertedSnapshot).length > 0) {
                this.runtimeConfigSnapshots.set(nativeId, revertedSnapshot);
              } else {
                this.runtimeConfigSnapshots.delete(nativeId);
              }
              const revertedUnpersisted: SessionConfig = {
                ...(liveRuntime.unpersistedSettings?.model
                  ? { model: liveRuntime.unpersistedSettings.model }
                  : {}),
                ...(liveRuntime.unpersistedSettings?.effort
                  ? { effort: liveRuntime.unpersistedSettings.effort }
                  : {}),
                ...(previousUnpersisted?.permissionMode
                  ? { permissionMode: previousUnpersisted.permissionMode }
                  : {}),
              };
              liveRuntime.unpersistedSettings =
                Object.keys(revertedUnpersisted).length > 0
                  ? revertedUnpersisted
                  : undefined;
              const rollbackOverrides = rollbackMode
                ? codexPermissionModeToTurnOverrides(rollbackMode, {
                    confirmedApprovalPolicy: previousConfirmedApprovalPolicy,
                  })
                : undefined;
              let rolledBack = false;
              if (rollbackOverrides && liveRuntime.client.isOpen) {
                try {
                  await liveRuntime.client.request("thread/settings/update", {
                    threadId: nativeId,
                    approvalPolicy: rollbackOverrides.approvalPolicy,
                    sandboxPolicy: rollbackOverrides.sandboxPolicy,
                  });
                  liveRuntime.confirmedApprovalPolicy =
                    rollbackOverrides.approvalPolicy;
                  rolledBack = true;
                } catch {
                  rolledBack = false;
                }
              }
              if (!rolledBack) {
                // Restore the last confirmed wire approvalPolicy so a later
                // uncertain-field re-assertion replays the exact pre-edit policy
                // (e.g. `"untrusted"` or `"on-request"` on `dangerFullAccess`).
                liveRuntime.confirmedApprovalPolicy =
                  previousConfirmedApprovalPolicy;
                const set =
                  liveRuntime.uncertainSettingsFields ??
                  new Set<keyof SessionConfig>();
                set.add("permissionMode");
                liveRuntime.uncertainSettingsFields = set;
              }
            } else {
              if (previousPending) {
                this.pendingConfigOverrides.set(nativeId, previousPending);
              } else {
                this.pendingConfigOverrides.delete(nativeId);
              }
              this.runtimeConfigSnapshots.delete(nativeId);
              if (this.runtimes.get(nativeId) === liveRuntime) {
                this.clearIdleTimer(liveRuntime);
                this.clearActivityEmitTimer(liveRuntime);
                liveRuntime.backgroundTasks.clear();
                liveRuntime.childThreads.clear();
                liveRuntime.liveBgTerminals.clear();
                liveRuntime.lastEmittedActivity = undefined;
                this.expireChildPendingInteractionsForClient(
                  nativeId,
                  liveRuntime.client,
                );
                this.runtimes.delete(nativeId);
                this.publishTaskSnapshot(nativeId);
                this.retainClosingGuard(nativeId, liveRuntime.client);
                liveRuntime.client.close();
              }
              if (liveRuntime.mode === "managed") {
                // Keep confirmed model/effort (from this or earlier edits) plus
                // any earlier confirmed permissionMode pending for the next
                // cold load, letting the newly confirmed model/effort override
                // any older `previousPending` entries while excluding the
                // unpersisted fork permission.
                const carried: SessionConfig = {
                  ...(liveRuntime.unpersistedSettings?.model
                    ? { model: liveRuntime.unpersistedSettings.model }
                    : {}),
                  ...(liveRuntime.unpersistedSettings?.effort
                    ? { effort: liveRuntime.unpersistedSettings.effort }
                    : {}),
                  ...(previousUnpersisted?.permissionMode
                    ? { permissionMode: previousUnpersisted.permissionMode }
                    : {}),
                };
                if (Object.keys(carried).length > 0) {
                  this.carryUnpersistedSettingsToPending(
                    {
                      ...liveRuntime,
                      unpersistedSettings: carried,
                    },
                    { preferCarried: true },
                  );
                }
              }
            }
            throw new AgentControlError(
              "runtime_unavailable",
              `Failed to persist Codex fork permissionMode: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      } finally {
        if (
          this.runtimes.get(nativeId) === liveRuntime &&
          liveRuntime.client.isOpen &&
          liveRuntime.status !== "running" &&
          !liveRuntime.activeTurnId &&
          this.getPendingInteractions(nativeId).length === 0
        ) {
          this.scheduleIdleRelease(liveRuntime);
        }
      }
    } else {
      // Cold / deferred path: persist pre-turn fork sidecar BEFORE publishing
      // `pendingConfigOverrides` in memory so a disk error never leaves memory
      // ahead of disk.
      if (pendingForkSidecarUpdate) {
        try {
          await this.persistForkSidecar(nativeId, pendingForkSidecarUpdate);
        } catch (err) {
          throw new AgentControlError(
            "runtime_unavailable",
            `Failed to persist Codex fork permissionMode: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      if (nextOverride) {
        this.pendingConfigOverrides.set(nativeId, nextOverride);
      }
    }

    const active = this.activeTails.get(nativeId);
    let updated: UnifiedSession | undefined;
    if (active?.initialized) {
      updated = this.decorateSession(active.session);
    } else if (filePath) {
      const indexed = await this.indexFileMetadata(filePath);
      updated = indexed ? this.decorateSession(indexed.session) : undefined;
    } else {
      const latestCreated = this.createdSessions.get(nativeId);
      updated = latestCreated
        ? this.decorateSession(latestCreated.session)
        : undefined;
    }
    if (!updated) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    this.publishSessionUpsert(updated);
    return updated;
  }

  private async ensureThreadRuntime(
    nativeId: string,
    options?: { skipColdQueueCheck?: boolean },
  ): Promise<ThreadRuntimeState> {
    const skipColdQueueCheck = Boolean(options?.skipColdQueueCheck);
    while (true) {
      if (this.disposed) {
        throw new AgentControlError(
          "runtime_unavailable",
          "Codex driver has been disposed",
        );
      }
      const existing = this.runtimes.get(nativeId);
      if (existing && existing.client.isOpen) {
        return existing;
      }
      if (existing) {
        this.runtimes.delete(nativeId);
      }

      const inflight = this.pendingRuntimes.get(nativeId);
      if (inflight) {
        if (inflight.skipColdQueueCheck === skipColdQueueCheck) {
          return inflight.promise;
        }
        // Never coalesce a guarded cold Send (`skipColdQueueCheck: false`) onto
        // an unguarded queue resume (`skipColdQueueCheck: true`) or vice versa.
        // Wait for the incompatible acquisition to settle, then re-evaluate.
        await inflight.promise.catch(() => undefined);
        continue;
      }

      const entry: {
        promise: Promise<ThreadRuntimeState>;
        skipColdQueueCheck: boolean;
      } = {
        skipColdQueueCheck,
        promise: undefined as unknown as Promise<ThreadRuntimeState>,
      };
      entry.promise = this.acquireThreadRuntime(nativeId, {
        skipColdQueueCheck,
      }).finally(() => {
        if (this.pendingRuntimes.get(nativeId) === entry) {
          this.pendingRuntimes.delete(nativeId);
        }
      });
      this.pendingRuntimes.set(nativeId, entry);
      return entry.promise;
    }
  }

  private async acquireThreadRuntime(
    nativeId: string,
    options?: { skipColdQueueCheck?: boolean },
  ): Promise<ThreadRuntimeState> {
    // Re-read rollout metadata & pre-turn fork sidecar fresh from disk before
    // attaching or spawning so multi-host downgrades and workspace identity
    // changes cannot be bypassed via stale caches or unguarded daemon attaches.
    if (this.unguardedForkIds.has(nativeId)) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Forked Codex session is missing its safety sidecar — cannot safely resume",
      );
    }
    const resolvedRolloutPath = await this.resolveFilePath(nativeId);
    if (resolvedRolloutPath) {
      await this.indexFileMetadata(resolvedRolloutPath);
    }
    const forkSidecar = !this.hasRolloutTurnContext(nativeId)
      ? await this.loadForkSidecar(nativeId, { fresh: true, strict: true })
      : undefined;
    let verifiedForkCwd: string | undefined;
    if (forkSidecar) {
      const parsedIdentity = parseSerializedCwdIdentity(
        forkSidecar.cwdIdentity,
        forkSidecar.canonicalCwd || undefined,
      );
      if (!parsedIdentity) {
        throw new AgentControlError(
          "workspace_forbidden",
          "Codex fork sidecar is missing a valid authorized workspace identity",
        );
      }
      const expectedCwd =
        this.metaCache.get(resolvedRolloutPath ?? "")?.session.cwd ||
        forkSidecar.canonicalCwd;
      const verified = await verifyAuthorizedDirectoryIdentity(
        expectedCwd,
        parsedIdentity,
        { platform: this.platform },
      );
      verifiedForkCwd = verified.canonicalPath;
    }

    // For pre-turn forks, the freshly re-read sidecar (`explicitPermissionMode ??
    // safePermissionMode`) is the single durable authority over any stale in-memory
    // `pendingConfigOverrides.permissionMode` from an earlier host action.
    const effectiveForkPermMode = forkSidecar
      ? (forkSidecar.explicitPermissionMode ?? forkSidecar.safePermissionMode)
      : undefined;
    const pendingOverride = this.pendingConfigOverrides.get(nativeId);
    const effectiveResumePermMode =
      effectiveForkPermMode ?? pendingOverride?.permissionMode;
    const permArgs = effectiveResumePermMode
      ? codexPermissionModeToThreadStartArgs(effectiveResumePermMode)
      : undefined;
    const resumeOverrides =
      permArgs || pendingOverride?.model || pendingOverride?.effort
        ? {
            ...(permArgs ? permArgs : {}),
            ...(pendingOverride?.model ? { model: pendingOverride.model } : {}),
            ...(pendingOverride?.effort
              ? { effort: pendingOverride.effort }
              : {}),
          }
        : undefined;

    // Mode A (attached): only use the shared daemon for ordinary sessions
    // (never pre-turn forks, which must enforce fresh managed `thread/resume` +
    // `turn/start` sandbox/approval policies without daemon `turn/steer` bypass).
    if (!forkSidecar) {
      const attached = await this.tryAttachDaemonThread(nativeId, permArgs);
      if (this.disposed) {
        throw new AgentControlError(
          "runtime_unavailable",
          "Codex driver has been disposed",
        );
      }
      if (attached) {
        this.lockStates.delete(nativeId);
        return attached;
      }
    }

    // Mode B (managed): spawn a short-lived `codex app-server --stdio` for this thread.
    const connSeq = this.nextConnSeq++;
    const codexHome = this.getCodexHome();
    const client = this.createClientFn({
      mode: "managed",
      codexHome,
      ...(verifiedForkCwd ? { cwd: verifiedForkCwd } : {}),
      codexCommand: this.codexCommand,
      experimentalApi: true,
      onNotification: (method, params) =>
        this.handleRuntimeNotification(client, method, params),
      onServerRequest: (req) =>
        this.handleRuntimeServerRequest(client, connSeq, nativeId, req),
      onClose: (reason) => this.handleClientClosed(client, reason),
    });

    try {
      await client.connect();
    } catch (error) {
      this.retainClosingGuard(nativeId, client);
      client.close();
      throw new AgentControlError(
        "runtime_unavailable",
        error instanceof Error
          ? error.message
          : "Failed to start codex app-server",
      );
    }

    if (this.disposed) {
      this.retainClosingGuard(nativeId, client);
      client.close();
      throw new AgentControlError(
        "runtime_unavailable",
        "Codex driver has been disposed",
      );
    }

    // Fail closed before `thread/resume` when persisted queued messages exist
    // (unless explicitly resuming the queue via `resumeSessionQueue`).
    if (!options?.skipColdQueueCheck) {
      try {
        await this.assertColdThreadHasNoPendingQueueOnClient(client, nativeId);
      } catch (error) {
        this.retainClosingGuard(nativeId, client);
        client.close();
        throw error;
      }
      if (this.disposed) {
        this.retainClosingGuard(nativeId, client);
        client.close();
        throw new AgentControlError(
          "runtime_unavailable",
          "Codex driver has been disposed",
        );
      }
    }

    let resumeRes: unknown;
    try {
      resumeRes = await this.resumeThread(client, nativeId, resumeOverrides);
    } catch (error) {
      this.retainClosingGuard(nativeId, client);
      client.close();
      if (isActiveWriterError(error)) {
        this.lockStates.set(nativeId, {
          state: "busy",
          reason: BUSY_LOCK_REASON,
        });
        void this.emitSessionUpdateForThread(nativeId);
        throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
      }
      throw this.translateRpcError(error);
    }

    if (this.disposed) {
      this.retainClosingGuard(nativeId, client);
      client.close();
      throw new AgentControlError(
        "runtime_unavailable",
        "Codex driver has been disposed",
      );
    }

    this.lockStates.delete(nativeId);
    this.captureResumeConfig(nativeId, resumeRes);
    const resumedApprovalPolicy = asString(asRecord(resumeRes)?.approvalPolicy);
    // Keep `pendingConfigOverrides` intact for both `sendMessage` (`turn/start`)
    // and `resumeSessionQueue` (`applyPendingConfigOverridesToLoadedRuntime`,
    // which verifies/pushes via `thread/settings/update` and clears it on success)
    // unless `resumeRes` already confirmed all requested overrides on this fresh
    // managed load (preserving backward compatibility when an older CLI does not
    // implement `thread/settings/update` after `thread/resume` applied config).
    // Even on partial confirmation (e.g., `thread/resume` applied `read-only`
    // while omitting `effort`), seed `resumedUnpersisted` per confirmed field so
    // an early exit or failed `thread/queue/start` still carries confirmed fields
    // back to `pendingConfigOverrides`.
    let resumedUnpersisted: SessionConfig | undefined;
    let unconfirmedResumeOverrides = false;
    if (
      options?.skipColdQueueCheck &&
      (pendingOverride || effectiveResumePermMode)
    ) {
      const resumedConfig = this.runtimeConfigSnapshots.get(nativeId);
      const confirmedModel =
        pendingOverride?.model && resumedConfig?.model === pendingOverride.model
          ? pendingOverride.model
          : undefined;
      const confirmedEffort =
        pendingOverride?.effort &&
        resumedConfig?.effort === pendingOverride.effort
          ? pendingOverride.effort
          : undefined;
      // A safe pre-turn fork (`effectiveForkPermMode` !== "full-access") never
      // permits inherited `approvalPolicy: "never"`, even if the sandbox mode
      // already matches (`workspaceWrite` / `readOnly`).
      const forkApprovalRejected =
        Boolean(effectiveForkPermMode) &&
        effectiveForkPermMode !== "full-access" &&
        resumedApprovalPolicy === "never";
      const confirmedPerm =
        effectiveResumePermMode &&
        !forkApprovalRejected &&
        resumedConfig?.permissionMode === effectiveResumePermMode
          ? effectiveResumePermMode
          : undefined;
      resumedUnpersisted = mergeConfigValues(
        {
          ...(confirmedModel ? { model: confirmedModel } : {}),
          ...(confirmedEffort ? { effort: confirmedEffort } : {}),
        },
        confirmedPerm ? { permissionMode: confirmedPerm } : undefined,
      );
      const allRequestedConfirmed =
        (!pendingOverride?.model || Boolean(confirmedModel)) &&
        (!pendingOverride?.effort || Boolean(confirmedEffort)) &&
        (!effectiveResumePermMode || Boolean(confirmedPerm));
      unconfirmedResumeOverrides = !allRequestedConfirmed;
      if (
        pendingOverride &&
        this.pendingConfigOverrides.get(nativeId) === pendingOverride &&
        allRequestedConfirmed
      ) {
        this.pendingConfigOverrides.delete(nativeId);
      }
    }
    const runtime: ThreadRuntimeState = {
      nativeId,
      mode: "managed",
      client,
      connSeq,
      status: this.extractInitialRuntimeStatus(resumeRes),
      ...(resumedUnpersisted
        ? { unpersistedSettings: resumedUnpersisted }
        : {}),
      ...(resumedApprovalPolicy
        ? { confirmedApprovalPolicy: resumedApprovalPolicy }
        : {}),
      ...(unconfirmedResumeOverrides
        ? { unconfirmedResumeOverrides: true }
        : {}),
      idleScheduleSeq: 0,
      backgroundTasks: this.createManagedBackgroundTracker(),
      childThreads: new Map(),
      bgShellCompletedSeq: 0,
      completedBgShellSeqByKey: new Map(),
      liveBgTerminals: new Map(),
      taskOutputBuffers: new Map(),
      confirmedBgShellTaskIds: new Set(),
      evictedTaskOutputBufferIds: new Set(),
      fileChangePathsByItemId: new Map(),
    };
    this.runtimes.set(nativeId, runtime);
    void this.emitSessionUpdateForThread(nativeId);
    this.scheduleQueueStateRefresh(nativeId, { onlyIfViewed: true });
    return runtime;
  }

  private async ensureDaemonClient(
    codexHome: string,
  ): Promise<CodexAppServerClient | undefined> {
    if (this.disposed) {
      return undefined;
    }
    if (this.daemonClient?.isOpen) {
      return this.daemonClient;
    }
    if (this.daemonConnectPromise) {
      return this.daemonConnectPromise;
    }

    const connectTask = (async (): Promise<
      CodexAppServerClient | undefined
    > => {
      const connSeq = this.nextConnSeq++;
      const proxy = this.createClientFn({
        mode: "daemon",
        codexHome,
        socketPath: getCodexDaemonSocketPath(codexHome),
        codexCommand: this.codexCommand,
        experimentalApi: true,
        onNotification: (method, params) =>
          this.handleRuntimeNotification(proxy, method, params),
        onServerRequest: (req) =>
          this.handleRuntimeServerRequest(proxy, connSeq, undefined, req),
        onClose: (reason) => this.handleClientClosed(proxy, reason),
      });
      try {
        await proxy.connect();
        if (this.disposed) {
          proxy.close();
          return undefined;
        }
        this.daemonClient = proxy;
        this.daemonConnSeq = connSeq;
        return proxy;
      } catch (error) {
        logger.debug("Shared Codex daemon connect failed:", error);
        proxy.close();
        return undefined;
      }
    })().finally(() => {
      if (this.daemonConnectPromise === connectTask) {
        this.daemonConnectPromise = undefined;
      }
    });

    this.daemonConnectPromise = connectTask;
    return connectTask;
  }

  private async tryAttachDaemonThread(
    nativeId: string,
    resumeOverrides?: {
      approvalPolicy: "on-request" | "never";
      sandbox: "read-only" | "workspace-write" | "danger-full-access";
    },
  ): Promise<ThreadRuntimeState | undefined> {
    if (this.disposed) {
      return undefined;
    }
    const existing = this.runtimes.get(nativeId);
    if (existing && existing.client.isOpen) {
      return existing;
    }

    const codexHome = this.getCodexHome();
    const hasSocket = await this.checkDaemonSocketFn(codexHome);
    if (!hasSocket) {
      return undefined;
    }

    const client = await this.ensureDaemonClient(codexHome);
    if (!client) {
      return undefined;
    }

    try {
      const loaded = asRecord(await client.request("thread/loaded/list", {}));
      const ids = Array.isArray(loaded?.data)
        ? loaded.data.filter((x): x is string => typeof x === "string")
        : [];
      if (!ids.includes(nativeId)) {
        return undefined;
      }

      const resumeRes = await this.resumeThread(
        client,
        nativeId,
        resumeOverrides,
      );
      this.captureResumeConfig(nativeId, resumeRes);
      const attachedApprovalPolicy = asString(
        asRecord(resumeRes)?.approvalPolicy,
      );
      const status = this.extractInitialRuntimeStatus(resumeRes);
      let activeTurnId: string | undefined;

      if (status === "running") {
        activeTurnId = await this.backfillActiveTurnId(client, nativeId);
      }

      if (this.disposed || !client.isOpen) {
        return undefined;
      }

      const runtime: ThreadRuntimeState = {
        nativeId,
        mode: "attached",
        client,
        connSeq: this.daemonConnSeq,
        status,
        ...(activeTurnId ? { activeTurnId } : {}),
        ...(attachedApprovalPolicy
          ? { confirmedApprovalPolicy: attachedApprovalPolicy }
          : {}),
        idleScheduleSeq: 0,
        backgroundTasks: this.createManagedBackgroundTracker(),
        childThreads: new Map(),
        bgShellCompletedSeq: 0,
        completedBgShellSeqByKey: new Map(),
        liveBgTerminals: new Map(),
        taskOutputBuffers: new Map(),
        confirmedBgShellTaskIds: new Set(),
        evictedTaskOutputBufferIds: new Set(),
        fileChangePathsByItemId: new Map(),
      };
      this.runtimes.set(nativeId, runtime);
      void this.emitSessionUpdateForThread(nativeId);
      this.scheduleQueueStateRefresh(nativeId, { onlyIfViewed: true });
      return runtime;
    } catch (error) {
      logger.debug(
        `Unable to attach to daemon thread ${nativeId}, falling back to managed:`,
        error,
      );
      return undefined;
    }
  }

  /**
   * Calls `thread/resume` without overriding approval/sandbox policy.
   * Falls back to omitting `excludeTurns` ONLY on JSON-RPC `-32602` invalid params
   * so writer-lock errors (`-32600`) are never retried.
   */
  private async resumeThread(
    client: CodexAppServerClient,
    nativeId: string,
    overrides?: {
      approvalPolicy?: "on-request" | "never";
      sandbox?: "read-only" | "workspace-write" | "danger-full-access";
      model?: string;
      effort?: string;
    },
  ): Promise<unknown> {
    const baseParams: Record<string, unknown> = {
      threadId: nativeId,
      ...(overrides?.approvalPolicy
        ? { approvalPolicy: overrides.approvalPolicy }
        : {}),
      ...(overrides?.sandbox ? { sandbox: overrides.sandbox } : {}),
      ...(overrides?.model ? { model: overrides.model } : {}),
      ...(overrides?.effort
        ? { config: { model_reasoning_effort: overrides.effort } }
        : {}),
    };
    try {
      return await client.request("thread/resume", {
        ...baseParams,
        excludeTurns: true,
      });
    } catch (error) {
      if (
        error instanceof CodexRpcError &&
        error.code === JSON_RPC_ERROR_INVALID_PARAMS
      ) {
        return client.request("thread/resume", baseParams);
      }
      throw error;
    }
  }

  private extractInitialRuntimeStatus(resumeRes: unknown): SessionStatus {
    const rec = asRecord(resumeRes);
    const thread = asRecord(rec?.thread);
    const statusObj = asRecord(thread?.status);
    const statusType = asString(statusObj?.type);
    if (statusType === "active") {
      return "running";
    }
    if (statusType === "systemError") {
      return "error";
    }
    return "idle";
  }

  private async inspectLatestTurn(
    client: CodexAppServerClient,
    nativeId: string,
  ): Promise<
    | { kind: "in_progress"; turnId: string }
    | { kind: "terminal"; status: string }
    | { kind: "empty" }
    | { kind: "lookup_failed" }
  > {
    try {
      const turnsRes = asRecord(
        await client.request("thread/turns/list", {
          threadId: nativeId,
          limit: 1,
          sortDirection: "desc",
        }),
      );
      const data = Array.isArray(turnsRes?.data) ? turnsRes.data : [];
      for (const item of data) {
        const turn = asRecord(item);
        if (asString(turn?.status) === "inProgress") {
          const id = asString(turn?.id);
          if (id) {
            return { kind: "in_progress", turnId: id };
          }
        }
      }
      if (data.length === 0) {
        return { kind: "empty" };
      }
      const latestStatus = asString(asRecord(data[0])?.status) ?? "completed";
      return { kind: "terminal", status: latestStatus };
    } catch (error) {
      logger.debug(
        `Failed to inspect latest turn via thread/turns/list for ${nativeId}:`,
        error,
      );
      return { kind: "lookup_failed" };
    }
  }

  private async backfillActiveTurnId(
    client: CodexAppServerClient,
    nativeId: string,
  ): Promise<string | undefined> {
    const inspected = await this.inspectLatestTurn(client, nativeId);
    if (inspected.kind === "in_progress") {
      return inspected.turnId;
    }
    logger.debug(
      `No inProgress turn found in thread/turns/list for ${nativeId} (kind=${inspected.kind})`,
    );
    return undefined;
  }

  private handleRuntimeNotification(
    client: CodexAppServerClient,
    method: string,
    params: unknown,
  ): void {
    const rec = asRecord(params);
    if (!rec) {
      return;
    }
    const threadId = asString(rec.threadId);
    if (!threadId) {
      return;
    }
    if (method === "thread/name/updated") {
      // Accepted from any open Codex client (including the shared daemon for
      // threads that are not attached in `this.runtimes`).
      const nextName = asString(rec.threadName);
      if (nextName !== undefined) {
        const cleaned = truncateTitle(nextName);
        if (cleaned) {
          this.runtimeTitleOverrides.set(threadId, cleaned);
        } else {
          this.runtimeTitleOverrides.delete(threadId);
        }
        this.pendingIndexTitleBroadcasts.delete(threadId);
        void this.emitSessionUpdateForThread(threadId);
      }
      return;
    }
    if (method === "thread/queue/changed") {
      this.scheduleQueueStateRefresh(threadId);
      return;
    }
    const runtime = this.runtimes.get(threadId);
    if (!runtime || runtime.client !== client) {
      const parentRuntime = this.findManagedRuntimeByClient(client);
      if (parentRuntime && threadId !== parentRuntime.nativeId) {
        this.handleManagedChildNotification(
          parentRuntime,
          client,
          threadId,
          method,
          rec,
        );
      }
      return;
    }

    const notificationTurnId = asString(rec.turnId);
    if (
      notificationTurnId &&
      !runtime.activeTurnId &&
      runtime.status === "running" &&
      (method === "item/started" ||
        method === "item/fileChange/patchUpdated" ||
        method === "item/completed")
    ) {
      runtime.activeTurnId = notificationTurnId;
    }

    switch (method) {
      case "thread/settings/updated": {
        const settings = asRecord(rec.threadSettings);
        if (settings) {
          const model = asString(settings.model);
          const effort = asString(settings.effort)?.toLowerCase();
          const wireApprovalPolicy = asString(settings.approvalPolicy);
          if (wireApprovalPolicy) {
            runtime.confirmedApprovalPolicy = wireApprovalPolicy;
          }
          const permissionMode = normalizeCodexPermissionMode(
            settings.approvalPolicy,
            settings.sandboxPolicy,
          );
          const updatedSettings = mergeConfigValues({
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
            ...(permissionMode ? { permissionMode } : {}),
          });
          if (updatedSettings) {
            if (runtime.uncertainSettingsFields) {
              if (updatedSettings.model) {
                runtime.uncertainSettingsFields.delete("model");
              }
              if (updatedSettings.effort) {
                runtime.uncertainSettingsFields.delete("effort");
              }
              if (updatedSettings.permissionMode) {
                runtime.uncertainSettingsFields.delete("permissionMode");
              }
              if (runtime.uncertainSettingsFields.size === 0) {
                runtime.uncertainSettingsFields = undefined;
              }
            }
            this.runtimeConfigSnapshots.set(
              threadId,
              mergeConfigValues(
                this.runtimeConfigSnapshots.get(threadId),
                updatedSettings,
              ) ?? updatedSettings,
            );
            if (runtime.mode === "managed") {
              runtime.unpersistedSettings =
                mergeConfigValues(
                  runtime.unpersistedSettings,
                  updatedSettings,
                ) ?? updatedSettings;
            }
            void this.emitSessionUpdateForThread(threadId);
          }
        }
        break;
      }

      case "turn/started": {
        const turn = asRecord(rec.turn);
        const turnId = asString(turn?.id) ?? notificationTurnId;
        if (turnId) {
          runtime.activeTurnId = turnId;
        }
        runtime.status = "running";
        runtime.backgroundTasks.touchActivity();
        this.interruptedQueueThreads.delete(threadId);
        this.clearIdleTimer(runtime);
        void this.emitSessionUpdateForThread(threadId);
        this.scheduleQueueStateRefresh(threadId, { onlyIfViewed: true });
        break;
      }

      case "turn/completed": {
        const turn = asRecord(rec.turn);
        const turnStatus = asString(turn?.status);
        const turnErrorMsg = codexTurnError(turn?.error);
        runtime.activeTurnId = undefined;
        runtime.status = turnStatus === "failed" ? "error" : "idle";
        if (turnStatus === "interrupted" || turnStatus === "cancelled") {
          this.interruptedQueueThreads.add(threadId);
          this.scheduleQueueStateRefresh(threadId);
        } else {
          this.interruptedQueueThreads.delete(threadId);
          this.scheduleQueueStateRefresh(threadId, { onlyIfViewed: true });
        }
        if (turnStatus === "failed") {
          const failureReason = turnErrorMsg || "Codex turn failed";
          this.lastErrorBySession.set(threadId, failureReason);
          runtime.fileChangePathsByItemId.clear();
          if (
            this.createdSessions.has(threadId) &&
            this.getPendingInteractions(threadId).length === 0
          ) {
            void this.reconcileFilelessTurnFailure(
              threadId,
              runtime,
              failureReason,
            );
            break;
          }
        }
        runtime.fileChangePathsByItemId.clear();
        if (runtime.mode === "managed") {
          void this.pollCodexBackgroundTerminals(runtime);
        }
        if (this.getPendingInteractions(threadId).length === 0) {
          this.scheduleIdleRelease(runtime);
        }
        this.triggerImmediateTailPoll(threadId);
        void this.emitSessionUpdateForThread(threadId);
        break;
      }

      case "thread/status/changed": {
        const statusObj = asRecord(rec.status);
        const type = asString(statusObj?.type);
        if (type === "active") {
          runtime.status = "running";
          this.clearIdleTimer(runtime);
        } else if (type === "idle" || type === "notLoaded") {
          runtime.status = "idle";
          runtime.activeTurnId = undefined;
          if (this.getPendingInteractions(threadId).length === 0) {
            this.scheduleIdleRelease(runtime);
          }
        } else if (type === "systemError") {
          runtime.status = "error";
          runtime.activeTurnId = undefined;
          if (this.getPendingInteractions(threadId).length === 0) {
            this.scheduleIdleRelease(runtime);
          }
        }
        void this.emitSessionUpdateForThread(threadId);
        break;
      }

      case "item/started": {
        const item = asRecord(rec.item);
        const itemId = asString(item?.id);
        const itemType = asString(item?.type)?.toLowerCase();
        if (itemId && itemType === "filechange") {
          const paths = extractFilePathsFromChanges(item?.changes);
          if (paths.length > 0) {
            runtime.fileChangePathsByItemId.set(itemId, paths);
          }
        }
        break;
      }

      case "item/fileChange/patchUpdated": {
        const itemId = asString(rec.itemId);
        if (itemId) {
          const paths = extractFilePathsFromChanges(rec.changes);
          if (paths.length > 0) {
            runtime.fileChangePathsByItemId.set(itemId, paths);
          }
        }
        break;
      }

      case "item/commandExecution/outputDelta": {
        const itemId = asString(rec.itemId) ?? asString(rec.item_id);
        const delta =
          asString(rec.delta) ??
          asString(rec.outputDelta) ??
          asString(rec.text);
        if (itemId && delta) {
          this.appendCodexTaskOutput(
            runtime,
            sanitizeTaskId("shell", itemId),
            delta,
          );
          runtime.backgroundTasks.touchActivity();
        }
        break;
      }

      case "item/completed": {
        const item = asRecord(rec.item);
        const itemType = asString(item?.type)?.toLowerCase();
        if (runtime.mode === "managed" && itemType === "commandexecution") {
          const completedItemId = asString(item?.id);
          const completedOutput =
            asString(item?.aggregatedOutput) ??
            asString(item?.aggregated_output);
          const completedPid =
            asString(item?.processId) ?? asString(item?.process_id);
          const matchedKeys: string[] = [];
          for (const [liveKey, liveShell] of Array.from(
            runtime.liveBgTerminals.entries(),
          )) {
            if (liveShell.threadId !== threadId) {
              continue;
            }
            // When `completedItemId` is supplied, require an itemId match so a
            // delayed completion after OS/unified-exec processId reuse can
            // never retire a newer running shell. Fall back to `processId` only
            // when `completedItemId` is absent.
            const matches = completedItemId
              ? liveShell.nativeTaskId === completedItemId ||
                liveKey === completedItemId
              : Boolean(completedPid && liveShell.processId === completedPid);
            if (matches) {
              matchedKeys.push(liveKey);
            }
          }
          if (completedItemId) {
            const taskId = sanitizeTaskId("shell", completedItemId);
            const knownDiskShell = Boolean(
              this.activeTails
                .get(threadId)
                ?.normalizer.getProjectedDiskTasks()
                .some((t) => t.kind === "shell" && t.id === taskId),
            );
            const isBgShell =
              matchedKeys.length > 0 ||
              knownDiskShell ||
              runtime.confirmedBgShellTaskIds.has(taskId) ||
              item?.isBackground === true ||
              item?.is_background === true ||
              item?.background === true;
            if (isBgShell) {
              runtime.confirmedBgShellTaskIds.add(taskId);
              if (completedOutput) {
                this.reconcileCodexCompletedOutput(
                  runtime,
                  taskId,
                  completedOutput,
                );
              }
            } else {
              // Discard transient outputDelta buffers for ordinary foreground commands.
              runtime.taskOutputBuffers.delete(taskId);
              runtime.confirmedBgShellTaskIds.delete(taskId);
            }
          }
          if (
            completedItemId &&
            !runtime.bgTerminalsListUnsupported &&
            (matchedKeys.length > 0 ||
              runtime.bgPollChain !== undefined ||
              runtime.liveBgTerminals.size > 0)
          ) {
            runtime.bgShellCompletedSeq += 1;
            runtime.completedBgShellSeqByKey.set(
              completedItemId,
              runtime.bgShellCompletedSeq,
            );
          }
          if (
            matchedKeys.length > 0 &&
            this.retireStaleCodexLiveShells(runtime, matchedKeys)
          ) {
            this.publishTaskSnapshot(threadId);
          }
        }
        if (runtime.mode === "managed" && itemType === "subagentactivity") {
          const childId =
            asString(item?.agentThreadId) ?? asString(item?.agent_thread_id);
          const kind = asString(item?.kind)?.toLowerCase();
          const agentPath =
            asString(item?.agentPath) ?? asString(item?.agent_path);
          if (childId && childId !== threadId) {
            const existingChild = runtime.childThreads.get(childId);
            const label =
              existingChild?.label ??
              this.resolveCachedChildLabel(runtime, childId) ??
              agentPath;
            if (kind === "started") {
              const nowIso = new Date(this.now()).toISOString();
              runtime.childThreads.set(childId, {
                ...(existingChild ?? {
                  status: "running",
                  active: true,
                  fileChangePathsByItemId: new Map(),
                }),
                ...(label ? { label } : {}),
                ...(agentPath ? { agentPath } : {}),
                status: "running",
                active: true,
                lastOutcome: undefined,
                outcomeUpdatedAtMs: undefined,
                startedAt: nowIso,
                endedAt: undefined,
              });
              runtime.backgroundTasks.upsertTask({
                id: childId,
                kind: "subagent",
                ...(label ? { label } : {}),
              });
              this.scheduleActivitySessionEmit(runtime);
              this.publishTaskSnapshot(threadId);
            } else if (
              kind === "completed" ||
              kind === "failed" ||
              kind === "cancelled" ||
              kind === "canceled" ||
              kind === "interrupted"
            ) {
              const nowMs = this.now();
              const outcome: "completed" | "failed" | "cancelled" =
                kind === "failed"
                  ? "failed"
                  : kind === "completed"
                    ? "completed"
                    : "cancelled";
              existingChild?.fileChangePathsByItemId.clear();
              runtime.childThreads.set(childId, {
                ...(existingChild ?? {
                  status: "idle",
                  active: false,
                  fileChangePathsByItemId: new Map(),
                }),
                ...(label ? { label } : {}),
                ...(agentPath ? { agentPath } : {}),
                activeTurnId: undefined,
                status: outcome === "failed" ? "error" : "idle",
                active: false,
                lastOutcome: outcome,
                outcomeUpdatedAtMs: nowMs,
                endedAt: new Date(nowMs).toISOString(),
              });
              const { becameEmpty } =
                runtime.backgroundTasks.completeTask(childId);
              if (
                (becameEmpty || !runtime.idleTimer) &&
                runtime.status !== "running" &&
                !runtime.activeTurnId &&
                this.getPendingInteractions(threadId).length === 0
              ) {
                this.scheduleIdleRelease(runtime);
              }
              this.scheduleActivitySessionEmit(runtime);
              this.publishTaskSnapshot(threadId);
            }
          }
        }
        this.triggerImmediateTailPoll(threadId);
        break;
      }

      case "serverRequest/resolved": {
        const resolvedRpcId = rec.requestId;
        if (
          typeof resolvedRpcId === "string" ||
          typeof resolvedRpcId === "number"
        ) {
          for (const [reqId, entry] of this.pendingInteractions) {
            if (
              entry.client === client &&
              (entry.nativeId === threadId ||
                entry.childThreadId === threadId) &&
              entry.rpcId === resolvedRpcId
            ) {
              this.pendingInteractions.delete(reqId);
              this.emitInteractionResolved(
                entry.nativeId,
                reqId,
                "resolved_elsewhere",
              );
              if (
                runtime.status !== "running" &&
                !runtime.activeTurnId &&
                this.getPendingInteractions(entry.nativeId).length === 0
              ) {
                this.scheduleIdleRelease(runtime);
              }
              void this.emitSessionUpdateForThread(entry.nativeId);
              if (entry.childThreadId) {
                this.publishTaskSnapshot(entry.nativeId);
              }
              break;
            }
          }
        }
        break;
      }

      default:
        break;
    }
  }

  private handleManagedChildNotification(
    parentRuntime: ThreadRuntimeState,
    client: CodexAppServerClient,
    childThreadId: string,
    method: string,
    rec: Record<string, unknown>,
  ): void {
    const parentId = parentRuntime.nativeId;
    const ensureChild = (): CodexChildThreadState => {
      let state = parentRuntime.childThreads.get(childThreadId);
      if (!state) {
        const label = this.resolveCachedChildLabel(
          parentRuntime,
          childThreadId,
        );
        state = {
          ...(label ? { label } : {}),
          status: "idle",
          active: false,
          fileChangePathsByItemId: new Map(),
        };
        parentRuntime.childThreads.set(childThreadId, state);
      }
      return state;
    };

    switch (method) {
      case "turn/started": {
        const turn = asRecord(rec.turn);
        const turnId = asString(turn?.id) ?? asString(rec.turnId);
        const child = ensureChild();
        child.activeTurnId = turnId ?? child.activeTurnId;
        child.status = "running";
        child.active = true;
        child.lastOutcome = undefined;
        child.outcomeUpdatedAtMs = undefined;
        child.startedAt =
          isoFromEpochMs(turn?.startedAt) ?? new Date(this.now()).toISOString();
        child.endedAt = undefined;
        parentRuntime.backgroundTasks.upsertTask({
          id: childThreadId,
          kind: "subagent",
          ...(child.label ? { label: child.label } : {}),
        });
        this.scheduleActivitySessionEmit(parentRuntime);
        this.publishTaskSnapshot(parentId);
        break;
      }

      case "turn/completed": {
        const turn = asRecord(rec.turn);
        const turnStatus = asString(turn?.status)?.toLowerCase();
        const child = ensureChild();
        const outcome: "completed" | "failed" | "cancelled" =
          turnStatus === "failed" || turnStatus === "error"
            ? "failed"
            : turnStatus === "interrupted" ||
                turnStatus === "cancelled" ||
                turnStatus === "canceled"
              ? "cancelled"
              : "completed";
        const endedIso =
          isoFromEpochMs(turn?.completedAt) ??
          new Date(this.now()).toISOString();
        const endedMs = Date.parse(endedIso);
        child.activeTurnId = undefined;
        child.status = outcome === "failed" ? "error" : "idle";
        child.active = false;
        child.lastOutcome = outcome;
        child.outcomeUpdatedAtMs = Number.isFinite(endedMs)
          ? endedMs
          : this.now();
        child.endedAt = endedIso;
        child.fileChangePathsByItemId.clear();
        const { becameEmpty } =
          parentRuntime.backgroundTasks.completeTask(childThreadId);
        if (
          (becameEmpty || !parentRuntime.idleTimer) &&
          parentRuntime.status !== "running" &&
          !parentRuntime.activeTurnId &&
          this.getPendingInteractions(parentId).length === 0
        ) {
          this.scheduleIdleRelease(parentRuntime);
        }
        this.scheduleActivitySessionEmit(parentRuntime);
        this.publishTaskSnapshot(parentId);
        break;
      }

      case "thread/status/changed": {
        const statusObj = asRecord(rec.status);
        const type = asString(statusObj?.type);
        const child = ensureChild();
        if (type === "active") {
          const wasActive = child.active;
          child.status = "running";
          child.active = true;
          if (!wasActive) {
            child.lastOutcome = undefined;
            child.outcomeUpdatedAtMs = undefined;
            child.startedAt = new Date(this.now()).toISOString();
            child.endedAt = undefined;
          } else {
            child.startedAt =
              child.startedAt ?? new Date(this.now()).toISOString();
            child.endedAt = undefined;
          }
          parentRuntime.backgroundTasks.upsertTask({
            id: childThreadId,
            kind: "subagent",
            ...(child.label ? { label: child.label } : {}),
          });
          this.scheduleActivitySessionEmit(parentRuntime);
          this.publishTaskSnapshot(parentId);
        } else if (
          type === "idle" ||
          type === "notLoaded" ||
          type === "systemError"
        ) {
          const nowMs = this.now();
          child.activeTurnId = undefined;
          child.active = false;
          if (type === "systemError") {
            child.status = "error";
            child.lastOutcome = "failed";
            child.outcomeUpdatedAtMs = nowMs;
            child.endedAt = new Date(nowMs).toISOString();
          } else {
            // Do NOT overwrite an explicit `lastOutcome` (`failed` / `cancelled` /
            // `completed`) recorded by `turn/completed` or `SubAgentActivity` when
            // a trailing `thread/status/changed: idle` arrives.
            if (child.lastOutcome !== "failed") {
              child.status = "idle";
            }
            child.endedAt = child.endedAt ?? new Date(nowMs).toISOString();
          }
          child.fileChangePathsByItemId.clear();
          const { becameEmpty } =
            parentRuntime.backgroundTasks.completeTask(childThreadId);
          if (
            (becameEmpty || !parentRuntime.idleTimer) &&
            parentRuntime.status !== "running" &&
            !parentRuntime.activeTurnId &&
            this.getPendingInteractions(parentId).length === 0
          ) {
            this.scheduleIdleRelease(parentRuntime);
          }
          this.scheduleActivitySessionEmit(parentRuntime);
          this.publishTaskSnapshot(parentId);
        }
        break;
      }

      case "item/started": {
        const item = asRecord(rec.item);
        const itemId = asString(item?.id);
        const itemType = asString(item?.type)?.toLowerCase();
        if (itemId && itemType === "filechange") {
          const paths = extractFilePathsFromChanges(item?.changes);
          if (paths.length > 0) {
            ensureChild().fileChangePathsByItemId.set(itemId, paths);
          }
        }
        parentRuntime.backgroundTasks.touchActivity();
        break;
      }

      case "item/fileChange/patchUpdated": {
        const itemId = asString(rec.itemId);
        if (itemId) {
          const paths = extractFilePathsFromChanges(rec.changes);
          if (paths.length > 0) {
            ensureChild().fileChangePathsByItemId.set(itemId, paths);
          }
        }
        parentRuntime.backgroundTasks.touchActivity();
        break;
      }

      case "item/commandExecution/outputDelta": {
        const itemId = asString(rec.itemId) ?? asString(rec.item_id);
        const delta =
          asString(rec.delta) ??
          asString(rec.outputDelta) ??
          asString(rec.text);
        if (itemId && delta) {
          this.appendCodexTaskOutput(
            parentRuntime,
            sanitizeTaskId("shell", `${childThreadId}:${itemId}`),
            delta,
          );
          parentRuntime.backgroundTasks.touchActivity();
        }
        break;
      }

      case "item/completed": {
        const item = asRecord(rec.item);
        const itemType = asString(item?.type)?.toLowerCase();
        if (itemType === "commandexecution") {
          const completedItemId = asString(item?.id);
          const completedOutput =
            asString(item?.aggregatedOutput) ??
            asString(item?.aggregated_output);
          const completedPid =
            asString(item?.processId) ?? asString(item?.process_id);
          const matchedKeys: string[] = [];
          for (const [liveKey, liveShell] of Array.from(
            parentRuntime.liveBgTerminals.entries(),
          )) {
            if (liveShell.threadId !== childThreadId) {
              continue;
            }
            const matches = completedItemId
              ? liveShell.nativeTaskId === completedItemId ||
                liveKey === `${childThreadId}:${completedItemId}`
              : Boolean(completedPid && liveShell.processId === completedPid);
            if (matches) {
              matchedKeys.push(liveKey);
            }
          }
          if (completedItemId) {
            const taskId = sanitizeTaskId(
              "shell",
              `${childThreadId}:${completedItemId}`,
            );
            const knownDiskShell = Boolean(
              this.activeTails
                .get(parentId)
                ?.normalizer.getProjectedDiskTasks()
                .some((t) => t.kind === "shell" && t.id === taskId),
            );
            const isBgShell =
              matchedKeys.length > 0 ||
              knownDiskShell ||
              parentRuntime.confirmedBgShellTaskIds.has(taskId) ||
              item?.isBackground === true ||
              item?.is_background === true ||
              item?.background === true;
            if (isBgShell) {
              parentRuntime.confirmedBgShellTaskIds.add(taskId);
              if (completedOutput) {
                this.reconcileCodexCompletedOutput(
                  parentRuntime,
                  taskId,
                  completedOutput,
                );
              }
            } else {
              parentRuntime.taskOutputBuffers.delete(taskId);
              parentRuntime.confirmedBgShellTaskIds.delete(taskId);
            }
          }
          if (
            completedItemId &&
            !parentRuntime.bgTerminalsListUnsupported &&
            (matchedKeys.length > 0 ||
              parentRuntime.bgPollChain !== undefined ||
              parentRuntime.liveBgTerminals.size > 0)
          ) {
            parentRuntime.bgShellCompletedSeq += 1;
            parentRuntime.completedBgShellSeqByKey.set(
              `${childThreadId}:${completedItemId}`,
              parentRuntime.bgShellCompletedSeq,
            );
          }
          if (
            matchedKeys.length > 0 &&
            this.retireStaleCodexLiveShells(parentRuntime, matchedKeys)
          ) {
            this.publishTaskSnapshot(parentId);
          }
        }
        parentRuntime.backgroundTasks.touchActivity();
        break;
      }

      case "serverRequest/resolved": {
        const resolvedRpcId = rec.requestId;
        if (
          typeof resolvedRpcId === "string" ||
          typeof resolvedRpcId === "number"
        ) {
          for (const [reqId, entry] of this.pendingInteractions) {
            if (
              entry.client === client &&
              entry.nativeId === parentId &&
              entry.childThreadId === childThreadId &&
              entry.rpcId === resolvedRpcId
            ) {
              this.pendingInteractions.delete(reqId);
              this.emitInteractionResolved(
                parentId,
                reqId,
                "resolved_elsewhere",
              );
              if (
                parentRuntime.status !== "running" &&
                !parentRuntime.activeTurnId &&
                this.getPendingInteractions(parentId).length === 0
              ) {
                this.scheduleIdleRelease(parentRuntime);
              }
              void this.emitSessionUpdateForThread(parentId);
              this.publishTaskSnapshot(parentId);
              break;
            }
          }
        }
        break;
      }

      default:
        break;
    }
  }

  private handleRuntimeServerRequest(
    client: CodexAppServerClient,
    connSeq: number,
    defaultNativeId: string | undefined,
    req: CodexServerRequestMessage,
  ): void {
    const rec = asRecord(req.params);
    const rawThreadId = asString(rec?.threadId);
    const isManagedChildRequest =
      client.mode === "managed" &&
      Boolean(defaultNativeId) &&
      Boolean(rawThreadId) &&
      rawThreadId !== defaultNativeId;
    const ownerNativeId = isManagedChildRequest
      ? defaultNativeId!
      : (rawThreadId ?? defaultNativeId);
    const childThreadId = isManagedChildRequest ? rawThreadId : undefined;

    if (
      !ownerNativeId ||
      (req.method !== "item/commandExecution/requestApproval" &&
        req.method !== "item/fileChange/requestApproval" &&
        req.method !== "item/tool/requestUserInput")
    ) {
      logger.warn(
        `Unsupported Codex server request "${req.method}" (id=${String(req.id)}); replying with JSON-RPC error`,
      );
      client.respondError(
        req.id,
        JSON_RPC_ERROR_METHOD_NOT_FOUND,
        `Agent Maestro Podium does not support server request: ${req.method}`,
      );
      return;
    }

    const runtime = this.runtimes.get(ownerNativeId);
    const turnId = asString(rec?.turnId);
    let origin: PendingInteraction["origin"];
    if (runtime) {
      this.clearIdleTimer(runtime);
      if (childThreadId) {
        const existingChild = runtime.childThreads.get(childThreadId);
        const label =
          existingChild?.label ??
          this.resolveCachedChildLabel(runtime, childThreadId);
        runtime.childThreads.set(childThreadId, {
          ...(existingChild ?? {
            status: "running",
            active: true,
            fileChangePathsByItemId: new Map(),
          }),
          ...(label ? { label } : {}),
          ...(turnId ? { activeTurnId: turnId } : {}),
          status: "running",
          active: true,
        });
        runtime.backgroundTasks.upsertTask({
          id: childThreadId,
          kind: "subagent",
          ...(label ? { label } : {}),
        });
        origin = {
          taskId: sanitizeTaskId("sub", childThreadId),
          childSessionId: makeSessionId("codex", childThreadId),
          ...(label ? { label } : {}),
        };
      } else if (turnId && !runtime.activeTurnId) {
        runtime.activeTurnId = turnId;
      }
    } else if (childThreadId) {
      origin = {
        taskId: sanitizeTaskId("sub", childThreadId),
        childSessionId: makeSessionId("codex", childThreadId),
      };
    }

    const requestId = `${ownerNativeId}:${connSeq}:${String(req.id)}`;
    const sessionId = makeSessionId("codex", ownerNativeId);
    const ts = new Date(this.now()).toISOString();

    let pending: PendingInteraction;

    if (req.method === "item/commandExecution/requestApproval") {
      const command = asString(rec?.command);
      const cwd = asString(rec?.cwd);
      const reason = asString(rec?.reason);
      const kindFlag = asString(rec?.kind);
      // Human checkpoints only permit accept / decline / cancel (no session grant).
      const defaultActions: ApprovalAction[] =
        kindFlag === "humanCommand"
          ? ["accept", "decline", "cancel"]
          : ["accept", "accept_session", "decline", "cancel"];
      const actions = parseCodexApprovalActions(
        rec?.availableDecisions,
        defaultActions,
      );

      pending = {
        requestId,
        sessionId,
        ...(turnId ? { turnId } : {}),
        ts,
        kind: "command_approval",
        title: "Approve command execution",
        ...(command ? { command } : {}),
        ...(cwd ? { cwd } : {}),
        ...(reason ? { reason } : {}),
        actions,
        ...(origin ? { origin } : {}),
      };
    } else if (req.method === "item/fileChange/requestApproval") {
      const itemId = asString(rec?.itemId);
      const reason = asString(rec?.reason);
      const grantRoot = asString(rec?.grantRoot);
      const cachedPaths = itemId
        ? childThreadId
          ? runtime?.childThreads
              .get(childThreadId)
              ?.fileChangePathsByItemId.get(itemId)
          : runtime?.fileChangePathsByItemId.get(itemId)
        : undefined;
      const detail = cachedPaths?.length
        ? cachedPaths.join("\n")
        : grantRoot
          ? `Directory: ${grantRoot}`
          : undefined;
      const actions = parseCodexApprovalActions(rec?.availableDecisions, [
        "accept",
        "accept_session",
        "decline",
        "cancel",
      ]);

      pending = {
        requestId,
        sessionId,
        ...(turnId ? { turnId } : {}),
        ts,
        kind: "file_change_approval",
        title: "Approve file changes",
        ...(detail ? { detail } : {}),
        ...(reason ? { reason } : {}),
        actions,
        ...(origin ? { origin } : {}),
      };
    } else {
      const questions = parseUserInputQuestions(rec?.questions);
      pending = {
        requestId,
        sessionId,
        ...(turnId ? { turnId } : {}),
        ts,
        kind: "user_input",
        title: questions[0]?.header || "Input requested",
        questions,
        ...(origin ? { origin } : {}),
      };
    }

    this.pendingInteractions.set(requestId, {
      pending,
      nativeId: ownerNativeId,
      ...(childThreadId ? { childThreadId } : {}),
      client,
      rpcId: req.id,
      method: req.method,
    });

    this.onEventCb?.(ownerNativeId, {
      kind: "interaction_request",
      interaction: pending,
    });
    if (childThreadId) {
      this.publishTaskSnapshot(ownerNativeId);
    }
    void this.emitSessionUpdateForThread(ownerNativeId);
  }

  private handleClientClosed(
    client: CodexAppServerClient,
    reason?: string,
  ): void {
    logger.debug(`Codex app-server client closed (${reason ?? "normal"})`);

    if (this.daemonClient === client) {
      this.daemonClient = undefined;
    }

    const affectedThreads = new Set<string>();
    const crashedRunningThreads = new Set<string>();
    for (const [nativeId, runtime] of this.runtimes) {
      if (runtime.client === client) {
        this.clearIdleTimer(runtime);
        this.clearActivityEmitTimer(runtime);
        runtime.backgroundTasks.clear();
        runtime.childThreads.clear();
        runtime.liveBgTerminals.clear();
        runtime.lastEmittedActivity = undefined;
        if (runtime.status === "running") {
          crashedRunningThreads.add(nativeId);
        }
        if (runtime.mode === "managed") {
          this.carryUnpersistedSettingsToPending(runtime);
        }
        this.runtimes.delete(nativeId);
        this.runtimeConfigSnapshots.delete(nativeId);
        if (runtime.mode === "managed") {
          this.retainClosingGuard(nativeId, client);
        }
        affectedThreads.add(nativeId);
      }
    }

    for (const [reqId, entry] of Array.from(
      this.pendingInteractions.entries(),
    )) {
      if (entry.client === client) {
        this.pendingInteractions.delete(reqId);
        this.emitInteractionResolved(entry.nativeId, reqId, "expired");
        if (client.mode === "managed") {
          this.retainClosingGuard(entry.nativeId, client);
        }
        affectedThreads.add(entry.nativeId);
      }
    }

    if (this.silentClosingClients.has(client)) {
      return;
    }

    for (const nativeId of affectedThreads) {
      const terminalError = crashedRunningThreads.has(nativeId)
        ? (reason ?? "Codex process closed unexpectedly")
        : undefined;
      void this.handlePostRuntimeClose(nativeId, terminalError);
    }
  }

  private async hasNonEmptyDiskRollout(nativeId: string): Promise<boolean> {
    const filePath = await this.resolveFilePath(nativeId);
    if (!filePath) {
      return false;
    }
    return this.isNonEmptyRegularFile(filePath);
  }

  private async reconcileFilelessTurnFailure(
    nativeId: string,
    runtime: ThreadRuntimeState,
    failureReason: string,
  ): Promise<void> {
    const hasDisk = await this.hasNonEmptyDiskRollout(nativeId);
    if (this.disposed || this.runtimes.get(nativeId) !== runtime) {
      return;
    }
    if (runtime.status !== "error" || runtime.activeTurnId) {
      return;
    }
    if (!hasDisk && this.createdSessions.has(nativeId)) {
      this.clearIdleTimer(runtime);
      this.clearActivityEmitTimer(runtime);
      runtime.backgroundTasks.clear();
      runtime.childThreads.clear();
      runtime.liveBgTerminals.clear();
      runtime.lastEmittedActivity = undefined;
      this.runtimes.delete(nativeId);
      this.runtimeConfigSnapshots.delete(nativeId);
      this.retainClosingGuard(nativeId, runtime.client);
      runtime.client.close();
      await this.handlePostRuntimeClose(nativeId, failureReason);
      return;
    }
    if (this.getPendingInteractions(nativeId).length === 0) {
      this.scheduleIdleRelease(runtime);
    }
    this.triggerImmediateTailPoll(nativeId);
    await this.emitSessionUpdateForThread(nativeId);
  }

  private async handlePostRuntimeClose(
    nativeId: string,
    terminalError?: string,
  ): Promise<void> {
    if (this.disposed) {
      return;
    }
    const effectiveError =
      terminalError ?? this.lastErrorBySession.get(nativeId);
    const created = this.createdSessions.get(nativeId);
    if (created) {
      const hasDisk = await this.hasNonEmptyDiskRollout(nativeId);
      if (this.disposed || this.runtimes.has(nativeId)) {
        return;
      }
      if (!hasDisk) {
        const wasCreated = this.createdSessions.delete(nativeId);
        this.activeTails.delete(nativeId);
        this.idToPath.delete(nativeId);
        this.lastErrorBySession.delete(nativeId);
        if (wasCreated) {
          this.onSessionCb?.({
            type: "session_removed",
            sessionId: makeSessionId("codex", nativeId),
            ...(effectiveError ? { reason: effectiveError } : {}),
          });
        }
        return;
      }
    }
    if (effectiveError) {
      this.lastErrorBySession.set(nativeId, effectiveError);
    }
    this.publishTaskSnapshot(nativeId);
    await this.emitSessionUpdateForThread(nativeId);
    this.scheduleQueueStateRefresh(nativeId, { onlyIfViewed: true });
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
        sessionId: makeSessionId("codex", nativeId),
        outcome,
      },
    });
  }

  private triggerImmediateTailPoll(nativeId: string): void {
    const active = this.activeTails.get(nativeId);
    if (active) {
      void this.pollActiveTail(active, true);
      return;
    }
    if (
      this.viewedNativeIds.has(nativeId) ||
      this.createdSessions.has(nativeId)
    ) {
      void this.ensureActiveTail(nativeId, {
        emitInitial: this.viewedNativeIds.has(nativeId),
      });
    }
  }

  private clearIdleTimer(runtime: ThreadRuntimeState): void {
    runtime.idleScheduleSeq += 1;
    if (runtime.idleTimer) {
      clearTimeout(runtime.idleTimer);
      runtime.idleTimer = undefined;
    }
  }

  private carryUnpersistedSettingsToPending(
    runtime: ThreadRuntimeState,
    options?: { preferCarried?: boolean },
  ): void {
    if (!runtime.unpersistedSettings) {
      return;
    }
    const activeForConfig = this.activeTails.get(runtime.nativeId);
    const diskConfig = activeForConfig?.initialized
      ? activeForConfig.session.config
      : this.idToPath.get(runtime.nativeId)
        ? this.metaCache.get(this.idToPath.get(runtime.nativeId)!)?.session
            .config
        : undefined;
    const carry: SessionConfig = {};
    if (
      runtime.unpersistedSettings.model &&
      runtime.unpersistedSettings.model !== diskConfig?.model
    ) {
      carry.model = runtime.unpersistedSettings.model;
    }
    if (
      runtime.unpersistedSettings.effort &&
      runtime.unpersistedSettings.effort !== diskConfig?.effort
    ) {
      carry.effort = runtime.unpersistedSettings.effort;
    }
    if (
      runtime.unpersistedSettings.permissionMode &&
      runtime.unpersistedSettings.permissionMode !== diskConfig?.permissionMode
    ) {
      carry.permissionMode = runtime.unpersistedSettings.permissionMode;
    }
    if (Object.keys(carry).length > 0) {
      const currentPending = this.pendingConfigOverrides.get(runtime.nativeId);
      const nextPending = options?.preferCarried
        ? mergeConfigValues(currentPending, carry)
        : mergeConfigValues(carry, currentPending);
      if (nextPending) {
        this.pendingConfigOverrides.set(runtime.nativeId, nextPending);
      }
    }
  }

  private scheduleIdleRelease(runtime: ThreadRuntimeState): void {
    if (runtime.mode !== "managed") {
      return;
    }
    this.clearIdleTimer(runtime);
    const scheduleSeq = runtime.idleScheduleSeq;
    const expectedConnSeq = runtime.connSeq;
    const isSupersededOrBlocked = (): boolean =>
      this.disposed ||
      this.runtimes.get(runtime.nativeId) !== runtime ||
      runtime.connSeq !== expectedConnSeq ||
      runtime.idleScheduleSeq !== scheduleSeq ||
      runtime.idleTimer !== undefined ||
      !runtime.client.isOpen ||
      runtime.status === "running" ||
      Boolean(runtime.activeTurnId) ||
      (this.sendAdmissions.get(runtime.nativeId) ?? 0) > 0 ||
      this.pendingRuntimes.has(runtime.nativeId) ||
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
          this.scheduleIdleRelease(runtime);
        }
        return;
      }
      runtime.idleReleaseInFlight = true;
      let pollRes: {
        status: "ok" | "unsupported" | "error";
        changed: boolean;
        becameEmpty: boolean;
      } = { status: "ok", changed: false, becameEmpty: false };
      try {
        pollRes = await this.pollCodexBackgroundTerminals(runtime);
      } finally {
        runtime.idleReleaseInFlight = false;
      }

      if (isSupersededOrBlocked()) {
        return;
      }

      // On transient RPC failure or malformed response, preserve existing
      // tracker state and retry up to a bounded limit instead of treating the
      // failed probe as an authoritative empty snapshot.
      // - When no shells are confirmed, release after `CODEX_BG_TERMINALS_MAX_IDLE_ERRORS`
      //   consecutive failures (preserving any active child subagents).
      // - When a prior successful poll confirmed running shells, keep deferring
      //   until either a poll succeeds or `CODEX_BG_SHELL_ERROR_CEILING_MS` (30 min)
      //   has elapsed since the last successful poll (avoiding killing confirmed
      //   commands on a brief RPC outage while still bounding permanent failure).
      if (pollRes.status === "error") {
        const nextErrors = (runtime.bgPollErrorCount ?? 0) + 1;
        runtime.bgPollErrorCount = nextErrors;
        const hasConfirmedShells =
          (runtime.backgroundTasks.toActivitySummary()?.backgroundRunning ??
            0) > 0;
        const sinceLastSuccess =
          runtime.lastBgPollSuccessAtMs !== undefined
            ? this.now() - runtime.lastBgPollSuccessAtMs
            : CODEX_BG_SHELL_ERROR_CEILING_MS;
        if (
          nextErrors < CODEX_BG_TERMINALS_MAX_IDLE_ERRORS ||
          (hasConfirmedShells &&
            sinceLastSuccess < CODEX_BG_SHELL_ERROR_CEILING_MS)
        ) {
          if (this.managedIdleTimeoutMs > 0) {
            this.scheduleIdleRelease(runtime);
          }
          return;
        }
        runtime.bgPollErrorCount = 0;
        runtime.liveBgTerminals.clear();
        runtime.completedBgShellSeqByKey.clear();
        const clearedShells = runtime.backgroundTasks.reconcileTasks(
          [],
          CODEX_SHELL_SCOPE,
        );
        if (clearedShells.changed) {
          this.scheduleActivitySessionEmit(runtime);
        }
        this.publishTaskSnapshot(runtime.nativeId);
        if (runtime.backgroundTasks.hasActiveWork()) {
          logger.warn(
            `Codex thread/backgroundTerminals/list failed ${nextErrors} consecutive times for ${runtime.nativeId}; keeping runtime alive for active child subagents`,
          );
        } else {
          logger.warn(
            `Codex thread/backgroundTerminals/list failed ${nextErrors} consecutive times for ${runtime.nativeId}; releasing idle managed runtime`,
          );
        }
      }

      // Defer release while authoritative live background terminals or child
      // subagent threads remain active, and restart a full idle window once
      // the last tracked background task finishes (wake-up race protection).
      if (
        runtime.backgroundTasks.hasActiveWork() ||
        (pollRes.status !== "error" && pollRes.becameEmpty)
      ) {
        if (this.managedIdleTimeoutMs > 0) {
          this.scheduleIdleRelease(runtime);
        }
        return;
      }

      logger.debug(
        `Releasing idle managed Codex app-server for thread ${runtime.nativeId}`,
      );
      this.clearIdleTimer(runtime);
      this.clearActivityEmitTimer(runtime);
      runtime.backgroundTasks.clear();
      runtime.childThreads.clear();
      runtime.liveBgTerminals.clear();
      runtime.lastEmittedActivity = undefined;
      this.carryUnpersistedSettingsToPending(runtime);
      this.runtimes.delete(runtime.nativeId);
      this.runtimeConfigSnapshots.delete(runtime.nativeId);
      this.retainClosingGuard(runtime.nativeId, runtime.client);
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

  private translateRpcError(error: unknown): AgentControlError {
    if (error instanceof AgentControlError) {
      return error;
    }
    if (isActiveWriterError(error)) {
      return new AgentControlError("session_busy", BUSY_LOCK_REASON);
    }
    if (isUnsupportedMethodError(error)) {
      return new AgentControlError(
        "unsupported",
        error instanceof Error ? error.message : "Unsupported operation",
      );
    }
    return new AgentControlError(
      "runtime_unavailable",
      error instanceof Error ? error.message : String(error),
    );
  }

  watchSession(nativeId: string): void {
    this.acquireWatch(nativeId);
  }

  unwatchSession(nativeId: string): void {
    this.releaseWatch(nativeId);
  }

  startWatching(
    onSession: (delta: SessionDelta) => void,
    onEvent: (nativeId: string, event: SessionStreamEvent) => void,
  ): void {
    this.onSessionCb = (delta) => {
      if (!isConfirmedSubagentSession(delta.session)) {
        onSession(delta);
      }
    };
    this.onEventCb = (nativeId, event) => {
      onEvent(nativeId, event);
    };
    if (this.watching) {
      return;
    }
    void this.isCrossOsHomeCanonical().catch(() => undefined);
    this.watching = true;
    this.refreshBoundedDirWatchers();
    void this.refreshSessionIndex();

    this.fallbackPollTimer = setInterval(() => {
      void this.runFallbackPoll();
    }, this.fallbackPollMs);
    this.fallbackPollTimer.unref();
  }

  // Yield newest paths first so each caller can stop at its own limit.
  private async *recentRolloutCandidates(
    sessionsRoot: string,
  ): AsyncGenerator<RolloutCandidate> {
    const years = await listSortedSubdirsDesc(sessionsRoot);

    for (const year of years) {
      const yearDir = path.join(sessionsRoot, year);
      const months = await listSortedSubdirsDesc(yearDir);
      for (const month of months) {
        const monthDir = path.join(yearDir, month);
        const days = await listSortedSubdirsDesc(monthDir);
        for (const day of days) {
          const dayDir = path.join(monthDir, day);
          const names = await listRolloutFilesDesc(dayDir);
          const dayRevisions = groupDayRevisions(names);
          for (const name of names) {
            yield { filePath: path.join(dayDir, name), dayRevisions };
          }
        }
      }
    }
  }

  private async collectMainSessions(
    sessionsRoot: string,
    limit: number,
  ): Promise<Map<string, UnifiedSession>> {
    const sessions = new Map<string, UnifiedSession>();
    for await (const { filePath, dayRevisions } of this.recentRolloutCandidates(
      sessionsRoot,
    )) {
      const revision = rolloutRevision(filePath);
      if (revision && sessions.has(revision.threadId)) {
        continue;
      }
      const indexed = await this.indexFileMetadata(filePath, dayRevisions);
      if (!indexed) {
        continue;
      }
      const active = this.activeTails.get(indexed.nativeId);
      if (active && active.filePath !== indexed.filePath) {
        await this.pollActiveTail(
          active,
          this.viewedNativeIds.has(indexed.nativeId),
        );
      }
      const session = active?.initialized ? active.session : indexed.session;
      if (session.source === "subagent") {
        continue;
      }
      sessions.set(indexed.nativeId, session);
      if (sessions.size >= limit) {
        break;
      }
    }
    return sessions;
  }

  private async isNonEmptyRegularFile(filePath: string): Promise<boolean> {
    try {
      const st = await fsPromises.lstat(filePath);
      return st.isFile() && !st.isSymbolicLink() && st.size > 0;
    } catch {
      return false;
    }
  }

  // Several reverts can share one timestamp. UUID order says nothing about
  // ancestry, so use the existing newest-first order only among leaf revisions.
  private async latestRevisionInDay(
    file: IndexedFile,
    names?: readonly string[],
  ): Promise<IndexedFile> {
    const dir = path.dirname(file.filePath);
    const candidates = new Map<string, IndexedFile>();
    const parents = new Set<string>();
    for (const name of names ?? (await listRolloutFilesDesc(dir))) {
      const revision = rolloutRevision(name);
      if (revision?.threadId !== file.nativeId) {
        continue;
      }
      const candidate = path.join(dir, name);
      const indexed =
        candidate === file.filePath
          ? file
          : await this.readFileMetadata(candidate);
      if (!indexed || indexed.nativeId !== file.nativeId) {
        continue;
      }
      candidates.set(revision.storageId, indexed);
      if (indexed.historyParentId) {
        parents.add(indexed.historyParentId);
      }
    }
    for (const [storageId, candidate] of candidates) {
      if (!parents.has(storageId)) {
        return candidate;
      }
    }
    return candidates.values().next().value ?? file;
  }

  private async indexFileMetadata(
    filePath: string,
    dayRevisions?: DayRevisions,
  ): Promise<IndexedFile | undefined> {
    const startDeleteEpoch = this.deleteEpoch;
    let indexed = await this.readFileMetadata(filePath);
    if (!indexed) {
      return;
    }
    const { nativeId } = indexed;
    if ((this.lastDeletedEpoch.get(nativeId) ?? 0) > startDeleteEpoch) {
      if (this.metaCache.get(filePath) === indexed) {
        this.metaCache.delete(filePath);
      }
      return;
    }
    // Native selection wins even when its replacement is not yet readable.
    const selected = selectedRolloutName(this.getCodexHome(), nativeId);
    if (selected) {
      if (rolloutRevision(filePath) || dayRevisions?.has(nativeId)) {
        this.revisedThreads.add(nativeId);
      }
      if (selected !== path.basename(filePath)) {
        return;
      }
    } else {
      const current = this.idToPath.get(nativeId);
      if (
        current &&
        rolloutRevision(current) &&
        path.dirname(current) > path.dirname(filePath)
      ) {
        return;
      }
      if (!dayRevisions || dayRevisions.has(nativeId)) {
        indexed = await this.latestRevisionInDay(
          indexed,
          dayRevisions?.get(nativeId),
        );
      }
      if ((this.lastDeletedEpoch.get(nativeId) ?? 0) > startDeleteEpoch) {
        // Do not update `revisedThreads` or evict `indexed.filePath` here:
        // `latestRevisionInDay` may have returned a replacement entry created
        // after deletion, whereas stale disk reads started before deletion are
        // discarded inside `readFileMetadata`.
        return;
      }
      if (rolloutRevision(indexed.filePath)) {
        this.revisedThreads.add(nativeId);
      } else if (current && rolloutRevision(current)) {
        return;
      }
    }
    this.idToPath.set(nativeId, indexed.filePath);
    return indexed;
  }

  private async readFileMetadata(
    filePath: string,
  ): Promise<IndexedFile | undefined> {
    const startDeleteEpoch = this.deleteEpoch;
    let stat;
    try {
      stat = await fsPromises.lstat(filePath);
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

    if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0) {
      const existing = this.metaCache.get(filePath);
      if (existing) {
        this.metaCache.delete(filePath);
        if (this.idToPath.get(existing.nativeId) === filePath) {
          this.idToPath.delete(existing.nativeId);
        }
      }
      return undefined;
    }

    const nowMs = this.now();
    const cached = this.metaCache.get(filePath);
    if (
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size
    ) {
      // Refresh running->idle decay even when the file has not changed.
      const decayedStatus: SessionStatus =
        cached.session.status === "running" &&
        nowMs - stat.mtimeMs >= RUNNING_RECENCY_MS
          ? "idle"
          : cached.session.status;
      if (decayedStatus !== cached.session.status) {
        cached.session = {
          ...cached.session,
          status: decayedStatus,
          activeTurnId: cached.session.observedRequestId
            ? cached.session.activeTurnId
            : undefined,
        };
      }
      return cached;
    }

    try {
      const meta = await scanRolloutMetadata(filePath, stat, nowMs);
      if ((this.lastDeletedEpoch.get(meta.nativeId) ?? 0) > startDeleteEpoch) {
        return undefined;
      }
      if (meta.hasTurnContext) {
        if (this.forkSidecars.has(meta.nativeId)) {
          void this.removeForkSidecar(meta.nativeId);
        }
      } else {
        await this.loadForkSidecar(meta.nativeId);
      }
      if ((this.lastDeletedEpoch.get(meta.nativeId) ?? 0) > startDeleteEpoch) {
        return undefined;
      }
      const status = inferSessionStatus(
        meta.lastTurnSignal,
        stat.mtimeMs,
        nowMs,
      );
      const isSubagent =
        meta.source === "subagent" || meta.lineage?.relation === "subagent";
      const session: UnifiedSession = {
        id: makeSessionId("codex", meta.nativeId),
        agentId: "codex",
        nativeId: meta.nativeId,
        title:
          meta.title ||
          (isSubagent ? meta.lineage?.label : undefined) ||
          "Untitled Codex Session",
        ...(meta.observedRequestId
          ? { observedRequestId: meta.observedRequestId }
          : {}),
        cwd: meta.cwd,
        source: meta.source,
        controlMode: "discovered",
        status,
        ...((status === "running" || meta.observedRequestId) &&
        meta.activeTurnId
          ? { activeTurnId: meta.activeTurnId }
          : {}),
        capabilities: isSubagent
          ? { ...READ_ONLY_SUBAGENT_CAPABILITIES }
          : { ...READ_ONLY_CODEX_CAPABILITIES },
        ...(meta.config ? { config: meta.config } : {}),
        ...(meta.forkedFromId
          ? { forkedFrom: makeSessionId("codex", meta.forkedFromId) }
          : {}),
        ...(meta.lineage ? { lineage: { ...meta.lineage } } : {}),
        createdAt: meta.createdAt,
        updatedAt: new Date(stat.mtimeMs).toISOString(),
      };
      const indexed: IndexedFile = {
        filePath,
        historyParentId: meta.historyParentId,
        nativeId: meta.nativeId,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        hasTurnContext: meta.hasTurnContext,
        ...(meta.forkedFromId ? { forkedFromId: meta.forkedFromId } : {}),
        ...(meta.agentLabel ? { agentLabel: meta.agentLabel } : {}),
        ...(meta.diskUnknownCount
          ? { diskUnknownCount: meta.diskUnknownCount }
          : {}),
        session,
      };
      this.metaCache.set(filePath, indexed);
      return indexed;
    } catch (error) {
      logger.debug(`Failed to index Codex rollout ${filePath}:`, error);
      return undefined;
    }
  }

  // Never open a path supplied by the database. Match its basename against
  // discovered files and validate the owner, even outside the normal limit.
  private async resolveFilePath(nativeId: string): Promise<string | undefined> {
    const known = this.idToPath.get(nativeId);
    const selected = selectedRolloutName(this.getCodexHome(), nativeId);
    if (selected) {
      if (
        known &&
        path.basename(known) === selected &&
        (await this.isNonEmptyRegularFile(known))
      ) {
        return known;
      }
      for await (const {
        filePath,
        dayRevisions,
      } of this.recentRolloutCandidates(this.getSessionsRoot())) {
        if (dayRevisions.has(nativeId)) {
          this.revisedThreads.add(nativeId);
        }
        if (path.basename(filePath) !== selected) {
          continue;
        }
        const indexed = await this.indexFileMetadata(filePath, dayRevisions);
        if (indexed?.nativeId === nativeId) {
          return indexed.filePath;
        }
        break;
      }
      if (this.idToPath.get(nativeId) === known) {
        this.idToPath.delete(nativeId);
      }
      return;
    }
    let fallback = known;
    if (known && !(await this.isNonEmptyRegularFile(known))) {
      if (this.idToPath.get(nativeId) === known) {
        this.idToPath.delete(nativeId);
      }
      fallback = undefined;
    }
    // A newly created thread can have a known path before its first write.
    const expected = this.createdSessions.get(nativeId)?.expectedRolloutPath;
    if (!fallback && expected && (await this.isNonEmptyRegularFile(expected))) {
      fallback = expected;
    }

    // A filename match identifies a thread, but the selected history may be
    // in a different file in the same directory, even for a cached original.
    const files: RolloutCandidate[] = [];
    for await (const candidate of this.recentRolloutCandidates(
      this.getSessionsRoot(),
    )) {
      const { filePath, dayRevisions } = candidate;
      if (!fallback && !(await this.isNonEmptyRegularFile(filePath))) {
        continue;
      }
      const revision = rolloutRevision(filePath);
      const matches = revision
        ? revision.threadId === nativeId
        : filePath.endsWith(nativeId + ".jsonl");
      if (filePath === fallback || matches) {
        const indexed = await this.indexFileMetadata(filePath, dayRevisions);
        if (indexed?.nativeId === nativeId) {
          return indexed.filePath;
        }
      }
      files.push(candidate);
      if (files.length >= DIRECT_LOOKUP_LIMIT) {
        break;
      }
    }
    // The bounded scan may never reach the cached file's day.
    if (fallback) {
      const indexed = await this.indexFileMetadata(fallback);
      return indexed?.nativeId === nativeId ? indexed.filePath : undefined;
    }
    for (const { filePath, dayRevisions } of files) {
      const indexed = await this.indexFileMetadata(filePath, dayRevisions);
      if (indexed?.nativeId === nativeId) {
        return indexed.filePath;
      }
    }
    return undefined;
  }

  private async ensureActiveTail(
    nativeId: string,
    options?: { emitInitial?: boolean },
  ): Promise<ActiveTailState | undefined> {
    const existing = this.activeTails.get(nativeId);
    if (existing) {
      return existing;
    }

    const pending = this.pendingActiveTails.get(nativeId);
    if (pending) {
      if (options?.emitInitial) {
        pending.emitInitial = true;
      }
      return pending.promise;
    }

    const holder: {
      promise: Promise<ActiveTailState | undefined>;
      emitInitial: boolean;
    } = {
      promise: Promise.resolve(undefined),
      emitInitial: Boolean(options?.emitInitial),
    };

    const gen = this.deleteGeneration.get(nativeId) ?? 0;
    const task = (async (): Promise<ActiveTailState | undefined> => {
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
      const normalizer = new CodexRolloutNormalizer(nativeId, nowIso);
      const tailer = new JsonlTailer(filePath, this.tailerOptions);
      const state: ActiveTailState = {
        filePath,
        nativeId,
        tailer,
        normalizer,
        journal: this.getTurnJournal(nativeId) ?? this.newJournal(nativeId),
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
      await this.pollActiveTail(
        state,
        holder.emitInitial || this.viewedNativeIds.has(nativeId),
      );
      return this.activeTails.get(nativeId) === state ? state : undefined;
    })().finally(() => {
      if (this.pendingActiveTails.get(nativeId) === holder) {
        this.pendingActiveTails.delete(nativeId);
      }
    });

    holder.promise = task;
    this.pendingActiveTails.set(nativeId, holder);
    return task;
  }

  private async restoreHistory(
    state: ActiveTailState,
    filePath: string,
    header: string,
  ): Promise<string[][] | undefined> {
    try {
      return await retainedRolloutSegments(
        filePath,
        header,
        this.recentRolloutCandidates(this.getSessionsRoot()),
      );
    } catch (error) {
      logger.debug("Could not restore the retained Codex history", error);
      const delay = Math.min(60000, (state.historyRetry?.delay ?? 1000) * 2);
      state.historyRetry = { header, at: this.now() + delay, delay };
      return;
    }
  }

  private async pollActiveTail(
    state: ActiveTailState,
    emitEvents: boolean,
  ): Promise<void> {
    if (state.reading) {
      state.pendingRead = true;
      if (emitEvents) {
        state.pendingEmit = true;
      }
      await state.reading;
      return;
    }

    const run = async () => {
      let shouldEmit = emitEvents;
      if (state.initialized) {
        const selected = selectedRolloutName(
          this.getCodexHome(),
          state.nativeId,
        );
        const current = this.idToPath.get(state.nativeId) ?? state.filePath;
        if (
          (selected && selected !== path.basename(current)) ||
          (!selected && !this.watching)
        ) {
          if (!(await this.resolveFilePath(state.nativeId)) && selected) {
            state.events = [];
            state.lastSize = 0;
            if (this.activeTails.get(state.nativeId) === state) {
              this.activeTails.delete(state.nativeId);
            }
            if (shouldEmit || state.pendingEmit) {
              this.emitStreamEvent(state.nativeId, { kind: "reset" });
            }
            return;
          }
        }
      }
      do {
        state.pendingRead = false;
        if (state.pendingEmit) {
          shouldEmit = true;
          state.pendingEmit = false;
        }
        const pollStartGen = this.deleteGeneration.get(state.nativeId) ?? 0;
        const filePath = this.idToPath.get(state.nativeId) ?? state.filePath;
        const switched = state.filePath !== filePath;
        if (switched) {
          state.historyRetry = undefined;
        }
        const retry =
          !switched && state.historyRetry && this.now() >= state.historyRetry.at
            ? state.historyRetry
            : undefined;
        const restored =
          retry && (await this.restoreHistory(state, filePath, retry.header));
        const tailer =
          switched || restored
            ? new JsonlTailer(filePath, this.tailerOptions)
            : state.tailer;
        let result;
        try {
          result = await tailer.readNewLines();
          this.loggedTailErrors.delete(state.nativeId);
        } catch (error) {
          if (retry && restored) {
            retry.at = this.now() + retry.delay;
          }
          state.pendingEmit = false;
          if (error instanceof JsonlTailLimitError) {
            if (!this.loggedTailErrors.has(state.nativeId)) {
              this.loggedTailErrors.add(state.nativeId);
              logger.warn(
                `CodexDriver skipped oversized rollout ${filePath}:`,
                error,
              );
            } else {
              logger.debug("Failed to tail Codex rollout " + filePath, error);
            }
          } else {
            logger.debug("Failed to tail Codex rollout " + filePath, error);
          }
          return;
        }
        const header = result.lines[0];
        const restarting =
          switched ||
          !!restored ||
          result.truncated ||
          !!(state.awaitingRevisionHeader && header);
        const needsHeader =
          !state.initialized || restarting || state.awaitingRevisionHeader;
        const revision = needsHeader && rolloutRevision(filePath);
        let history: string[][] | undefined;
        if (revision && header) {
          history =
            restored && header === retry?.header
              ? restored
              : await this.restoreHistory(state, filePath, header);
        }
        if (
          (this.idToPath.get(state.nativeId) ?? state.filePath) !== filePath
        ) {
          state.pendingRead = true;
          continue;
        }
        // A truncate can be observed before the first newline. Clear retries
        // only when committing a successful rebuild or replacing the header.
        state.awaitingRevisionHeader = !!revision && !header;
        if (history || (restarting && (!revision || !header))) {
          state.historyRetry = undefined;
        }
        if (restarting) {
          state.filePath = filePath;
          state.tailer = tailer;
          const nowIso = new Date(this.now()).toISOString();
          state.normalizer = new CodexRolloutNormalizer(state.nativeId, nowIso);
          state.events = [];
          state.journal = this.newJournal(state.nativeId);
          if (shouldEmit || state.pendingEmit) {
            this.emitStreamEvent(state.nativeId, { kind: "reset" });
          }
        }

        const prevTurnContextCount = state.normalizer.meta.turnContextCount;
        const firstNewEvent = state.events.length;
        const segments = history ?? [];
        segments.push(result.lines);
        for (const [i, lines] of segments.entries()) {
          if (i > 0) {
            state.normalizer.beginRevision();
          }
          const batch: UnifiedEvent[] = [];
          for (const line of lines) {
            for (const event of state.normalizer.feedLine(line)) {
              batch.push(event);
            }
          }
          for (const event of state.normalizer.flushFallbackMessages(batch)) {
            state.events.push(event);
          }
        }
        const newEvents = state.events.slice(firstNewEvent);

        const wasInitialized = state.initialized;
        const prevSession = state.session;
        const nextSession = state.normalizer.buildSession(
          result.mtimeMs || state.lastMtimeMs,
          this.now(),
        );
        state.lastMtimeMs = result.mtimeMs || state.lastMtimeMs;
        state.lastSize = result.size;
        state.session = nextSession;
        state.initialized = true;

        // When newer rollout `turn_context` records change model/effort/mode
        // AFTER the initial historical baseline read (e.g., an external TUI
        // switched permissions on an attached daemon thread), let the newer
        // rollout truth supersede any older attach-time snapshot. Never let
        // the initial historical read overwrite a live `thread/resume` snapshot.
        const diskConfigChanged =
          wasInitialized &&
          (prevSession.config?.model !== nextSession.config?.model ||
            prevSession.config?.effort !== nextSession.config?.effort ||
            prevSession.config?.permissionMode !==
              nextSession.config?.permissionMode);
        const sawNewTurnContext =
          wasInitialized &&
          state.normalizer.meta.turnContextCount > prevTurnContextCount;
        if (nextSession.config) {
          const liveRuntime = this.runtimes.get(state.nativeId);
          if (sawNewTurnContext && liveRuntime?.unpersistedSettings) {
            const unpersisted = liveRuntime.unpersistedSettings;
            const matchesUnpersisted =
              (unpersisted.model === undefined ||
                nextSession.config.model === unpersisted.model) &&
              (unpersisted.effort === undefined ||
                nextSession.config.effort === unpersisted.effort) &&
              (unpersisted.permissionMode === undefined ||
                nextSession.config.permissionMode ===
                  unpersisted.permissionMode);
            if (matchesUnpersisted) {
              liveRuntime.unpersistedSettings = undefined;
            }
          }
          if (diskConfigChanged) {
            const existingRtSnap = this.runtimeConfigSnapshots.get(
              state.nativeId,
            );
            if (existingRtSnap && !liveRuntime?.unpersistedSettings) {
              this.runtimeConfigSnapshots.set(
                state.nativeId,
                mergeConfigValues(existingRtSnap, nextSession.config) ??
                  nextSession.config,
              );
            }
          }
        }

        // Keep metadata cache in sync with the active tail (never cache 0-byte rollouts).
        const hasTurnContext = state.normalizer.meta.hasTurnContext;
        if (hasTurnContext) {
          if (
            this.forkSidecars.has(nextSession.nativeId) ||
            !this.forkSidecarMissing.has(nextSession.nativeId)
          ) {
            void this.removeForkSidecar(nextSession.nativeId);
          }
        } else {
          await this.loadForkSidecar(nextSession.nativeId);
        }
        if (
          this.activeTails.get(state.nativeId) !== state ||
          (this.deleteGeneration.get(state.nativeId) ?? 0) !== pollStartGen
        ) {
          return;
        }
        if (state.lastSize > 0) {
          const prevMeta = this.metaCache.get(state.filePath);
          const diskUnknownCount = state.normalizer
            .getProjectedDiskTasks()
            .filter((t) => t.state === "unknown").length;
          this.metaCache.set(state.filePath, {
            filePath: state.filePath,
            historyParentId: prevMeta?.historyParentId,
            nativeId: nextSession.nativeId,
            mtimeMs: state.lastMtimeMs,
            size: state.lastSize,
            hasTurnContext,
            ...(state.normalizer.meta.forkedFromId
              ? { forkedFromId: state.normalizer.meta.forkedFromId }
              : {}),
            ...(prevMeta?.agentLabel
              ? { agentLabel: prevMeta.agentLabel }
              : {}),
            ...(diskUnknownCount > 0 ? { diskUnknownCount } : {}),
            session: nextSession,
          });
          // A watcher can select a successor while this read is in flight.
          if (!this.idToPath.has(nextSession.nativeId)) {
            this.idToPath.set(nextSession.nativeId, state.filePath);
          }
          this.maybePruneCreatedSession(nextSession.nativeId, nextSession);
        } else {
          this.metaCache.delete(state.filePath);
          if (this.idToPath.get(nextSession.nativeId) === state.filePath) {
            this.idToPath.delete(nextSession.nativeId);
          }
        }
        if (!shouldEmit && !state.pendingEmit) {
          this.publishTaskSnapshot(state.nativeId, {
            emit: false,
            rotateGeneration: restarting,
          });
          // Even when transcript event emission is suppressed (e.g. a non-viewed
          // `getEvents` / `getSession` poll), still schedule a coalesced
          // `session_upsert` if `session.activity` changed while watching.
          this.scheduleActivitySessionEmitForThread(state.nativeId);
        }

        if (shouldEmit || state.pendingEmit) {
          shouldEmit = true;
          state.pendingEmit = false;
          for (const ev of newEvents) {
            this.emitStreamEvent(state.nativeId, { kind: "event", event: ev });
          }
          this.publishTaskSnapshot(state.nativeId, {
            emit: true,
            rotateGeneration: restarting,
          });
          if (state.lastSize === 0) {
            if (
              result.truncated &&
              !this.createdSessions.has(state.nativeId) &&
              !this.runtimes.has(state.nativeId)
            ) {
              this.activeTails.delete(state.nativeId);
              this.onSessionCb?.({
                type: "session_removed",
                sessionId: makeSessionId("codex", state.nativeId),
              });
            }
          } else if (
            newEvents.length > 0 ||
            switched ||
            result.truncated ||
            prevSession.status !== nextSession.status ||
            prevSession.title !== nextSession.title ||
            prevSession.updatedAt !== nextSession.updatedAt ||
            prevSession.config?.model !== nextSession.config?.model ||
            prevSession.config?.effort !== nextSession.config?.effort ||
            prevSession.config?.permissionMode !==
              nextSession.config?.permissionMode
          ) {
            const decorated = this.decorateSession(nextSession);
            this.publishSessionUpsert(decorated);
          }
        }
      } while (state.pendingRead);
    };

    state.reading = run().finally(() => {
      state.reading = null;
      state.pendingEmit = false;
    });
    await state.reading;
  }

  /**
   * Computes and watches only the bounded hot directory set:
   * `sessions/`, current year/month, and today's + yesterday's `DD/` dirs.
   */
  private refreshBoundedDirWatchers(): void {
    if (!this.watching) {
      return;
    }

    const nowDate = new Date(this.now());
    const yesterdayDate = new Date(this.now() - 24 * 60 * 60 * 1000);
    const today = getDateParts(nowDate);
    const yesterday = getDateParts(yesterdayDate);
    this.watchedDayKey = `${today.year}-${today.month}-${today.day}`;

    const codexHome = this.getCodexHome();
    const root = this.getSessionsRoot();
    const desiredDirs = new Set<string>([
      codexHome,
      root,
      path.join(root, today.year),
      path.join(root, today.year, today.month),
      path.join(root, today.year, today.month, today.day),
      path.join(root, yesterday.year),
      path.join(root, yesterday.year, yesterday.month),
      path.join(root, yesterday.year, yesterday.month, yesterday.day),
    ]);

    // Close watchers no longer in the hot window (e.g., after midnight rollover).
    for (const [dir, watcher] of this.dirWatchers) {
      if (!desiredDirs.has(dir)) {
        try {
          watcher.close();
        } catch {
          // Ignore close errors.
        }
        this.dirWatchers.delete(dir);
      }
    }

    for (const dir of desiredDirs) {
      if (this.dirWatchers.has(dir)) {
        continue;
      }
      if (!fs.existsSync(dir)) {
        continue;
      }
      const isHomeDir = dir === codexHome;
      const isDayDir =
        dir === path.join(root, today.year, today.month, today.day) ||
        dir === path.join(root, yesterday.year, yesterday.month, yesterday.day);
      try {
        const watcher = fs.watch(dir, (_eventType, filename) => {
          if (!this.watching) {
            return;
          }
          const name = typeof filename === "string" ? filename : "";
          if (isHomeDir) {
            if (!name || name === "session_index.jsonl") {
              this.scheduleSessionIndexRefresh();
            }
            // Only rebuild directory watchers when `sessions` is specifically created
            // (not on every empty-filename burst from history.jsonl/log writes).
            if (name === "sessions") {
              this.refreshBoundedDirWatchers();
            }
            return;
          }
          if (!isDayDir) {
            // A new YYYY / MM / DD directory may have been created.
            this.refreshBoundedDirWatchers();
            return;
          }
          if (name && ROLLOUT_FILE_PATTERN.test(name)) {
            this.scheduleFileRefresh(path.join(dir, name));
          } else {
            this.scheduleDirScan(dir);
          }
        });
        watcher.on("error", (err) => {
          logger.debug(`Codex dir watcher error on ${dir}:`, err);
          this.dirWatchers.delete(dir);
        });
        this.dirWatchers.set(dir, watcher);
      } catch (error) {
        logger.debug(`Unable to watch Codex dir ${dir}:`, error);
      }
    }
  }

  private scheduleFileRefresh(filePath: string): void {
    const existing = this.debounceTimers.get(filePath);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      this.debounceTimers.delete(filePath);
      void this.handleWatchedFileChange(filePath);
    }, this.watchDebounceMs);
    timer.unref();
    this.debounceTimers.set(filePath, timer);
  }

  private scheduleSessionIndexRefresh(): void {
    const key = "codex:session_index";
    const existing = this.debounceTimers.get(key);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      this.debounceTimers.delete(key);
      void this.handleSessionIndexChanged();
    }, this.watchDebounceMs);
    timer.unref();
    this.debounceTimers.set(key, timer);
  }

  private async handleSessionIndexChanged(): Promise<void> {
    if (!this.watching) {
      return;
    }
    await this.refreshSessionIndex();
    if (this.pendingIndexTitleBroadcasts.size === 0) {
      return;
    }
    const toBroadcast = Array.from(this.pendingIndexTitleBroadcasts);
    this.pendingIndexTitleBroadcasts.clear();
    for (const nativeId of toBroadcast) {
      await this.emitSessionUpdateForThread(nativeId);
    }
  }

  private scheduleDirScan(dirPath: string): void {
    const key = `dir:${dirPath}`;
    const existing = this.debounceTimers.get(key);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      this.debounceTimers.delete(key);
      void this.scanDayDirForChanges(dirPath);
    }, this.watchDebounceMs);
    timer.unref();
    this.debounceTimers.set(key, timer);
  }

  private async scanDayDirForChanges(dirPath: string): Promise<void> {
    const names = await listRolloutFilesDesc(dirPath);
    const dayRevisions = groupDayRevisions(names);
    for (const name of names) {
      const filePath = path.join(dirPath, name);
      try {
        const stat = await fsPromises.stat(filePath);
        const cached = this.metaCache.get(filePath);
        // The native index can commit after the last write to a new rollout.
        const selected = cached && this.idToPath.get(cached.nativeId);
        const pendingRevision =
          cached &&
          selected !== filePath &&
          (rolloutRevision(name) || (selected && rolloutRevision(selected))) &&
          selectedRolloutName(this.getCodexHome(), cached.nativeId) === name;
        if (
          !cached ||
          pendingRevision ||
          cached.mtimeMs !== stat.mtimeMs ||
          cached.size !== stat.size
        ) {
          await this.handleWatchedFileChange(filePath, dayRevisions);
        }
      } catch {
        // File vanished between readdir and stat.
      }
    }
  }

  private async handleWatchedFileChange(
    filePath: string,
    dayRevisions?: DayRevisions,
  ): Promise<void> {
    if (!this.watching) {
      return;
    }

    const existingCached = this.metaCache.get(filePath);
    const knownNativeId = existingCached?.nativeId;
    if (
      knownNativeId &&
      this.idToPath.get(knownNativeId) === filePath &&
      this.activeTails.has(knownNativeId)
    ) {
      await this.pollActiveTail(this.activeTails.get(knownNativeId)!, true);
      return;
    }

    // Check if the file was deleted.
    try {
      await fsPromises.access(filePath, fs.constants.R_OK);
    } catch {
      if (existingCached) {
        this.metaCache.delete(filePath);
        if (this.idToPath.get(existingCached.nativeId) !== filePath) {
          return;
        }
        this.idToPath.delete(existingCached.nativeId);
        this.activeTails.delete(existingCached.nativeId);
        this.onSessionCb?.({
          type: "session_removed",
          sessionId: existingCached.session.id,
        });
      }
      return;
    }

    const preDeleteEpoch = this.deleteEpoch;
    const indexed = await this.indexFileMetadata(filePath, dayRevisions);
    if (!indexed) {
      const owner = this.metaCache.get(filePath)?.nativeId;
      const partial = owner && this.activeTails.get(owner);
      if (partial && partial.historyRetry && partial.filePath !== filePath) {
        partial.historyRetry.at = 0;
        await this.pollActiveTail(partial, true);
      }
      return;
    }
    if ((this.lastDeletedEpoch.get(indexed.nativeId) ?? 0) > preDeleteEpoch) {
      // Only evict if the cache still holds this exact stale object; never
      // clobber a newer entry from a recreated session at the same path.
      if (this.metaCache.get(filePath) === indexed) {
        this.metaCache.delete(filePath);
        if (this.idToPath.get(indexed.nativeId) === filePath) {
          this.idToPath.delete(indexed.nativeId);
        }
      }
      return;
    }
    const gen = this.deleteGeneration.get(indexed.nativeId) ?? 0;

    const active = this.activeTails.get(indexed.nativeId);
    if (active) {
      if (active.historyRetry && active.filePath !== filePath) {
        active.historyRetry.at = 0;
      }
      await this.pollActiveTail(active, true);
      return;
    }

    if (this.viewedNativeIds.has(indexed.nativeId)) {
      await this.ensureActiveTail(indexed.nativeId, { emitInitial: true });
      return;
    }

    if ((this.deleteGeneration.get(indexed.nativeId) ?? 0) !== gen) {
      return;
    }
    const decorated = this.decorateSession(indexed.session);
    this.publishSessionUpsert(decorated);
  }

  private async runFallbackPoll(): Promise<void> {
    if (!this.watching) {
      return;
    }

    // Re-evaluate hot dirs across midnight rollover or if sessions/ was created lazily.
    const today = getDateParts(new Date(this.now()));
    const dayKey = `${today.year}-${today.month}-${today.day}`;
    if (dayKey !== this.watchedDayKey || this.dirWatchers.size < 5) {
      this.refreshBoundedDirWatchers();
    }

    await this.handleSessionIndexChanged();

    // Poll actively viewed and newly created sessions (guards against missed fs.watch events).
    const pollIds = new Set<string>([
      ...this.viewedNativeIds,
      ...this.createdSessions.keys(),
    ]);
    for (const nativeId of pollIds) {
      const state = this.activeTails.get(nativeId);
      if (state) {
        await this.pollActiveTail(state, true);
      } else {
        await this.ensureActiveTail(nativeId, {
          emitInitial: this.viewedNativeIds.has(nativeId),
        });
      }
    }

    // Lightweight check of today's dir in case a brand-new rollout missed fs.watch.
    const root = this.getSessionsRoot();
    const todayDir = path.join(root, today.year, today.month, today.day);
    if (fs.existsSync(todayDir)) {
      await this.scanDayDirForChanges(todayDir);
    }
  }
}
