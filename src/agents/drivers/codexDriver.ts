import * as fs from "fs";
import * as fsPromises from "fs/promises";
import * as os from "os";
import * as path from "path";

import { logger } from "../../utils/logger";
import type { AgentDriver } from "../driver";
import { JsonlTailer } from "../jsonlTailer";
import {
  type AgentCapabilities,
  type AgentInfo,
  type AssistantMessagePhase,
  type SessionDelta,
  type SessionStatus,
  type SessionStreamEvent,
  type ToolKind,
  type UnifiedEvent,
  type UnifiedSession,
  makeSessionId,
} from "../types";

const PHASE1_CODEX_CAPABILITIES: AgentCapabilities = {
  discoverSessions: true,
  liveTail: true,
  sendMessage: false,
  steerTurn: false,
  approveInteraction: false,
  interruptTurn: false,
  forkSession: false,
};

const DEFAULT_LIST_LIMIT = 50;
const RUNNING_RECENCY_MS = 2 * 60 * 1000;
const WATCH_DEBOUNCE_MS = 150;
const FALLBACK_POLL_MS = 2_000;
const TITLE_MAX_LENGTH = 140;
/**
 * Upper bound when reading prefix metadata from a rollout file for the session
 * list view. Real `codex-cli` rollouts embed base_instructions + AGENTS.md
 * before the first UserMessage (~35-120 KB), so we stream chunks until both
 * `session_meta` and the first user message are found, capped at this limit.
 */
const METADATA_SCAN_MAX_BYTES = 256 * 1024;
const METADATA_CHUNK_BYTES = 32 * 1024;
const TAIL_STATUS_READ_BYTES = 16 * 1024;
const ROLLOUT_FILE_PATTERN = /^rollout-.*\.jsonl$/;
const NUMERIC_DIR_PATTERN = /^\d+$/;

export interface CodexDriverOptions {
  /** Override function resolving the Codex home directory (defaults to CODEX_HOME or ~/.codex). */
  getCodexHome?: () => string;
  /** Override current time (for deterministic unit tests). */
  now?: () => number;
  /** Debounce window for fs.watch bursts (ms). */
  watchDebounceMs?: number;
  /** Fallback stat poll interval for actively watched files (ms). */
  fallbackPollMs?: number;
}

interface RolloutMeta {
  nativeId: string;
  cwd: string;
  source: string;
  createdAt: string;
  title: string;
  lastTurnSignal?: "running" | "idle";
}

interface IndexedFile {
  filePath: string;
  nativeId: string;
  mtimeMs: number;
  size: number;
  session: UnifiedSession;
}

interface ActiveTailState {
  filePath: string;
  nativeId: string;
  tailer: JsonlTailer;
  normalizer: CodexRolloutNormalizer;
  events: UnifiedEvent[];
  session: UnifiedSession;
  lastMtimeMs: number;
  lastSize: number;
  reading: Promise<void> | null;
  pendingRead: boolean;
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

function truncateTitle(text: string): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length <= TITLE_MAX_LENGTH) {
    return cleaned;
  }
  return `${cleaned.slice(0, TITLE_MAX_LENGTH - 1)}…`;
}

function extractTextFromContent(content: unknown): string {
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
  return parts.join("");
}

function normalizeSource(source: unknown, originator: unknown): string {
  const src = asString(source)?.toLowerCase();
  const orig = asString(originator)?.toLowerCase();
  if (src === "vscode" || orig?.includes("vscode")) {
    return "vscode";
  }
  if (src === "desktop" || orig?.includes("desktop") || orig?.includes("app")) {
    return "desktop";
  }
  if (src === "exec" || orig === "codex_exec") {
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

function isBoilerplateUserMessage(text: string): boolean {
  const trimmed = text.trimStart();
  return (
    trimmed.startsWith("# AGENTS.md instructions") ||
    trimmed.startsWith("<environment_context>") ||
    trimmed.startsWith("<INSTRUCTIONS>")
  );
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

function classifyToolCall(
  name: string,
  namespace: string | undefined,
  parsedInput: unknown,
): { kind: ToolKind; summary?: string } {
  const lowerName = name.toLowerCase();
  const lowerNs = namespace?.toLowerCase() ?? "";
  const inputRec = asRecord(parsedInput);

  if (
    lowerNs === "collaboration" ||
    lowerName.includes("agent") ||
    lowerName === "spawn" ||
    lowerName === "task"
  ) {
    return {
      kind: "subagent",
      summary: namespace ? `${namespace}.${name}` : name,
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
  private cwd = "";
  private source = "cli";
  private createdAt: string;
  private updatedAt: string;
  private title = "";
  private currentTurnId: string | undefined;
  private lastTurnSignal: "running" | "idle" | undefined;
  private sawItemCompletedMessages = false;
  /** Call IDs emitted via `response_item` function_call/custom_tool_call so CommandExecution can supersede them. */
  private readonly pendingToolCalls = new Set<string>();
  /** Call IDs already finalized by `CommandExecution` so trailing `function_call_output` is not duplicated. */
  private readonly completedByCommandExec = new Set<string>();
  /** Buffered fallback messages from `response_item:message` in case an older rollout has no `item_completed` events. */
  private readonly fallbackMessages: {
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
  } {
    return {
      nativeId: this.nativeId,
      cwd: this.cwd,
      source: this.source,
      title: this.title,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      lastTurnSignal: this.lastTurnSignal,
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

    const recordType = asString(record.type);
    const ts = asString(record.timestamp) ?? this.updatedAt;
    if (ts) {
      this.updatedAt = ts;
    }
    const payload = asRecord(record.payload);
    if (!payload) {
      return [];
    }

    switch (recordType) {
      case "session_meta":
        this.handleSessionMeta(payload, ts);
        return [];
      case "event_msg":
        return this.handleEventMsg(payload, ts);
      case "response_item":
        return this.handleResponseItem(payload, ts);
      default:
        return [];
    }
  }

  /**
   * If a rollout contained no `event_msg:item_completed` messages (older Codex
   * schema), flush any buffered `response_item:message` user/assistant turns.
   */
  flushFallbackMessages(): UnifiedEvent[] {
    if (this.sawItemCompletedMessages || this.fallbackMessages.length === 0) {
      return [];
    }
    const emitted: UnifiedEvent[] = [];
    for (const msg of this.fallbackMessages) {
      if (msg.role === "user") {
        if (!this.title) {
          this.title = truncateTitle(msg.text);
        }
        emitted.push({
          seq: this.nextSeq++,
          ts: msg.ts,
          ...(msg.turnId ? { turnId: msg.turnId } : {}),
          type: "user_message",
          id: msg.id,
          text: msg.text,
        });
      } else {
        emitted.push({
          seq: this.nextSeq++,
          ts: msg.ts,
          ...(msg.turnId ? { turnId: msg.turnId } : {}),
          type: "assistant_text",
          id: msg.id,
          text: msg.text,
        });
      }
    }
    this.fallbackMessages.length = 0;
    return emitted;
  }

  buildSession(mtimeMs: number, nowMs: number): UnifiedSession {
    const status = inferSessionStatus(this.lastTurnSignal, mtimeMs, nowMs);
    const updatedIso =
      mtimeMs > 0 ? new Date(mtimeMs).toISOString() : this.updatedAt;
    return {
      id: makeSessionId("codex", this.nativeId),
      agentId: "codex",
      nativeId: this.nativeId,
      title: this.title || "Untitled Codex Session",
      cwd: this.cwd,
      source: this.source,
      controlMode: "discovered",
      status,
      capabilities: { ...PHASE1_CODEX_CAPABILITIES },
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
    this.source = normalizeSource(payload.source, payload.originator);
    const created = asString(payload.timestamp) ?? ts;
    if (created) {
      this.createdAt = created;
    }
  }

  private handleEventMsg(
    payload: Record<string, unknown>,
    ts: string,
  ): UnifiedEvent[] {
    const turnId = extractTurnId(payload) ?? this.currentTurnId;
    if (turnId) {
      this.currentTurnId = turnId;
    }

    const eventType = asString(payload.type);
    if (eventType === "task_started") {
      this.lastTurnSignal = "running";
      return [
        {
          seq: this.nextSeq++,
          ts,
          ...(turnId ? { turnId } : {}),
          type: "turn_status",
          status: "running",
        },
      ];
    }

    if (eventType === "task_complete" || eventType === "turn_aborted") {
      this.lastTurnSignal = "idle";
      return [
        {
          seq: this.nextSeq++,
          ts,
          ...(turnId ? { turnId } : {}),
          type: "turn_status",
          status: "idle",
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
        this.sawItemCompletedMessages = true;
        this.fallbackMessages.length = 0;
        const text = extractTextFromContent(item.content).trim();
        if (!text) {
          return [];
        }
        if (!this.title) {
          this.title = truncateTitle(text);
        }
        return [
          {
            seq: this.nextSeq++,
            ts,
            ...(turnId ? { turnId } : {}),
            type: "user_message",
            id: itemId,
            text,
          },
        ];
      }

      case "AgentMessage": {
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
            status: isError ? "error" : "done",
          },
          {
            seq: this.nextSeq++,
            ts,
            ...(turnId ? { turnId } : {}),
            type: "tool_result",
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
  ): UnifiedEvent[] {
    const turnId = extractTurnId(payload) ?? this.currentTurnId;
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
      const callId = asString(payload.call_id);
      if (!callId || this.completedByCommandExec.has(callId)) {
        return [];
      }
      this.pendingToolCalls.delete(callId);
      const output = formatToolOutput(payload.output);
      return [
        {
          seq: this.nextSeq++,
          ts,
          ...(turnId ? { turnId } : {}),
          type: "tool_result",
          callId,
          output,
        },
      ];
    }

    if (itemType === "message" && !this.sawItemCompletedMessages) {
      const role = asString(payload.role);
      if (role !== "user" && role !== "assistant") {
        return [];
      }
      const text = extractTextFromContent(payload.content).trim();
      if (!text) {
        return [];
      }
      if (role === "user" && isBoilerplateUserMessage(text)) {
        return [];
      }
      const id = asString(payload.id) ?? `msg_${this.fallbackMessages.length}`;
      this.fallbackMessages.push({ ts, turnId, role, id, text });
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
  const fallbackId = extractNativeIdFromFilename(filePath);
  const fallbackIso = new Date(stat.mtimeMs || nowMs).toISOString();

  const meta: RolloutMeta = {
    nativeId: fallbackId,
    cwd: "",
    source: "cli",
    createdAt: fallbackIso,
    title: "",
  };

  const handle = await fsPromises.open(filePath, "r");
  try {
    let foundMeta = false;
    let foundTitle = false;
    let fallbackUserTitle = "";
    let position = 0;
    let partial = "";
    const maxBytes = Math.min(stat.size, METADATA_SCAN_MAX_BYTES);
    const buf = Buffer.allocUnsafe(METADATA_CHUNK_BYTES);

    while (position < maxBytes && !(foundMeta && foundTitle)) {
      const toRead = Math.min(buf.length, maxBytes - position);
      const { bytesRead } = await handle.read(buf, 0, toRead, position);
      if (bytesRead <= 0) {
        break;
      }
      position += bytesRead;
      const chunk = partial + buf.subarray(0, bytesRead).toString("utf8");
      const lines = chunk.split("\n");
      partial = lines.pop() ?? "";

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) {
          continue;
        }
        // Quick substring pre-filter avoids JSON.parse on giant tool outputs or world_state lines.
        if (!foundMeta && line.includes('"session_meta"')) {
          try {
            const obj = asRecord(JSON.parse(line));
            if (obj?.type === "session_meta") {
              const payload = asRecord(obj.payload);
              if (payload) {
                meta.nativeId =
                  asString(payload.id) ??
                  asString(payload.session_id) ??
                  meta.nativeId;
                meta.cwd = asString(payload.cwd) ?? meta.cwd;
                meta.source = normalizeSource(
                  payload.source,
                  payload.originator,
                );
                meta.createdAt =
                  asString(payload.timestamp) ??
                  asString(obj.timestamp) ??
                  meta.createdAt;
                foundMeta = true;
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
            const payload = asRecord(obj?.payload);
            const item = asRecord(payload?.item);
            if (
              obj?.type === "event_msg" &&
              payload?.type === "item_completed" &&
              item?.type === "UserMessage"
            ) {
              const text = extractTextFromContent(item.content).trim();
              if (text) {
                meta.title = truncateTitle(text);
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
          line.includes('"user"')
        ) {
          try {
            const obj = asRecord(JSON.parse(line));
            const payload = asRecord(obj?.payload);
            if (
              obj?.type === "response_item" &&
              payload?.type === "message" &&
              payload?.role === "user"
            ) {
              const text = extractTextFromContent(payload.content).trim();
              if (text && !isBoilerplateUserMessage(text)) {
                fallbackUserTitle = truncateTitle(text);
              }
            }
          } catch {
            // Ignore malformed line.
          }
        }
      }
    }

    if (!meta.title && fallbackUserTitle) {
      meta.title = fallbackUserTitle;
    }

    // Tail check only matters when the file was touched recently enough to be "running".
    if (stat.size > 0 && nowMs - stat.mtimeMs < RUNNING_RECENCY_MS) {
      const tailLen = Math.min(stat.size, TAIL_STATUS_READ_BYTES);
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
        for (let i = tailLines.length - 1; i >= 0; i--) {
          const line = tailLines[i].trim();
          if (!line) {
            continue;
          }
          if (
            line.includes('"task_complete"') ||
            line.includes('"turn_aborted"')
          ) {
            meta.lastTurnSignal = "idle";
            break;
          }
          if (line.includes('"task_started"')) {
            meta.lastTurnSignal = "running";
            break;
          }
        }
        // Active rollout being written without a trailing task_complete yet.
        if (meta.lastTurnSignal === undefined && position >= stat.size) {
          // Small file: already read from the beginning.
          meta.lastTurnSignal = "running";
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
      .sort((a, b) => b.localeCompare(a));
  } catch {
    return [];
  }
}

export class CodexDriver implements AgentDriver {
  readonly id = "codex" as const;

  private readonly getCodexHome: () => string;
  private readonly now: () => number;
  private readonly watchDebounceMs: number;
  private readonly fallbackPollMs: number;

  /** Metadata cache keyed by filePath for list view. */
  private readonly metaCache = new Map<string, IndexedFile>();
  /** Fast lookup from nativeId -> filePath. */
  private readonly idToPath = new Map<string, string>();
  /** Active full-file tail states keyed by nativeId. */
  private readonly activeTails = new Map<string, ActiveTailState>();
  /** Sessions explicitly watched by an SSE subscriber (also polled via fallback timer). */
  private readonly viewedNativeIds = new Set<string>();

  private watching = false;
  private onSessionCb?: (delta: SessionDelta) => void;
  private onEventCb?: (nativeId: string, event: SessionStreamEvent) => void;
  private readonly dirWatchers = new Map<string, fs.FSWatcher>();
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>();
  private fallbackPollTimer?: NodeJS.Timeout;
  private watchedDayKey = "";

  constructor(options: CodexDriverOptions = {}) {
    this.getCodexHome =
      options.getCodexHome ??
      (() => process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
    this.now = options.now ?? Date.now;
    this.watchDebounceMs = options.watchDebounceMs ?? WATCH_DEBOUNCE_MS;
    this.fallbackPollMs = options.fallbackPollMs ?? FALLBACK_POLL_MS;
  }

  private getSessionsRoot(): string {
    return path.join(this.getCodexHome(), "sessions");
  }

  async probe(): Promise<AgentInfo> {
    const codexHome = this.getCodexHome();
    const sessionsRoot = this.getSessionsRoot();
    const warnings: string[] = [];

    let homeExists = false;
    try {
      await fsPromises.access(codexHome, fs.constants.R_OK);
      homeExists = true;
    } catch {
      homeExists = false;
    }

    let storageReadable = false;
    let sessionCount = 0;
    try {
      await fsPromises.access(sessionsRoot, fs.constants.R_OK);
      storageReadable = true;
      const sessions = await this.listSessions(DEFAULT_LIST_LIMIT);
      sessionCount = sessions.length;
    } catch {
      storageReadable = false;
      if (!homeExists) {
        warnings.push(`Codex directory not found at ${codexHome}`);
      } else {
        warnings.push(
          `Codex sessions directory not readable at ${sessionsRoot}`,
        );
      }
    }

    return {
      id: "codex",
      displayName: "Codex",
      installed: homeExists || storageReadable,
      storagePath: sessionsRoot,
      storageReadable,
      sessionCount,
      capabilities: { ...PHASE1_CODEX_CAPABILITIES },
      warnings,
    };
  }

  async listSessions(limit = DEFAULT_LIST_LIMIT): Promise<UnifiedSession[]> {
    const boundedLimit = Math.max(1, Math.min(limit, 500));
    const sessionsRoot = this.getSessionsRoot();
    const discoveredFiles = await this.collectRecentRolloutFiles(
      sessionsRoot,
      boundedLimit,
    );

    const results: UnifiedSession[] = [];
    for (const filePath of discoveredFiles) {
      const indexed = await this.indexFileMetadata(filePath);
      if (indexed) {
        // Prefer live state from an active tailer if already open.
        const active = this.activeTails.get(indexed.nativeId);
        results.push(active ? active.session : indexed.session);
      }
    }

    results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return results.slice(0, boundedLimit);
  }

  async getSession(nativeId: string): Promise<UnifiedSession | undefined> {
    const active = this.activeTails.get(nativeId);
    if (active) {
      await this.pollActiveTail(active, false);
      return active.session;
    }

    const filePath = await this.resolveFilePath(nativeId);
    if (!filePath) {
      return undefined;
    }
    const indexed = await this.indexFileMetadata(filePath);
    return indexed?.session;
  }

  async getEvents(nativeId: string, afterSeq = 0): Promise<UnifiedEvent[]> {
    const active = await this.ensureActiveTail(nativeId);
    if (!active) {
      return [];
    }
    await this.pollActiveTail(active, false);
    if (afterSeq <= 0) {
      return active.events.slice();
    }
    return active.events.filter((event) => event.seq > afterSeq);
  }

  watchSession(nativeId: string): void {
    this.viewedNativeIds.add(nativeId);
    void this.ensureActiveTail(nativeId);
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
    this.refreshBoundedDirWatchers();

    this.fallbackPollTimer = setInterval(() => {
      void this.runFallbackPoll();
    }, this.fallbackPollMs);
    this.fallbackPollTimer.unref();
  }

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
    this.activeTails.clear();
    this.viewedNativeIds.clear();
    this.watchedDayKey = "";
  }

  /**
   * Traverses `YYYY/MM/DD` in reverse lexicographical order and stops as soon
   * as `limit` rollout files are collected — never opening older date folders.
   */
  private async collectRecentRolloutFiles(
    sessionsRoot: string,
    limit: number,
  ): Promise<string[]> {
    const files: string[] = [];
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
          for (const name of names) {
            files.push(path.join(dayDir, name));
            if (files.length >= limit) {
              return files;
            }
          }
        }
      }
    }

    return files;
  }

  private async indexFileMetadata(
    filePath: string,
  ): Promise<IndexedFile | undefined> {
    let stat;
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
        cached.session = { ...cached.session, status: decayedStatus };
      }
      return cached;
    }

    try {
      const meta = await scanRolloutMetadata(filePath, stat, nowMs);
      const session: UnifiedSession = {
        id: makeSessionId("codex", meta.nativeId),
        agentId: "codex",
        nativeId: meta.nativeId,
        title: meta.title || "Untitled Codex Session",
        cwd: meta.cwd,
        source: meta.source,
        controlMode: "discovered",
        status: inferSessionStatus(meta.lastTurnSignal, stat.mtimeMs, nowMs),
        capabilities: { ...PHASE1_CODEX_CAPABILITIES },
        createdAt: meta.createdAt,
        updatedAt: new Date(stat.mtimeMs).toISOString(),
      };
      const indexed: IndexedFile = {
        filePath,
        nativeId: meta.nativeId,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        session,
      };
      this.metaCache.set(filePath, indexed);
      this.idToPath.set(meta.nativeId, filePath);
      return indexed;
    } catch (error) {
      logger.debug(`Failed to index Codex rollout ${filePath}:`, error);
      return undefined;
    }
  }

  private async resolveFilePath(nativeId: string): Promise<string | undefined> {
    const known = this.idToPath.get(nativeId);
    if (known) {
      try {
        await fsPromises.access(known, fs.constants.R_OK);
        return known;
      } catch {
        this.idToPath.delete(nativeId);
      }
    }

    // Bounded scan to discover sessions not yet indexed.
    const files = await this.collectRecentRolloutFiles(
      this.getSessionsRoot(),
      200,
    );
    // Prefer filename match before reading metadata.
    for (const filePath of files) {
      if (filePath.endsWith(`${nativeId}.jsonl`)) {
        this.idToPath.set(nativeId, filePath);
        return filePath;
      }
    }
    for (const filePath of files) {
      const indexed = await this.indexFileMetadata(filePath);
      if (indexed?.nativeId === nativeId) {
        return filePath;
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

    const filePath = await this.resolveFilePath(nativeId);
    if (!filePath) {
      return undefined;
    }

    const nowIso = new Date(this.now()).toISOString();
    const normalizer = new CodexRolloutNormalizer(nativeId, nowIso);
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
    };
    this.activeTails.set(nativeId, state);
    await this.pollActiveTail(state, false);
    return state;
  }

  private async pollActiveTail(
    state: ActiveTailState,
    emitEvents: boolean,
  ): Promise<void> {
    if (state.reading) {
      state.pendingRead = true;
      await state.reading;
      return;
    }

    const run = async () => {
      do {
        state.pendingRead = false;
        let result;
        try {
          result = await state.tailer.readNewLines();
        } catch (error) {
          logger.debug(
            `Failed to tail Codex rollout ${state.filePath}:`,
            error,
          );
          return;
        }

        if (result.truncated) {
          const nowIso = new Date(this.now()).toISOString();
          state.normalizer = new CodexRolloutNormalizer(state.nativeId, nowIso);
          state.events = [];
          if (emitEvents) {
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
        const fallbackEvents = state.normalizer.flushFallbackMessages();
        for (const ev of fallbackEvents) {
          state.events.push(ev);
          newEvents.push(ev);
        }

        const prevSession = state.session;
        const nextSession = state.normalizer.buildSession(
          result.mtimeMs || state.lastMtimeMs,
          this.now(),
        );
        state.lastMtimeMs = result.mtimeMs || state.lastMtimeMs;
        state.lastSize = result.size;
        state.session = nextSession;

        // Keep metadata cache in sync with the active tail.
        this.metaCache.set(state.filePath, {
          filePath: state.filePath,
          nativeId: nextSession.nativeId,
          mtimeMs: state.lastMtimeMs,
          size: state.lastSize,
          session: nextSession,
        });
        this.idToPath.set(nextSession.nativeId, state.filePath);

        if (emitEvents) {
          for (const ev of newEvents) {
            this.onEventCb?.(state.nativeId, { kind: "event", event: ev });
          }
          if (
            newEvents.length > 0 ||
            result.truncated ||
            prevSession.status !== nextSession.status ||
            prevSession.title !== nextSession.title ||
            prevSession.updatedAt !== nextSession.updatedAt
          ) {
            this.onSessionCb?.({
              type: "session_upsert",
              sessionId: nextSession.id,
              session: nextSession,
            });
          }
        }
      } while (state.pendingRead);
    };

    state.reading = run().finally(() => {
      state.reading = null;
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

    const root = this.getSessionsRoot();
    const desiredDirs = new Set<string>([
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
      const isDayDir =
        dir === path.join(root, today.year, today.month, today.day) ||
        dir === path.join(root, yesterday.year, yesterday.month, yesterday.day);
      try {
        const watcher = fs.watch(dir, (_eventType, filename) => {
          if (!this.watching) {
            return;
          }
          if (!isDayDir) {
            // A new YYYY / MM / DD directory may have been created.
            this.refreshBoundedDirWatchers();
            return;
          }
          const name = typeof filename === "string" ? filename : "";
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
    for (const name of names) {
      const filePath = path.join(dirPath, name);
      try {
        const stat = await fsPromises.stat(filePath);
        const cached = this.metaCache.get(filePath);
        if (
          !cached ||
          cached.mtimeMs !== stat.mtimeMs ||
          cached.size !== stat.size
        ) {
          await this.handleWatchedFileChange(filePath);
        }
      } catch {
        // File vanished between readdir and stat.
      }
    }
  }

  private async handleWatchedFileChange(filePath: string): Promise<void> {
    if (!this.watching) {
      return;
    }

    const existingCached = this.metaCache.get(filePath);
    const knownNativeId = existingCached?.nativeId;
    if (knownNativeId && this.activeTails.has(knownNativeId)) {
      await this.pollActiveTail(this.activeTails.get(knownNativeId)!, true);
      return;
    }

    // Check if the file was deleted.
    try {
      await fsPromises.access(filePath, fs.constants.R_OK);
    } catch {
      if (existingCached) {
        this.metaCache.delete(filePath);
        this.idToPath.delete(existingCached.nativeId);
        this.activeTails.delete(existingCached.nativeId);
        this.onSessionCb?.({
          type: "session_removed",
          sessionId: existingCached.session.id,
        });
      }
      return;
    }

    const indexed = await this.indexFileMetadata(filePath);
    if (!indexed) {
      return;
    }

    const active = this.activeTails.get(indexed.nativeId);
    if (active) {
      await this.pollActiveTail(active, true);
      return;
    }

    this.onSessionCb?.({
      type: "session_upsert",
      sessionId: indexed.session.id,
      session: indexed.session,
    });
  }

  private async runFallbackPoll(): Promise<void> {
    if (!this.watching) {
      return;
    }

    // Re-evaluate hot dirs across midnight rollover or if sessions/ was created lazily.
    const today = getDateParts(new Date(this.now()));
    const dayKey = `${today.year}-${today.month}-${today.day}`;
    if (dayKey !== this.watchedDayKey || this.dirWatchers.size < 4) {
      this.refreshBoundedDirWatchers();
    }

    // Poll actively viewed sessions (guards against missed fs.watch events on Windows/macOS).
    for (const nativeId of this.viewedNativeIds) {
      const state = this.activeTails.get(nativeId);
      if (state) {
        await this.pollActiveTail(state, true);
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
