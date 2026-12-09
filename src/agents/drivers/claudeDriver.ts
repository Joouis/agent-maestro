import * as fs from "fs";
import * as fsPromises from "fs/promises";
import * as os from "os";
import * as path from "path";

import { logger } from "../../utils/logger";
import type { AgentDriver } from "../driver";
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
} from "../types";
import {
  type ClaudeControlRequestMessage,
  type ClaudePermissionSuggestion,
  type ClaudeResultMessage,
  ClaudeStreamClient,
  type ClaudeStreamClientOptions,
  isClaudeCliAvailable,
} from "./claudeStreamClient";

const READ_ONLY_CLAUDE_CAPABILITIES: AgentCapabilities = {
  discoverSessions: true,
  liveTail: true,
  sendMessage: false,
  steerTurn: false,
  approveInteraction: false,
  interruptTurn: false,
  forkSession: false,
};

const DISCOVERED_CLAUDE_CAPABILITIES: AgentCapabilities = {
  discoverSessions: true,
  liveTail: true,
  sendMessage: true,
  steerTurn: false,
  approveInteraction: false,
  interruptTurn: false,
  forkSession: false,
};

const MANAGED_CLAUDE_CAPABILITIES: AgentCapabilities = {
  discoverSessions: true,
  liveTail: true,
  sendMessage: true,
  steerTurn: false,
  approveInteraction: true,
  interruptTurn: true,
  forkSession: false,
};

const RUNNING_RECENCY_MS = 2 * 60 * 1000;
const WATCH_DEBOUNCE_MS = 150;
const FALLBACK_POLL_MS = 2_000;
const DEFAULT_LIST_LIMIT = 50;
const DEFAULT_MANAGED_IDLE_TIMEOUT_MS = 60_000;
const MAX_WATCHED_PROJECT_DIRS = 16;
const MAX_TITLE_LENGTH = 140;
const HEAD_SCAN_CHUNK_BYTES = 64 * 1024;
const HEAD_SCAN_MAX_BYTES = 512 * 1024;
const TAIL_SCAN_BYTES = 64 * 1024;
const OWNED_SPAWN_WINDOW_MS = 2_000;
const OWNED_SPAWN_UPPER_WINDOW_MS = 10_000;

const BUSY_LOCK_REASON = "Open in another Claude Code window — live watch only";
const CLI_MISSING_REASON = "Claude CLI not found on PATH — live watch only";
const CROSS_OS_MOUNT_WARNING =
  "Claude home is on a cross-OS mount — interactive control disabled (live watch only)";

const SAFE_NATIVE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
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
  /** Override `claude` executable path/name (default "claude"). */
  claudeCommand?: string;
  /** Override CLI availability probe (for unit tests). */
  checkCliAvailable?: () => Promise<boolean>;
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

interface PendingClaudeInteractionEntry {
  pending: PendingInteraction;
  nativeId: string;
  client: ClaudeStreamClient;
  controlRequestId: string;
  toolName: string;
  originalInput: Record<string, unknown>;
  sessionSuggestions: ClaudePermissionSuggestion[];
  questionTextById?: Map<string, string>;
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

export function isCrossOsClaudeMount(
  claudeHome: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === "linux") {
    const normalized = claudeHome.replace(/\\/g, "/");
    return /^\/mnt\/[a-zA-Z]\//.test(normalized);
  }
  if (platform === "win32") {
    const lower = claudeHome.toLowerCase();
    return (
      lower.startsWith("\\\\wsl$\\") || lower.startsWith("\\\\wsl.localhost\\")
    );
  }
  return false;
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

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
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
    if (tailLen > 0) {
      const tailOffset = stat.size - tailLen;
      const tailBuf = Buffer.allocUnsafe(tailLen);
      const { bytesRead } = await handle.read(tailBuf, 0, tailLen, tailOffset);
      const rawTail = tailBuf.toString("utf8", 0, bytesRead);
      const tailLines = rawTail.split("\n");
      if (tailOffset > 0 && tailLines.length > 0) {
        // Discard leading partial line when reading mid-file.
        tailLines.shift();
      }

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
  private readonly claudeCommand: string;
  private readonly checkCliAvailableFn: () => Promise<boolean>;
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
    Promise<ActiveTailState | undefined>
  >();
  private readonly viewedNativeIds = new Set<string>();

  private readonly runtimes = new Map<string, ClaudeRuntimeState>();
  private readonly pendingRuntimes = new Map<
    string,
    Promise<ClaudeRuntimeState>
  >();
  private readonly connectingClients = new Set<ClaudeStreamClient>();
  private nextConnSeq = 1;
  private readonly pendingInteractions = new Map<
    string,
    PendingClaudeInteractionEntry
  >();
  private readonly lastEmittedState = new Map<
    string,
    { status: SessionStatus; lockState?: SessionLockState }
  >();
  private readonly crashedSessions = new Map<string, string>();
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
    this.claudeCommand = options.claudeCommand ?? "claude";
    this.checkCliAvailableFn =
      options.checkCliAvailable ??
      (() => isClaudeCliAvailable(this.claudeCommand, this.platform));
    this.isPidAliveFn = options.isPidAlive ?? defaultIsPidAlive;
    this.createClientFn =
      options.createStreamClient ?? ((opts) => new ClaudeStreamClient(opts));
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
    const lock: LockInfo | undefined = externalOwner
      ? { state: "busy", reason: BUSY_LOCK_REASON }
      : undefined;
    const crossOsMount = this.isCrossOsMount();

    const controlMode: SessionControlMode = runtime ? "managed" : "discovered";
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
    if (this.cliAvailable === false || crossOsMount || lock?.state === "busy") {
      capabilities = { ...READ_ONLY_CLAUDE_CAPABILITIES };
    } else if (runtime) {
      capabilities = { ...MANAGED_CLAUDE_CAPABILITIES };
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
      const fresh = await this.getSession(nativeId);
      if (!fresh) {
        return;
      }
      this.lastEmittedState.set(nativeId, {
        status: fresh.status,
        lockState: fresh.lockState,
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
      status: decorated.status,
      lockState: decorated.lockState,
    });
    this.onSessionCb?.({
      type: "session_upsert",
      sessionId: decorated.id,
      session: decorated,
    });
  }

  async probe(): Promise<AgentInfo> {
    const claudeHome = this.getClaudeHome();
    const projectsRoot = this.getProjectsRoot();
    const warnings: string[] = [];

    this.cliAvailable = await this.checkCliAvailableFn();
    if (!this.cliAvailable) {
      warnings.push(CLI_MISSING_REASON);
    }

    const crossOsMount = this.isCrossOsMount();
    if (crossOsMount) {
      warnings.push(CROSS_OS_MOUNT_WARNING);
    }

    let homeExists = false;
    try {
      await fsPromises.access(claudeHome, fs.constants.R_OK);
      homeExists = true;
    } catch {
      homeExists = false;
    }

    let storageReadable = false;
    let sessionCount = 0;
    try {
      await fsPromises.access(projectsRoot, fs.constants.R_OK);
      storageReadable = true;
      const sessions = await this.listSessions(DEFAULT_LIST_LIMIT);
      sessionCount = sessions.length;
    } catch {
      storageReadable = false;
      if (!homeExists) {
        warnings.push(`Claude directory not found at ${claudeHome}`);
      } else {
        warnings.push(
          `Claude projects directory not readable at ${projectsRoot}`,
        );
      }
    }

    const canControl = this.cliAvailable && !crossOsMount;
    return {
      id: "claude",
      displayName: "Claude Code",
      installed: this.cliAvailable || homeExists || storageReadable,
      storagePath: projectsRoot,
      storageReadable,
      sessionCount,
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
    for (const filePath of candidates) {
      const indexed = await this.indexFileMetadata(filePath);
      if (!indexed) {
        continue;
      }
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
    if (!filePath) {
      return undefined;
    }
    const indexed = await this.indexFileMetadata(filePath);
    if (!indexed) {
      return undefined;
    }
    return this.decorateSession(
      indexed.session,
      indexed.lastTurnSignal,
      indexed.mtimeMs,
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

    const pending = this.getPendingEntriesForSession(nativeId);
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
      const answers: Record<string, string> = {};
      for (const [qId, values] of Object.entries(reply.answers)) {
        const questionText = entry.questionTextById?.get(qId);
        if (questionText === undefined) {
          throw new AgentControlError(
            "unsupported",
            `Unknown question id "${qId}" in user_input reply`,
          );
        }
        answers[questionText] = values.join(", ");
      }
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

  watchSession(nativeId: string): void {
    this.viewedNativeIds.add(nativeId);
    void this.ensureActiveTail(nativeId).then((active) => {
      if (active && this.watching) {
        this.ensureDirWatched(path.dirname(active.filePath));
      }
    });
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

    this.activeTails.clear();
    this.pendingActiveTails.clear();
    this.viewedNativeIds.clear();
    this.lastEmittedState.clear();
  }

  /** Closes all managed Claude children on server shutdown. */
  dispose(): void {
    this.disposed = true;

    // Emit `expired` for all pending interactions before `stopWatching()` clears `onEventCb`.
    for (const [reqId, entry] of Array.from(
      this.pendingInteractions.entries(),
    )) {
      this.pendingInteractions.delete(reqId);
      this.emitInteractionResolved(entry.nativeId, reqId, "expired");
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
    this.pendingInteractions.clear();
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

    // Conflict guard: refuse to spawn if another live Claude process owns this session.
    const owners = await this.scanExternalSessionOwners();
    if (owners.has(nativeId)) {
      void this.emitSessionUpdateForThread(nativeId);
      throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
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
    if (!entry || entry.client !== client) {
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
      ...(runtime?.cwd ? { cwd: runtime.cwd } : {}),
      actions,
    };

    this.pendingInteractions.set(requestId, {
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
      if (entry.client === client) {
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
  ): Promise<ActiveTailState | undefined> {
    const existing = this.activeTails.get(nativeId);
    if (existing) {
      return existing;
    }

    const inflight = this.pendingActiveTails.get(nativeId);
    if (inflight) {
      return inflight;
    }

    const promise = (async () => {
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
      await this.pollActiveTail(state, false);
      return state;
    })().finally(() => {
      if (this.pendingActiveTails.get(nativeId) === promise) {
        this.pendingActiveTails.delete(nativeId);
      }
    });

    this.pendingActiveTails.set(nativeId, promise);
    return promise;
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

        if (emitBatch) {
          for (const ev of newEvents) {
            this.onEventCb?.(state.nativeId, { kind: "event", event: ev });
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

    const owners = await this.scanExternalSessionOwners();
    const decorated = this.decorateSession(
      indexed.session,
      indexed.lastTurnSignal,
      indexed.mtimeMs,
      owners.get(indexed.nativeId),
    );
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
      // 1. Poll actively watched sessions directly (essential on WSL/Windows mounts).
      for (const nativeId of Array.from(this.viewedNativeIds)) {
        const active = this.activeTails.get(nativeId);
        if (active) {
          try {
            const st = await fsPromises.stat(active.filePath);
            if (
              st.mtimeMs !== active.lastMtimeMs ||
              st.size !== active.lastSize
            ) {
              await this.pollActiveTail(active, true);
            }
          } catch {
            // Ignore vanished file; next scan cleans it up.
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
          await this.pollActiveTail(active, true);
          continue;
        }

        const decorated = this.decorateSession(
          indexed.session,
          indexed.lastTurnSignal,
          indexed.mtimeMs,
          owners.get(indexed.nativeId),
        );
        const prevEmitted = this.lastEmittedState.get(indexed.nativeId);
        if (
          !prev ||
          prev.mtimeMs !== indexed.mtimeMs ||
          prev.size !== indexed.size ||
          !prevEmitted ||
          prevEmitted.status !== decorated.status ||
          prevEmitted.lockState !== decorated.lockState
        ) {
          this.lastEmittedState.set(indexed.nativeId, {
            status: decorated.status,
            lockState: decorated.lockState,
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
