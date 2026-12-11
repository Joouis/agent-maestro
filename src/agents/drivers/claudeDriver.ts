import { createHash, randomUUID } from "crypto";
import * as fs from "fs";
import * as fsPromises from "fs/promises";
import * as os from "os";
import * as path from "path";

import { createCliVersionCache, probeCliVersion } from "../../utils/cliSpawn";
import { logger } from "../../utils/logger";
import type { AgentDriver, ProbeOptions } from "../driver";
import { JsonlTailer } from "../jsonlTailer";
import {
  type AgentCapabilities,
  AgentControlError,
  type AgentInfo,
  type ApprovalAction,
  type AssistantMessagePhase,
  type InteractionKind,
  type InteractionOption,
  type InteractionOutcome,
  type InteractionQuestion,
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
import { defaultIsPidAlive, isCrossOsClaudeMount } from "./claudeHookConfig";
import {
  type ClaudeControlRequestMessage,
  type ClaudePermissionSuggestion,
  type ClaudeResultMessage,
  ClaudeStreamClient,
  type ClaudeStreamClientOptions,
  isClaudeCliAvailable,
} from "./claudeStreamClient";
import { SAFE_NATIVE_ID_PATTERN } from "./pathSafety";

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
};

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
}

interface IndexedFile {
  filePath: string;
  nativeId: string;
  mtimeMs: number;
  size: number;
  lastTurnSignal?: "running" | "idle";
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
  events: UnifiedEvent[];
  session: UnifiedSession;
  lastTurnSignal?: "running" | "idle";
  lastMtimeMs: number;
  lastSize: number;
  reading: Promise<void> | null;
  pendingRead: boolean;
  pendingEmit: boolean;
}

interface ClaudeRuntimeState {
  nativeId: string;
  client: ClaudeStreamClient;
  connSeq: number;
  spawnedAtMs: number;
  cwd: string;
  status: SessionStatus;
  interruptRequested: boolean;
  idleTimer?: NodeJS.Timeout;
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

  if (lower === "edit" || lower === "write" || lower === "notebookedit") {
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

  if (
    lower === "agent" ||
    lower === "task" ||
    lower.startsWith("task") ||
    lower === "skill"
  ) {
    const label =
      asString(rec?.description) ?? asString(rec?.skill) ?? asString(rec?.name);
    return {
      kind: "subagent",
      summary: label ? trimSummary(label, 60) : undefined,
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
  if (lower === "edit" || lower === "write" || lower === "notebookedit") {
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

  if (lower === "edit" || lower === "write" || lower === "notebookedit") {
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

/**
 * Stateful line-by-line normalizer for a Claude Code session JSONL file.
 */
export class ClaudeTranscriptNormalizer {
  private nextSeq = 1;
  private nativeId: string;
  private title = "";
  private customTitle = "";
  private cwd = "";
  private source = "cli";
  private createdAt: string;
  private updatedAt: string;
  private lastTurnSignal?: "running" | "idle";
  private currentTurnId?: string;
  private readonly emittedToolCalls = new Set<string>();

  constructor(fallbackId: string, createdAtIso: string) {
    this.nativeId = fallbackId;
    this.createdAt = createdAtIso;
    this.updatedAt = createdAtIso;
  }

  get turnSignal(): "running" | "idle" | undefined {
    return this.lastTurnSignal;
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
    if (rec.entrypoint !== undefined && this.source === "cli") {
      this.source = normalizeSource(rec.entrypoint);
    }

    const ts = asString(rec.timestamp) ?? this.updatedAt;
    if (asString(rec.timestamp)) {
      if (this.createdAt === this.updatedAt && this.nextSeq === 1) {
        this.createdAt = ts;
      }
      this.updatedAt = ts;
    }

    if (rec.isSidechain === true) {
      return [];
    }

    const type = asString(rec.type);
    if (type === "custom-title") {
      const ct = asString(rec.customTitle)?.trim();
      if (ct) {
        this.customTitle = truncateTitle(ct);
      }
      return [];
    }

    if (type === "system") {
      const subtype = asString(rec.subtype);
      if (subtype === "turn_duration") {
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

    if (type === "user") {
      return this.handleUserRecord(rec, ts);
    }

    if (type === "assistant") {
      return this.handleAssistantRecord(rec, ts);
    }

    return [];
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
    return {
      id: makeSessionId("claude", this.nativeId),
      agentId: "claude",
      nativeId: this.nativeId,
      title: this.customTitle || this.title || "Untitled Claude Session",
      cwd: this.cwd,
      source: this.source,
      controlMode: "discovered",
      status,
      capabilities: { ...READ_ONLY_CLAUDE_CAPABILITIES },
      createdAt: this.createdAt,
      updatedAt: updatedIso,
    };
  }

  private handleUserRecord(
    rec: Record<string, unknown>,
    ts: string,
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
        const isError = b.is_error === true;
        out.push({
          seq: this.nextSeq++,
          ts,
          ...(this.currentTurnId ? { turnId: this.currentTurnId } : {}),
          type: "tool_result",
          callId,
          output,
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
    if (isInterruptedUserText(text)) {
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
        const callId = asString(block.id) ?? `${uuid}_u${i}`;
        if (this.emittedToolCalls.has(callId)) {
          continue;
        }
        this.emittedToolCalls.add(callId);
        this.lastTurnSignal = "running";
        const name = asString(block.name) ?? "tool";
        const classified = classifyClaudeTool(name, block.input);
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

    return out;
  }
}

interface ScannedClaudeMetadata {
  nativeId: string;
  title: string;
  cwd: string;
  source: string;
  createdAt: string;
  lastTurnSignal?: "running" | "idle";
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
    createdAt: fallbackIso,
    lastTurnSignal: undefined,
  };
  let customTitle = "";
  let tailCustomTitle = "";
  let gotCreatedAt = false;
  let gotSource = false;

  const handle = await fsPromises.open(filePath, "r");
  try {
    // 1. Streaming head scan in 64 KB chunks up to 512 KB.
    let offset = 0;
    let carry = "";
    const maxHead = Math.min(stat.size, HEAD_SCAN_MAX_BYTES);

    while (offset < maxHead) {
      const toRead = Math.min(HEAD_SCAN_CHUNK_BYTES, maxHead - offset);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(buf, 0, toRead, offset);
      if (bytesRead <= 0) {
        break;
      }
      offset += bytesRead;
      carry += buf.toString("utf8", 0, bytesRead);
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
        if (!gotSource && rec.entrypoint !== undefined) {
          meta.source = normalizeSource(rec.entrypoint);
          gotSource = true;
        }
        const ts = asString(rec.timestamp);
        if (!gotCreatedAt && ts) {
          meta.createdAt = ts;
          gotCreatedAt = true;
        }
        if (rec.type === "custom-title") {
          const ct = asString(rec.customTitle)?.trim();
          if (ct) {
            customTitle = truncateTitle(ct);
          }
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
              !isInterruptedUserText(text)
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
        if (!tailCustomTitle && rec.type === "custom-title") {
          const ct = asString(rec.customTitle)?.trim();
          if (ct) {
            tailCustomTitle = truncateTitle(ct);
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
        if (tailCustomTitle && meta.lastTurnSignal !== undefined) {
          break;
        }
      }
    }

    // 3. If the session exceeds the tail window and no custom-title was found
    // in the tail, scan backwards in 256 KiB chunks (up to 4 MiB) using raw
    // Buffer carries so records crossing chunk/tail boundaries or containing
    // multibyte UTF-8 titles are decoded losslessly without unbounded I/O.
    if (!tailCustomTitle && stat.size > TAIL_SCAN_BYTES) {
      const scanFloor = Math.max(0, stat.size - REVERSE_TITLE_SCAN_MAX_BYTES);
      let chunkEnd = stat.size - TAIL_SCAN_BYTES;
      let trailingCarryBuf: Buffer = tailLeadingBytes;
      const markerBuf = Buffer.from('"custom-title"', "utf8");
      while (chunkEnd > scanFloor && !tailCustomTitle) {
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
        if (completeBuf.length > 0 && completeBuf.includes(markerBuf)) {
          const lines = completeBuf.toString("utf8").split("\n");
          for (let i = lines.length - 1; i >= 0; i--) {
            const trimmed = lines[i].trim();
            if (!trimmed || !trimmed.includes('"custom-title"')) {
              continue;
            }
            try {
              const rec = asRecord(JSON.parse(trimmed));
              if (
                rec &&
                rec.isSidechain !== true &&
                rec.type === "custom-title"
              ) {
                const ct = asString(rec.customTitle)?.trim();
                if (ct) {
                  tailCustomTitle = truncateTitle(ct);
                  break;
                }
              }
            } catch {
              // Ignore malformed JSONL line.
            }
          }
        }
        chunkEnd = chunkStart;
      }
    }
  } finally {
    await handle.close();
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
  private readonly claudeCommand: string;
  private readonly checkCliAvailableFn: () => Promise<boolean>;
  private readonly getCliVersionCached: (
    force?: boolean,
  ) => Promise<string | undefined>;
  private readonly isPidAliveFn: (pid: number) => boolean;
  private readonly createClientFn: (
    options: ClaudeStreamClientOptions,
  ) => ClaudeStreamClient;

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
      status: SessionStatus;
      lockState?: SessionLockState;
      controlMode: SessionControlMode;
      pendingCount: number;
    }
  >();
  private readonly crashedSessions = new Map<string, string>();
  private readonly renameChains = new Map<string, Promise<unknown>>();
  private readonly sendAdmissions = new Map<string, number>();
  private cliAvailable: boolean | undefined;
  private disposed = false;

  private watching = false;
  private fallbackPolling = false;
  private onSessionCb?: (delta: SessionDelta) => void;
  private onEventCb?: (nativeId: string, event: SessionStreamEvent) => void;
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
    this.createClientFn =
      options.createStreamClient ?? ((opts) => new ClaudeStreamClient(opts));
  }

  /** Wires a late-bound SessionHub notification callback after hub construction. */
  setOnPendingInteractionsChanged(callback: () => void): void {
    this.onPendingInteractionsChangedFn = callback;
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
      const existing = owners.get(sessionId);
      if (!existing || status === "busy") {
        owners.set(sessionId, { pid, status, crossOs });
      }
    }

    return owners;
  }

  private decorateSession(
    base: UnifiedSession,
    lastTurnSignal: "running" | "idle" | undefined,
    mtimeMs: number,
    externalOwner?: ExternalOwnerInfo,
  ): UnifiedSession {
    const runtime = this.runtimes.get(base.nativeId);
    const pending = this.getPendingInteractions(base.nativeId);
    const hasHookPending =
      !runtime && this.hasPendingHookInteraction(base.nativeId);
    const isExternallyLocked = Boolean(externalOwner) || hasHookPending;
    const lock: LockInfo | undefined = isExternallyLocked
      ? {
          state: "busy",
          reason: hasHookPending ? ATTACHED_LOCK_REASON : BUSY_LOCK_REASON,
        }
      : undefined;
    const crossOsMount = this.isCrossOsMount();

    const controlMode: SessionControlMode = runtime
      ? "managed"
      : hasHookPending
        ? "attached"
        : "discovered";
    let status: SessionStatus = runtime
      ? runtime.status
      : this.crashedSessions.has(base.nativeId)
        ? "error"
        : inferDiscoveredClaudeStatus(
            externalOwner,
            lastTurnSignal,
            mtimeMs,
            this.now(),
          );

    if (pending.some((p) => p.kind === "user_input")) {
      status = "waiting_question";
    } else if (pending.length > 0) {
      status = "waiting_approval";
    }

    let capabilities: AgentCapabilities;
    if (hasHookPending) {
      capabilities = { ...ATTACHED_CLAUDE_CAPABILITIES };
    } else if (this.cliAvailable === false || crossOsMount) {
      capabilities = { ...READ_ONLY_CLAUDE_CAPABILITIES };
    } else if (runtime) {
      if (lock?.state === "busy") {
        // Keep Stop / inline approvals available if Podium's own managed child
        // is still running or awaiting approval even when an external owner appears.
        capabilities = {
          ...READ_ONLY_CLAUDE_CAPABILITIES,
          interruptTurn: runtime.status === "running",
          approveInteraction: pending.length > 0,
        };
      } else {
        capabilities = {
          ...MANAGED_CLAUDE_CAPABILITIES,
          renameSession: runtime.status !== "running" && pending.length === 0,
        };
      }
    } else if (lock?.state === "busy") {
      capabilities = { ...READ_ONLY_CLAUDE_CAPABILITIES };
    } else {
      capabilities = { ...DISCOVERED_CLAUDE_CAPABILITIES };
    }

    // Strip any transient decorated fields from `base` so cleared locks/interactions
    // never linger via object spread.
    const {
      lockState: _prevLockState,
      lockReason: _prevLockReason,
      pendingInteractions: _prevPending,
      ...cleanBase
    } = base;

    return {
      ...cleanBase,
      controlMode,
      status,
      capabilities,
      ...(lock
        ? {
            lockState: lock.state,
            ...(lock.reason ? { lockReason: lock.reason } : {}),
          }
        : {}),
      ...(pending.length > 0 ? { pendingInteractions: pending } : {}),
    };
  }

  private async emitSessionUpdateForThread(nativeId: string): Promise<void> {
    if (!this.onSessionCb) {
      return;
    }
    const active = this.activeTails.get(nativeId);
    let base = active?.session;
    let lastTurnSignal = active?.lastTurnSignal;
    let mtimeMs = active?.lastMtimeMs ?? 0;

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
    if (!base) {
      const transient = this.transientSessions.get(nativeId);
      if (transient) {
        base = transient;
        mtimeMs = Date.parse(transient.updatedAt) || this.now();
      }
    }
    if (!base) {
      const fresh = await this.getSession(nativeId);
      if (!fresh) {
        return;
      }
      this.lastEmittedState.set(nativeId, {
        title: fresh.title,
        status: fresh.status,
        lockState: fresh.lockState,
        controlMode: fresh.controlMode,
        pendingCount: fresh.pendingInteractions?.length ?? 0,
      });
      this.onSessionCb?.({
        type: "session_upsert",
        sessionId: fresh.id,
        session: fresh,
      });
      return;
    }

    const owners = await this.scanExternalSessionOwners();
    const decorated = this.decorateSession(
      base,
      lastTurnSignal,
      mtimeMs,
      owners.get(nativeId),
    );
    this.lastEmittedState.set(nativeId, {
      title: decorated.title,
      status: decorated.status,
      lockState: decorated.lockState,
      controlMode: decorated.controlMode,
      pendingCount: decorated.pendingInteractions?.length ?? 0,
    });
    this.onSessionCb?.({
      type: "session_upsert",
      sessionId: decorated.id,
      session: decorated,
    });
  }

  async probe(options?: ProbeOptions): Promise<AgentInfo> {
    const claudeHome = this.getClaudeHome();
    const projectsRoot = this.getProjectsRoot();
    const warnings: string[] = [];

    this.cliAvailable = await this.checkCliAvailableFn();
    const cliVersionPromise = this.cliAvailable
      ? this.getCliVersionCached(Boolean(options?.refresh))
      : Promise.resolve(undefined);

    const crossOsMount = this.isCrossOsMount();

    let homeExists = false;
    try {
      await fsPromises.access(claudeHome, fs.constants.R_OK);
      homeExists = true;
    } catch {
      homeExists = false;
    }

    let storageReadable = false;
    let sessionCount = 0;
    let sessionCountCapped = false;
    try {
      const st = await fsPromises.stat(projectsRoot);
      if (!st.isDirectory()) {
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
        const counted = await this.countRecentSessions(DEFAULT_LIST_LIMIT);
        sessionCount = counted.count;
        sessionCountCapped = counted.capped;
      }
    } catch {
      storageReadable = false;
      if (homeExists) {
        warnings.push(
          `Claude projects directory not readable at ${projectsRoot}`,
        );
      } else if (this.cliAvailable) {
        warnings.push(`Claude directory not found at ${claudeHome}`);
      }
    }

    const installed = this.cliAvailable || homeExists || storageReadable;
    if (crossOsMount && installed) {
      warnings.push(CROSS_OS_MOUNT_WARNING);
    }
    if (!this.cliAvailable && installed) {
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
      sessionCount,
      ...(sessionCountCapped ? { sessionCountCapped: true } : {}),
      capabilities: canControl
        ? { ...DISCOVERED_CLAUDE_CAPABILITIES }
        : { ...READ_ONLY_CLAUDE_CAPABILITIES },
      warnings,
    };
  }

  async listSessions(limit = DEFAULT_LIST_LIMIT): Promise<UnifiedSession[]> {
    await this.ensureCliAvailable();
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
      const base = active ? active.session : indexed.session;
      const turnSignal = active
        ? active.lastTurnSignal
        : indexed.lastTurnSignal;
      const mtimeMs = active ? active.lastMtimeMs : indexed.mtimeMs;
      results.push(
        this.decorateSession(
          base,
          turnSignal,
          mtimeMs,
          owners.get(indexed.nativeId),
        ),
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
    await this.ensureCliAvailable();
    const owners = await this.scanExternalSessionOwners();

    const active = this.activeTails.get(nativeId);
    if (active) {
      await this.pollActiveTail(active, this.viewedNativeIds.has(nativeId));
      return this.decorateSession(
        active.session,
        active.lastTurnSignal,
        active.lastMtimeMs,
        owners.get(nativeId),
      );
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

  getPendingInteractions(nativeId: string): PendingInteraction[] {
    const out: PendingInteraction[] = [];
    for (const entry of this.pendingInteractions.values()) {
      if (entry.nativeId === nativeId) {
        out.push(entry.pending);
      }
    }
    return out;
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

    if (this.isCrossOsMount()) {
      throw new AgentControlError("unsupported", CROSS_OS_MOUNT_WARNING);
    }

    const available = await this.ensureCliAvailable();
    if (!available) {
      throw new AgentControlError("runtime_unavailable", CLI_MISSING_REASON);
    }

    // Wait for any in-flight native rename to finish appending, then mark a
    // send admission active so a concurrent rename cannot slip in while
    // `sendMessage` awaits runtime acquisition / external-owner checks.
    while (this.renameChains.has(nativeId)) {
      await this.renameChains.get(nativeId)?.catch(() => undefined);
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
        this.getPendingInteractions(nativeId).length > 0
      ) {
        throw new AgentControlError(
          "turn_in_progress",
          "A turn is already running; wait for completion or interrupt first",
        );
      }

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
        this.getPendingInteractions(nativeId).length > 0
      ) {
        throw new AgentControlError(
          "turn_in_progress",
          "A turn is already running; wait for completion or interrupt first",
        );
      }
      if (owners.has(nativeId)) {
        this.clearIdleTimer(currentRuntime);
        this.runtimes.delete(nativeId);
        currentRuntime.client.close();
        void this.emitSessionUpdateForThread(nativeId);
        throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
      }

      this.crashedSessions.delete(nativeId);
      this.clearIdleTimer(runtime);
      void this.ensureActiveTail(nativeId);

      runtime.interruptRequested = false;
      runtime.status = "running";
      try {
        runtime.client.sendUserMessage(text);
      } catch (error) {
        runtime.status = "idle";
        this.scheduleIdleRelease(runtime);
        throw new AgentControlError(
          "runtime_unavailable",
          error instanceof Error ? error.message : String(error),
        );
      }

      void this.emitSessionUpdateForThread(nativeId);
      return { action: "started" };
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
        entry.source === "managed",
    );
    if (runtime.status !== "running" && pending.length === 0) {
      throw new AgentControlError("turn_not_running", "Turn is not running");
    }

    runtime.interruptRequested = true;

    // Unified Stop during waiting_approval / waiting_question: deny all pending
    // `can_use_tool` requests with `interrupt: true` rather than sending a separate
    // interrupt control_request while tool permission is blocked.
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
      return;
    }

    try {
      await runtime.client.sendInterrupt();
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
    if (this.isCrossOsMount()) {
      throw new AgentControlError("unsupported", CROSS_OS_MOUNT_WARNING);
    }
    const available = await this.ensureCliAvailable();
    if (!available) {
      throw new AgentControlError("runtime_unavailable", CLI_MISSING_REASON);
    }
    if (!this.isSafeNativeId(nativeId)) {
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

  private assertSafeForRename(nativeId: string): void {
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
    if (
      runtime &&
      (runtime.status === "running" ||
        this.getPendingInteractions(nativeId).length > 0)
    ) {
      throw new AgentControlError(
        "turn_in_progress",
        "Cannot rename while a turn is running; wait for completion first",
      );
    }
    if (
      (this.sendAdmissions.get(nativeId) ?? 0) > 0 ||
      this.spawningRuntimes.has(nativeId) ||
      this.pendingRuntimes.has(nativeId)
    ) {
      throw new AgentControlError(
        "turn_in_progress",
        "Cannot rename while Claude Code is starting a turn",
      );
    }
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

    const record = `${JSON.stringify({
      type: "custom-title",
      customTitle: title,
      sessionId: nativeId,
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
    const prevEmitted = this.lastEmittedState.get(nativeId);
    const pendingCount = updated.pendingInteractions?.length ?? 0;
    if (
      !prevEmitted ||
      prevEmitted.title !== updated.title ||
      prevEmitted.status !== updated.status ||
      prevEmitted.lockState !== updated.lockState ||
      prevEmitted.controlMode !== updated.controlMode ||
      prevEmitted.pendingCount !== pendingCount
    ) {
      this.lastEmittedState.set(nativeId, {
        title: updated.title,
        status: updated.status,
        lockState: updated.lockState,
        controlMode: updated.controlMode,
        pendingCount,
      });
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
      let filePath = await this.resolveFilePath(sessionId);
      if (!filePath && !admission.cancelled) {
        this.projectDirCache.clear();
        if (
          payload.transcript_path &&
          path.basename(payload.transcript_path) === `${sessionId}.jsonl` &&
          (await this.isRegularFileWithinProjectsRoot(payload.transcript_path))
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

      if (filePath) {
        const existed = this.activeTails.has(sessionId);
        const active = await this.ensureActiveTail(sessionId);
        if (active) {
          openedNewTail = !existed;
          // Bring the tail current BEFORE capturing baseline so unread
          // prior-turn `turn_duration` / `tool_result` entries (or concurrent
          // pendingActiveTails reads) cannot mis-dismiss this prompt.
          await this.pollActiveTail(
            active,
            this.viewedNativeIds.has(sessionId),
          );
          baselineSeq = active.events.at(-1)?.seq ?? 0;
          for (const ev of active.events) {
            if (ev.type === "tool_result") {
              preExistingResultCallIds.add(ev.callId);
            }
          }
        }
      }

      // 4. Post-await TOCTOU re-check before promoting into pendingInteractions.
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
        this.spawningRuntimes.has(sessionId)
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
          finishOuter(decision);

          // If this was the final pending hook on the session, clean up
          // hook-only tails and fileless transient rows cleanly.
          if (!this.hasActiveOrInflightHook(sessionId)) {
            const hasTransient = this.transientSessions.has(sessionId);
            const hasFile =
              this.activeTails.has(sessionId) || this.idToPath.has(sessionId);
            if (hasTransient && !hasFile) {
              this.transientSessions.delete(sessionId);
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
    this.watching = true;
    void this.refreshProjectDirWatchers();

    this.fallbackPollTimer = setInterval(() => {
      void this.runFallbackPoll();
    }, this.fallbackPollMs);
    this.fallbackPollTimer.unref();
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
    for (const nativeId of Array.from(this.activeTails.keys())) {
      if (!this.hasActiveOrInflightHook(nativeId)) {
        this.activeTails.delete(nativeId);
      }
    }
    for (const nativeId of Array.from(this.pendingActiveTails.keys())) {
      if (!this.hasActiveOrInflightHook(nativeId)) {
        this.pendingActiveTails.delete(nativeId);
      }
    }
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

    for (const runtime of Array.from(this.runtimes.values())) {
      this.clearIdleTimer(runtime);
      runtime.client.close();
    }
    this.runtimes.clear();
    this.pendingRuntimes.clear();
    this.spawningRuntimes.clear();
    this.pendingInteractions.clear();
    this.transientSessions.clear();
    this.activeTails.clear();
    this.pendingActiveTails.clear();
    this.lastEmittedState.clear();
    this.crashedSessions.clear();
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
    const cwd = indexed?.session.cwd;
    if (!cwd) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Session working directory is unknown",
      );
    }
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
    const claudeHome = this.getClaudeHome();
    const client = this.createClientFn({
      sessionId: nativeId,
      cwd,
      claudeHome,
      claudeCommand: this.claudeCommand,
      onControlRequest: (req) =>
        this.handleControlRequest(client, connSeq, nativeId, req),
      onControlCancel: (controlReqId) =>
        this.handleControlCancel(client, connSeq, nativeId, controlReqId),
      onResult: (res) => this.handleResult(client, nativeId, res),
      onStreamActivity: () => this.triggerImmediateTailPoll(nativeId),
      onClose: (reason) => this.handleClientClosed(client, reason),
    });

    this.spawningRuntimes.add(nativeId);
    this.connectingClients.add(client);
    try {
      await client.connect();
    } catch (error) {
      client.close();
      throw new AgentControlError(
        "runtime_unavailable",
        error instanceof Error
          ? error.message
          : "Failed to start Claude Code process",
      );
    } finally {
      this.connectingClients.delete(client);
      this.spawningRuntimes.delete(nativeId);
    }

    if (this.disposed || !client.isOpen) {
      client.close();
      throw new AgentControlError(
        "runtime_unavailable",
        "Claude driver has been disposed",
      );
    }

    const runtime: ClaudeRuntimeState = {
      nativeId,
      client,
      connSeq,
      spawnedAtMs,
      cwd,
      status: "idle",
      interruptRequested: false,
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
        actions: ["cancel"],
        questions,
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
        ? ["accept", "accept_session", "decline", "cancel"]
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

    const wasInterrupted = runtime.interruptRequested;
    runtime.interruptRequested = false;
    runtime.status = result.isError && !wasInterrupted ? "error" : "idle";

    if (this.getPendingInteractions(nativeId).length === 0) {
      this.scheduleIdleRelease(runtime);
    }
    this.triggerImmediateTailPoll(nativeId);
    void this.emitSessionUpdateForThread(nativeId);
  }

  private handleClientClosed(
    client: ClaudeStreamClient,
    reason?: string,
  ): void {
    const affectedThreads = new Set<string>();
    for (const [nativeId, runtime] of this.runtimes) {
      if (runtime.client === client) {
        this.clearIdleTimer(runtime);
        this.runtimes.delete(nativeId);
        affectedThreads.add(nativeId);
        if (runtime.status === "running" && !runtime.interruptRequested) {
          const detail = reason ?? "unexpected exit";
          logger.warn(
            `Claude Code process closed during active turn for session ${nativeId}: ${detail}`,
          );
          this.crashedSessions.set(nativeId, detail);
        } else {
          logger.debug(
            `Claude stream-json client closed for session ${nativeId} (${reason ?? "normal"})`,
          );
        }
      }
    }

    for (const [reqId, entry] of Array.from(
      this.pendingInteractions.entries(),
    )) {
      if (entry.source === "managed" && entry.client === client) {
        this.pendingInteractions.delete(reqId);
        this.emitInteractionResolved(entry.nativeId, reqId, "expired");
        affectedThreads.add(entry.nativeId);
      }
    }

    for (const nativeId of affectedThreads) {
      void this.emitSessionUpdateForThread(nativeId);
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
    if (runtime.idleTimer) {
      clearTimeout(runtime.idleTimer);
      runtime.idleTimer = undefined;
    }
  }

  private scheduleIdleRelease(runtime: ClaudeRuntimeState): void {
    this.clearIdleTimer(runtime);
    const release = () => {
      runtime.idleTimer = undefined;
      if (this.runtimes.get(runtime.nativeId) !== runtime) {
        return;
      }
      if (
        runtime.status === "running" ||
        this.getPendingInteractions(runtime.nativeId).length > 0
      ) {
        return;
      }
      logger.debug(
        `Releasing idle managed Claude Code process for session ${runtime.nativeId}`,
      );
      this.runtimes.delete(runtime.nativeId);
      runtime.client.close();
      void this.emitSessionUpdateForThread(runtime.nativeId);
    };

    if (this.managedIdleTimeoutMs <= 0) {
      release();
      return;
    }

    runtime.idleTimer = setTimeout(release, this.managedIdleTimeoutMs);
    runtime.idleTimer.unref();
  }

  private triggerImmediateTailPoll(nativeId: string): void {
    const active = this.activeTails.get(nativeId);
    if (active) {
      void this.pollActiveTail(active, true);
    }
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
        const st = await fsPromises.stat(filePath);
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
      const session: UnifiedSession = {
        id: makeSessionId("claude", meta.nativeId),
        agentId: "claude",
        nativeId: meta.nativeId,
        title: meta.title || "Untitled Claude Session",
        cwd: meta.cwd,
        source: meta.source,
        controlMode: "discovered",
        status: "idle",
        capabilities: { ...READ_ONLY_CLAUDE_CAPABILITIES },
        createdAt: meta.createdAt,
        updatedAt: new Date(stat.mtimeMs).toISOString(),
      };
      const indexed: IndexedFile = {
        filePath,
        nativeId: meta.nativeId,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        lastTurnSignal: meta.lastTurnSignal,
        session,
      };
      this.metaCache.set(filePath, indexed);
      this.idToPath.set(meta.nativeId, filePath);
      this.transientSessions.delete(meta.nativeId);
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
  ): Promise<boolean> {
    try {
      const lstat = await fsPromises.lstat(candidatePath);
      if (!lstat.isFile() || lstat.isSymbolicLink()) {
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
      if (await this.isRegularFileWithinProjectsRoot(known)) {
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

    // Deep-link lookup across all project subdirectories by exact `<sessionId>.jsonl` filename.
    const projectDirs = await this.listProjectDirs();
    const targetName = `${nativeId}.jsonl`;
    for (const { dirPath } of projectDirs) {
      const candidate = path.resolve(dirPath, targetName);
      if (!(await this.isRegularFileWithinProjectsRoot(candidate))) {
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

    holder.promise = (async () => {
      const filePath = await this.resolveFilePath(nativeId);
      if (!filePath) {
        return undefined;
      }

      const nowIso = new Date(this.now()).toISOString();
      const normalizer = new ClaudeTranscriptNormalizer(nativeId, nowIso);
      const tailer = new JsonlTailer(filePath);
      const state: ActiveTailState = {
        filePath,
        nativeId,
        tailer,
        normalizer,
        events: [],
        session: normalizer.buildSession(0, this.now()),
        lastMtimeMs: 0,
        lastSize: 0,
        reading: null,
        pendingRead: false,
        pendingEmit: false,
      };
      this.activeTails.set(nativeId, state);
      this.transientSessions.delete(nativeId);
      await this.pollActiveTail(state, holder.emitInitial);
      return state;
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
  ): Promise<void> {
    if (state.reading) {
      state.pendingRead = true;
      state.pendingEmit = state.pendingEmit || emitEvents;
      await state.reading;
      return;
    }

    let shouldEmit = emitEvents;
    const run = async () => {
      do {
        state.pendingRead = false;
        shouldEmit = shouldEmit || state.pendingEmit;
        state.pendingEmit = false;

        if (!(await this.isRegularFileWithinProjectsRoot(state.filePath))) {
          state.pendingRead = false;
          state.pendingEmit = false;
          this.activeTails.delete(state.nativeId);
          return;
        }

        let result;
        try {
          result = await state.tailer.readNewLines();
        } catch (error) {
          logger.debug(
            `Failed to tail Claude session ${state.filePath}:`,
            error,
          );
          state.pendingRead = false;
          state.pendingEmit = false;
          return;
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
          // Always broadcast `reset` when truncation occurs on an active tail so
          // SSE clients holding an older `afterSeq` cursor resync cleanly.
          if (emitBatch || this.viewedNativeIds.has(state.nativeId)) {
            this.onEventCb?.(state.nativeId, { kind: "reset" });
          }
        }

        const newEvents: UnifiedEvent[] = [];
        for (const line of result.lines) {
          const produced = state.normalizer.feedLine(line);
          for (const ev of produced) {
            state.events.push(ev);
            newEvents.push(ev);
          }
        }

        const prevSession = state.session;
        const mtimeMs = result.mtimeMs || state.lastMtimeMs;
        const nextSession = state.normalizer.buildSession(mtimeMs, this.now());
        state.lastMtimeMs = mtimeMs;
        state.lastSize = result.size;
        state.lastTurnSignal = state.normalizer.turnSignal;
        state.session = nextSession;

        this.metaCache.set(state.filePath, {
          filePath: state.filePath,
          nativeId: nextSession.nativeId,
          mtimeMs: state.lastMtimeMs,
          size: state.lastSize,
          lastTurnSignal: state.lastTurnSignal,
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
        }
        if (
          newEvents.length > 0 ||
          result.truncated ||
          prevSession.updatedAt !== nextSession.updatedAt ||
          prevSession.title !== nextSession.title
        ) {
          const owners = await this.scanExternalSessionOwners();
          const decorated = this.decorateSession(
            nextSession,
            state.lastTurnSignal,
            state.lastMtimeMs,
            owners.get(state.nativeId),
          );
          const prevEmitted = this.lastEmittedState.get(state.nativeId);
          const pendingCount = decorated.pendingInteractions?.length ?? 0;
          if (
            emitBatch ||
            !prevEmitted ||
            prevEmitted.title !== decorated.title ||
            prevEmitted.status !== decorated.status ||
            prevEmitted.lockState !== decorated.lockState ||
            prevEmitted.controlMode !== decorated.controlMode ||
            prevEmitted.pendingCount !== pendingCount ||
            prevSession.title !== nextSession.title
          ) {
            this.lastEmittedState.set(state.nativeId, {
              title: decorated.title,
              status: decorated.status,
              lockState: decorated.lockState,
              controlMode: decorated.controlMode,
              pendingCount,
            });
            this.onSessionCb?.({
              type: "session_upsert",
              sessionId: decorated.id,
              session: decorated,
            });
          }
        }
        shouldEmit = false;
      } while (state.pendingRead);
    };

    state.reading = run().finally(() => {
      state.reading = null;
    });
    await state.reading;
  }

  private async refreshProjectDirWatchers(): Promise<void> {
    if (!this.watching) {
      return;
    }
    const projectsRoot = this.getProjectsRoot();
    this.ensureDirWatched(projectsRoot, true);

    const projectDirs = await this.listProjectDirs();
    if (!this.watching) {
      return;
    }
    const desired = new Set<string>([projectsRoot]);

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
    const indexed = await this.indexFileMetadata(filePath);
    if (!indexed) {
      if (prev) {
        this.activeTails.delete(prev.nativeId);
        this.onSessionCb?.({
          type: "session_removed",
          sessionId: prev.session.id,
        });
      }
      return;
    }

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
    const decorated = this.decorateSession(
      indexed.session,
      indexed.lastTurnSignal,
      indexed.mtimeMs,
      owners.get(indexed.nativeId),
    );
    this.lastEmittedState.set(indexed.nativeId, {
      title: decorated.title,
      status: decorated.status,
      lockState: decorated.lockState,
      controlMode: decorated.controlMode,
      pendingCount: decorated.pendingInteractions?.length ?? 0,
    });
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
      // 1. Poll actively viewed sessions AND sessions with pending hook
      // interactions directly (independent of the top-12 recent file window).
      const pinnedIds = new Set<string>([
        ...this.viewedNativeIds,
        ...this.getHookPendingNativeIds(),
      ]);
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
      const recentFiles = await this.collectRecentSessionFiles(12);
      for (const filePath of recentFiles) {
        const prev = this.metaCache.get(filePath);
        const indexed = await this.indexFileMetadata(filePath);
        if (!indexed) {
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
        const prevEmitted = this.lastEmittedState.get(indexed.nativeId);
        const pendingCount = decorated.pendingInteractions?.length ?? 0;
        if (
          !prev ||
          prev.mtimeMs !== indexed.mtimeMs ||
          prev.size !== indexed.size ||
          !prevEmitted ||
          prevEmitted.title !== decorated.title ||
          prevEmitted.status !== decorated.status ||
          prevEmitted.lockState !== decorated.lockState ||
          prevEmitted.controlMode !== decorated.controlMode ||
          prevEmitted.pendingCount !== pendingCount
        ) {
          this.lastEmittedState.set(indexed.nativeId, {
            title: decorated.title,
            status: decorated.status,
            lockState: decorated.lockState,
            controlMode: decorated.controlMode,
            pendingCount,
          });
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
