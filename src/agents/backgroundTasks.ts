import { createHash, randomUUID } from "node:crypto";

import {
  DEFAULT_TASK_OUTPUT_BYTES,
  MAX_TASK_OUTPUT_BYTES,
  decodeBoundedUtf8Tail,
} from "./drivers/pathSafety";
import {
  type AgentCapabilities,
  SAFE_TASK_ID_PATTERN,
  type SessionActivitySummary,
  type SessionTask,
  type SessionTaskCapabilities,
  type SessionTaskSnapshot,
  type SessionTaskUsage,
  type TaskOutputResult,
  type UnifiedEvent,
  type UnifiedSession,
} from "./types";

/** Maximum child subagent rows returned by `GET /api/v1/sessions?includeSubagents=1` (separate from parent `limit`). */
export const SUBAGENT_LIST_LIMIT = 50;

/** Read-only capabilities advertised for confirmed subagent sessions. */
export const READ_ONLY_SUBAGENT_CAPABILITIES: Readonly<AgentCapabilities> =
  Object.freeze({
    discoverSessions: true,
    liveTail: true,
    sendMessage: false,
    steerTurn: false,
    queueMessage: false,
    approveInteraction: false,
    interruptTurn: false,
    forkSession: false,
    renameSession: false,
    configureSession: false,
    createSession: false,
    deleteSession: false,
  });

/**
 * True when a session is a confirmed subagent (including orphaned native
 * subagents without a resolved `lineage.parentSessionId`), which must stay
 * strictly read-only across all mutation paths and excluded from sidebar pins
 * and unread-result tracking.
 */
export function isConfirmedSubagentSession(
  session: Pick<UnifiedSession, "lineage" | "source"> | undefined,
): boolean {
  if (!session) {
    return false;
  }
  return (
    session.lineage?.relation === "subagent" || session.source === "subagent"
  );
}

/**
 * True when a session was launched non-interactively (SDK / `codex exec` / `claude -p`).
 * Mirrors `web/src/agentMeta.ts#isProgrammaticSource`.
 */
export function isProgrammaticSource(source: string | undefined): boolean {
  if (!source) {
    return false;
  }
  const kind = source.trim().toLowerCase();
  return kind === "sdk" || kind === "sdk-cli" || kind === "exec";
}

/**
 * Sessions excluded from all user-facing Podium notifications (approvals,
 * questions, errors, removals, and reply-finished alerts): confirmed subagents
 * and programmatic (`exec`/`sdk`/`sdk-cli`) runs. Parent sessions still notify
 * when a child subagent's approval bubbles up onto the parent's `pendingInteractions`.
 */
export function isNotificationExcludedSession(
  session: Pick<UnifiedSession, "lineage" | "source"> | undefined,
): boolean {
  if (!session) {
    return false;
  }
  return (
    isConfirmedSubagentSession(session) || isProgrammaticSource(session.source)
  );
}

/**
 * Identifies transcript events that open a visible conversation turn.
 * Passive `agent_notice` events (`opensTurn !== true`) are turn-neutral;
 * autonomous follow-up notices (`opensTurn === true`) open a turn so windowing,
 * TurnJournal slicing, TurnPresentation grouping, and TurnChanges attribute
 * autonomous replies cleanly without polluting human-prompt indexing (`promptIndex`).
 */
export type TurnOpenerEvent = Extract<
  UnifiedEvent,
  { type: "user_message" | "agent_notice" }
>;

export function isTurnOpener<
  T extends Pick<UnifiedEvent, "type"> & { opensTurn?: boolean },
>(event: T): event is Extract<T, { type: "user_message" | "agent_notice" }> {
  return (
    event.type === "user_message" ||
    (event.type === "agent_notice" && event.opensTurn === true)
  );
}

/**
 * True when an event is a passive `agent_notice` (completion or status notice
 * that did NOT wake the session into an autonomous follow-up turn).
 */
export function isPassiveAgentNotice<
  T extends Pick<UnifiedEvent, "type"> & { opensTurn?: boolean },
>(event: T): event is Extract<T, { type: "agent_notice" }> {
  return event.type === "agent_notice" && event.opensTurn !== true;
}

/**
 * Default inactivity ceiling (30 minutes) for drivers without a live
 * background-task liveness RPC (Claude Code, Antigravity). Prevents leaked
 * idle CLI processes when a task crashes or exits without emitting a
 * completion frame while still allowing actively logging dev servers to run.
 */
export const DEFAULT_BACKGROUND_IDLE_MAX_MS = 30 * 60 * 1000;

export type ManagedBackgroundTaskKind = "shell" | "subagent" | "timer";

export interface ManagedBackgroundTaskEntry {
  readonly id: string;
  readonly kind: ManagedBackgroundTaskKind;
  label?: string;
  readonly startedAt: number;
  /** Producer start timestamp (ms) when supplied by the CLI (e.g. Claude `start_time` / `written_at`). */
  producerStartedAtMs?: number;
  lastActivityAt: number;
  /** Optional known log file path used only to detect growth as activity (never as standalone liveness proof). */
  logPath?: string;
  lastLogSize?: number;
  lastLogMtimeMs?: number;
}

export interface ManagedBackgroundTaskTrackerOptions {
  /** Inactivity ceiling in milliseconds before releasing unresolved tasks (default 30 min). */
  maxInactivityMs?: number;
  /** Optional clock override for deterministic unit tests. */
  now?: () => number;
  /** Optional stat probe for known task log files (size + mtime growth counts as activity). */
  probeLogActivity?: (
    logPath: string,
  ) => Promise<{ size: number; mtimeMs: number } | undefined>;
}

/**
 * Minimal per-runtime background task & autonomous wake-up tracker shared by
 * managed drivers in Phase 0b. Tracks ONLY tasks confirmed active during this
 * managed runtime's lifetime — disk-only `unknown` tasks are never added here
 * and never trigger idle-release deferral.
 */
export class ManagedBackgroundTaskTracker {
  private readonly tasks = new Map<string, ManagedBackgroundTaskEntry>();
  private readonly maxInactivityMs: number;
  private readonly now: () => number;
  private readonly probeLogActivity?: ManagedBackgroundTaskTrackerOptions["probeLogActivity"];
  private lastRuntimeActivityAt: number;
  private autonomousTurnActive = false;

  constructor(options: ManagedBackgroundTaskTrackerOptions = {}) {
    this.maxInactivityMs =
      options.maxInactivityMs ?? DEFAULT_BACKGROUND_IDLE_MAX_MS;
    this.now = options.now ?? (() => Date.now());
    this.probeLogActivity = options.probeLogActivity;
    this.lastRuntimeActivityAt = this.now();
  }

  /** Record runtime stdout / transcript growth / task event activity. */
  touchActivity(at = this.now()): void {
    if (at > this.lastRuntimeActivityAt) {
      this.lastRuntimeActivityAt = at;
    }
  }

  /** Start or refresh a runtime-confirmed active task. */
  upsertTask(input: {
    id: string;
    kind: ManagedBackgroundTaskKind;
    label?: string;
    logPath?: string;
    /** Optional producer start timestamp (ms) from the CLI frame (e.g. `start_time` / `written_at` / `timestamp`). */
    startedAtMs?: number;
  }): boolean {
    const ts = this.now();
    const existing = this.tasks.get(input.id);
    if (existing) {
      let metadataChanged = false;
      if (input.label !== undefined && input.label !== existing.label) {
        existing.label = input.label;
        metadataChanged = true;
      }
      if (input.logPath !== undefined && input.logPath !== existing.logPath) {
        existing.logPath = input.logPath;
        existing.lastLogSize = undefined;
        existing.lastLogMtimeMs = undefined;
        metadataChanged = true;
      }
      if (
        input.startedAtMs !== undefined &&
        (existing.producerStartedAtMs === undefined ||
          input.startedAtMs < existing.producerStartedAtMs)
      ) {
        existing.producerStartedAtMs = input.startedAtMs;
      }
      existing.lastActivityAt = ts;
      this.touchActivity(ts);
      return metadataChanged;
    }
    this.touchActivity(ts);
    this.completedTaskIds.delete(input.id);
    this.completedSubagentIntervals.delete(input.id);
    this.foregroundTaskIds.delete(input.id);
    this.pendingCountSubagentIds.delete(input.id);
    this.tasks.set(input.id, {
      id: input.id,
      kind: input.kind,
      label: input.label,
      startedAt: ts,
      ...(input.startedAtMs !== undefined
        ? { producerStartedAtMs: input.startedAtMs }
        : {}),
      lastActivityAt: ts,
      ...(input.logPath ? { logPath: input.logPath } : {}),
    });
    return true;
  }

  /**
   * Mark a task ID as known foreground-only (e.g. Claude `task_started` with
   * `is_backgrounded: false`) so its later terminal frame never decrements
   * count-only `pendingBackgroundAgentCount`.
   */
  markForegroundTask(id: string): void {
    this.foregroundTaskIds.add(id);
    this.pendingCountSubagentIds.delete(id);
  }

  isForegroundTask(id: string): boolean {
    return this.foregroundTaskIds.has(id);
  }

  /**
   * Mark a tracked task finished. When `options.kind` is `"subagent"`, also
   * reconciles disk-only `pendingBackgroundAgentCount` fallback evidence:
   * - Tracked subagents only decrement `pendingBackgroundAgentCount` if they
   *   were already tracked when the latest `pendingBackgroundAgentCount`
   *   snapshot was recorded (preventing a newer tracked subagent from
   *   canceling out an older count-only subagent).
   * - Untracked subagent terminal IDs are ALWAYS recorded in `completedTaskIds`
   *   (even when `pendingBackgroundAgentCount === 0`) so a paired duplicate
   *   terminal frame (`task_updated` + `task_notification`) cannot decrement an
   *   unrelated count supplied by a disk poll in between.
   */
  completeTask(
    id: string,
    options?: {
      kind?: ManagedBackgroundTaskKind;
      /**
       * Optional producer completion timestamp (ms) from the CLI frame (e.g.
       * Claude `patch.end_time` / `written_at` / `timestamp`). Never fall back
       * to receipt-time `this.now()` for snapshot subtraction so an unstamped
       * delayed frame cannot clear a later snapshot.
       */
      completedAtMs?: number;
      /**
       * Optional producer start timestamp (ms) inferred from the completion
       * frame (e.g. `completedAtMs - duration_ms` on `task_notification`) so
       * `setPendingBackgroundAgentCount` can verify the completed subagent was
       * actually running at `snapshotTimestampMs` (`startedAtMs <= snapshotTs <= completedAtMs`).
       */
      startedAtMs?: number;
    },
  ): { removed: boolean; becameEmpty: boolean } {
    const predatesPendingSnapshot =
      this.pendingCountSnapshotTimestampMs !== undefined &&
      options?.completedAtMs !== undefined &&
      options.completedAtMs < this.pendingCountSnapshotTimestampMs;
    const startedAfterPendingSnapshot =
      this.pendingCountSnapshotTimestampMs !== undefined &&
      options?.startedAtMs !== undefined &&
      options.startedAtMs > this.pendingCountSnapshotTimestampMs;
    const existing = this.tasks.get(id);
    if (existing) {
      this.tasks.delete(id);
      this.foregroundTaskIds.delete(id);
      this.completedTaskIds.add(id);
      if (existing.kind === "subagent") {
        this.recordSubagentCompletion(id, {
          startedAtMs: existing.producerStartedAtMs ?? options?.startedAtMs,
          completedAtMs: options?.completedAtMs,
        });
      }
      const includedInPendingSnapshot = this.pendingCountSubagentIds.delete(id);
      if (
        existing.kind === "subagent" &&
        includedInPendingSnapshot &&
        !predatesPendingSnapshot &&
        this.pendingBackgroundAgentCount > 0
      ) {
        this.pendingBackgroundAgentCount -= 1;
        if (this.pendingBackgroundAgentCount === 0) {
          this.pendingCountSnapshotTimestampMs = undefined;
        }
      }
      this.touchActivity();
      return {
        removed: true,
        becameEmpty:
          this.tasks.size === 0 && this.pendingBackgroundAgentCount === 0,
      };
    }
    if (this.foregroundTaskIds.has(id)) {
      return { removed: false, becameEmpty: false };
    }
    if (options?.kind === "subagent") {
      if (this.completedTaskIds.has(id)) {
        // Enrich an already-recorded completion if the paired frame (e.g.
        // `task_notification` after `task_updated`) supplies producer
        // `startedAtMs` / `completedAtMs` provenance.
        this.recordSubagentCompletion(id, {
          startedAtMs: options.startedAtMs,
          completedAtMs: options.completedAtMs,
        });
        return { removed: false, becameEmpty: false };
      }
      // Always record terminal subagent IDs even when `pendingBackgroundAgentCount`
      // is currently 0 so a subsequent paired terminal frame (`task_updated` /
      // `task_notification`) cannot consume an unrelated count loaded in between.
      this.completedTaskIds.add(id);
      this.recordSubagentCompletion(id, {
        startedAtMs: options.startedAtMs,
        completedAtMs: options.completedAtMs,
      });
      if (
        this.pendingBackgroundAgentCount > 0 &&
        !predatesPendingSnapshot &&
        !startedAfterPendingSnapshot
      ) {
        this.pendingBackgroundAgentCount -= 1;
        if (this.pendingBackgroundAgentCount === 0) {
          this.pendingCountSnapshotTimestampMs = undefined;
        }
        this.touchActivity();
        return {
          removed: true,
          becameEmpty:
            this.tasks.size === 0 && this.pendingBackgroundAgentCount === 0,
        };
      }
    }
    return { removed: false, becameEmpty: false };
  }

  /**
   * Update an already-tracked task's label/activity (e.g. from `task_progress`)
   * without creating a new background task for foreground-only work or reviving
   * a completed task.
   */
  updateTrackedTask(
    id: string,
    patch: { label?: string },
  ): { updated: boolean; changed: boolean } {
    const existing = this.tasks.get(id);
    if (!existing) {
      return { updated: false, changed: false };
    }
    const ts = this.now();
    existing.lastActivityAt = ts;
    this.touchActivity(ts);
    let changed = false;
    if (patch.label !== undefined && patch.label !== existing.label) {
      existing.label = patch.label;
      changed = true;
    }
    return { updated: true, changed };
  }

  /**
   * Replace the full active set for a kind (or all kinds) from an authoritative
   * snapshot such as Claude `system/background_tasks_changed` or Codex
   * `thread/backgroundTerminals/list`. Does NOT bump the inactivity clock when
   * re-confirming an unchanged task set so periodic polling cannot defeat
   * `maxInactivityMs`.
   */
  reconcileTasks(
    entries: ReadonlyArray<{
      id: string;
      kind: ManagedBackgroundTaskKind;
      label?: string;
      logPath?: string;
      startedAtMs?: number;
    }>,
    scopeKinds?: ReadonlySet<ManagedBackgroundTaskKind>,
  ): { changed: boolean; becameEmpty: boolean } {
    const hadAny = this.tasks.size > 0;
    const incomingIds = new Set(entries.map((e) => e.id));
    let changed = false;
    const ts = this.now();

    for (const [id, existing] of this.tasks) {
      if (scopeKinds && !scopeKinds.has(existing.kind)) {
        continue;
      }
      if (!incomingIds.has(id)) {
        this.tasks.delete(id);
        this.pendingCountSubagentIds.delete(id);
        changed = true;
      }
    }

    for (const entry of entries) {
      const existing = this.tasks.get(entry.id);
      if (existing) {
        if (entry.label !== undefined && entry.label !== existing.label) {
          existing.label = entry.label;
          changed = true;
        }
        if (entry.logPath !== undefined && entry.logPath !== existing.logPath) {
          existing.logPath = entry.logPath;
          existing.lastLogSize = undefined;
          existing.lastLogMtimeMs = undefined;
          changed = true;
        }
        if (
          entry.startedAtMs !== undefined &&
          (existing.producerStartedAtMs === undefined ||
            entry.startedAtMs < existing.producerStartedAtMs)
        ) {
          existing.producerStartedAtMs = entry.startedAtMs;
        }
      } else {
        this.completedTaskIds.delete(entry.id);
        this.completedSubagentIntervals.delete(entry.id);
        this.foregroundTaskIds.delete(entry.id);
        this.pendingCountSubagentIds.delete(entry.id);
        this.tasks.set(entry.id, {
          id: entry.id,
          kind: entry.kind,
          label: entry.label,
          startedAt: ts,
          ...(entry.startedAtMs !== undefined
            ? { producerStartedAtMs: entry.startedAtMs }
            : {}),
          lastActivityAt: ts,
          ...(entry.logPath ? { logPath: entry.logPath } : {}),
        });
        changed = true;
      }
    }

    if (changed) {
      this.touchActivity(ts);
    }
    return {
      changed,
      becameEmpty:
        hadAny &&
        this.tasks.size === 0 &&
        this.pendingBackgroundAgentCount === 0,
    };
  }

  /** Optional pending background agent count reported by live runtime disk records (e.g. Claude `turn_duration.pendingBackgroundAgentCount`). */
  private pendingBackgroundAgentCount = 0;
  /** Producer timestamp (ms) of the latest active `pendingBackgroundAgentCount` snapshot, used to exclude delayed completions predating the snapshot or tasks started after it. */
  private pendingCountSnapshotTimestampMs?: number;
  /** Tracked subagent IDs already present when `pendingBackgroundAgentCount` was last set (only these tracked completions may decrement that snapshot count). */
  private readonly pendingCountSubagentIds = new Set<string>();
  /** Terminal task IDs already reconciled against this tracker (deduplicates paired `task_updated` + `task_notification` frames for count-only subagents). */
  private readonly completedTaskIds = new Set<string>();
  /**
   * Producer-timestamped `[startedAtMs, completedAtMs]` intervals for completed
   * subagents. Only entries with verified producer provenance on BOTH endpoints
   * (`startedAtMs <= snapshotTimestampMs <= completedAtMs`) are subtracted from
   * a lagging disk `turn_duration` count — never subtracting tasks that started
   * after the snapshot or unstamped frames whose completion time is unverified.
   */
  private readonly completedSubagentIntervals = new Map<
    string,
    { startedAtMs?: number; completedAtMs?: number }
  >();
  /** Known foreground-only task IDs that must never decrement count-only `pendingBackgroundAgentCount`. */
  private readonly foregroundTaskIds = new Set<string>();

  private recordSubagentCompletion(
    id: string,
    interval: { startedAtMs?: number; completedAtMs?: number },
  ): void {
    const prev = this.completedSubagentIntervals.get(id);
    const startedAtMs =
      prev?.startedAtMs !== undefined && interval.startedAtMs !== undefined
        ? Math.min(prev.startedAtMs, interval.startedAtMs)
        : (prev?.startedAtMs ?? interval.startedAtMs);
    const completedAtMs =
      prev?.completedAtMs !== undefined && interval.completedAtMs !== undefined
        ? Math.min(prev.completedAtMs, interval.completedAtMs)
        : (prev?.completedAtMs ?? interval.completedAtMs);
    if (startedAtMs !== undefined || completedAtMs !== undefined) {
      this.completedSubagentIntervals.set(id, {
        ...(startedAtMs !== undefined ? { startedAtMs } : {}),
        ...(completedAtMs !== undefined ? { completedAtMs } : {}),
      });
    }
  }

  /**
   * Update runtime-reported pending background agent count (non-negative
   * integer). When `options.snapshotTimestampMs` is provided (e.g. disk
   * `turn_duration.timestamp`), only subagents with verified producer
   * start & completion timestamps straddling the snapshot
   * (`startedAtMs <= snapshotTimestampMs <= completedAtMs`) are subtracted so
   * a lagging disk read arriving after stdout completion reconciles finished
   * members without letting a later-started or unstamped task clear another
   * running subagent's count.
   */
  setPendingBackgroundAgentCount(
    count: number,
    options?: { snapshotTimestampMs?: number },
  ): {
    changed: boolean;
    becameEmpty: boolean;
  } {
    const hadAny = this.tasks.size > 0 || this.pendingBackgroundAgentCount > 0;
    let normalized =
      Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
    if (normalized > 0 && options?.snapshotTimestampMs !== undefined) {
      const snapshotTs = options.snapshotTimestampMs;
      let verifiedCompletedMembers = 0;
      for (const interval of this.completedSubagentIntervals.values()) {
        if (
          interval.startedAtMs !== undefined &&
          interval.completedAtMs !== undefined &&
          interval.startedAtMs <= snapshotTs &&
          interval.completedAtMs >= snapshotTs
        ) {
          verifiedCompletedMembers += 1;
        }
      }
      normalized = Math.max(0, normalized - verifiedCompletedMembers);
    }
    const snapshotIds = new Set<string>();
    if (normalized > 0) {
      const snapshotTs = options?.snapshotTimestampMs;
      for (const [id, task] of this.tasks) {
        if (task.kind !== "subagent") {
          continue;
        }
        // Only treat a currently tracked subagent as a member of this disk
        // snapshot if its producer start time (when known) is not strictly
        // after `snapshotTimestampMs`.
        if (
          snapshotTs !== undefined &&
          task.producerStartedAtMs !== undefined &&
          task.producerStartedAtMs > snapshotTs
        ) {
          continue;
        }
        snapshotIds.add(id);
      }
    }
    this.pendingCountSubagentIds.clear();
    for (const id of snapshotIds) {
      this.pendingCountSubagentIds.add(id);
    }
    this.pendingCountSnapshotTimestampMs =
      normalized > 0 ? options?.snapshotTimestampMs : undefined;
    if (this.pendingBackgroundAgentCount === normalized) {
      return { changed: false, becameEmpty: false };
    }
    this.pendingBackgroundAgentCount = normalized;
    this.touchActivity();
    return {
      changed: true,
      becameEmpty:
        hadAny &&
        this.tasks.size === 0 &&
        this.pendingBackgroundAgentCount === 0,
    };
  }

  get pendingAgentCount(): number {
    return this.pendingBackgroundAgentCount;
  }

  /**
   * Enrich an already-tracked task's `logPath` (e.g. from disk JSONL
   * `toolUseResult.backgroundOutputPath`) without reviving finished tasks or
   * importing historical pre-runtime records.
   */
  attachTaskLogPath(id: string, logPath: string): boolean {
    const existing = this.tasks.get(id);
    if (!existing || existing.logPath === logPath) {
      return false;
    }
    existing.logPath = logPath;
    existing.lastLogSize = undefined;
    existing.lastLogMtimeMs = undefined;
    return true;
  }

  setAutonomousTurnActive(active: boolean): boolean {
    if (this.autonomousTurnActive === active) {
      return false;
    }
    this.autonomousTurnActive = active;
    this.touchActivity();
    return true;
  }

  get isAutonomousTurnActive(): boolean {
    return this.autonomousTurnActive;
  }

  get size(): number {
    return this.tasks.size;
  }

  hasTask(id: string): boolean {
    return this.tasks.has(id);
  }

  getActiveTasks(): ReadonlyArray<ManagedBackgroundTaskEntry> {
    return Array.from(this.tasks.values());
  }

  get lastActivityAt(): number {
    return this.lastRuntimeActivityAt;
  }

  hasActiveWork(): boolean {
    return (
      this.autonomousTurnActive ||
      this.tasks.size > 0 ||
      this.pendingBackgroundAgentCount > 0
    );
  }

  /**
   * Clear all runtime-confirmed state (e.g. on runtime teardown, external-owner
   * handoff, or hard inactivity ceiling expiry).
   */
  clear(): boolean {
    const had =
      this.tasks.size > 0 ||
      this.autonomousTurnActive ||
      this.pendingBackgroundAgentCount > 0;
    this.tasks.clear();
    this.pendingCountSubagentIds.clear();
    this.completedTaskIds.clear();
    this.completedSubagentIntervals.clear();
    this.foregroundTaskIds.clear();
    this.autonomousTurnActive = false;
    this.pendingBackgroundAgentCount = 0;
    this.pendingCountSnapshotTimestampMs = undefined;
    return had;
  }

  /**
   * Evaluate whether idle-release deferral has exceeded `maxInactivityMs`.
   * Checks known task log files (when `probeLogActivity` is provided) so an
   * actively logging dev server resets the inactivity clock without treating
   * log existence as standalone liveness proof.
   */
  async isInactivityCeilingExceeded(): Promise<boolean> {
    if (
      this.autonomousTurnActive ||
      (this.tasks.size === 0 && this.pendingBackgroundAgentCount === 0)
    ) {
      return false;
    }
    if (this.probeLogActivity) {
      const snapshot = [...this.tasks.values()];
      for (const task of snapshot) {
        const probedPath = task.logPath;
        if (!probedPath) {
          continue;
        }
        try {
          const stats = await this.probeLogActivity(probedPath);
          if (
            !stats ||
            this.tasks.get(task.id) !== task ||
            task.logPath !== probedPath
          ) {
            continue;
          }
          const grew =
            task.lastLogSize !== undefined &&
            (stats.size !== task.lastLogSize ||
              stats.mtimeMs > (task.lastLogMtimeMs ?? 0));
          task.lastLogSize = stats.size;
          task.lastLogMtimeMs = stats.mtimeMs;
          if (grew) {
            const probeNow = this.now();
            task.lastActivityAt = probeNow;
            this.touchActivity(probeNow);
          }
        } catch {
          // Best-effort log probe only; ignore vanished/unreadable files.
        }
      }
    }
    if (
      this.autonomousTurnActive ||
      (this.tasks.size === 0 && this.pendingBackgroundAgentCount === 0)
    ) {
      return false;
    }
    return this.now() - this.lastRuntimeActivityAt >= this.maxInactivityMs;
  }

  /**
   * Produce the Phase 0b runtime-confirmed `SessionActivitySummary`, or
   * `undefined` when no runtime-confirmed background work is active.
   */
  toActivitySummary(): SessionActivitySummary | undefined {
    let backgroundRunning = 0;
    let trackedSubagents = 0;
    let trackedNotInSnapshot = 0;
    for (const [id, task] of this.tasks) {
      if (task.kind === "subagent") {
        trackedSubagents++;
        if (!this.pendingCountSubagentIds.has(id)) {
          trackedNotInSnapshot++;
        }
      } else {
        backgroundRunning++;
      }
    }
    const subagentsRunning = Math.max(
      trackedSubagents,
      this.pendingBackgroundAgentCount + trackedNotInSnapshot,
    );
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
}

export function activitySummariesEqual(
  a: SessionActivitySummary | undefined,
  b: SessionActivitySummary | undefined,
): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  return (
    a.backgroundRunning === b.backgroundRunning &&
    a.subagentsRunning === b.subagentsRunning &&
    a.unknown === b.unknown &&
    a.evidence === b.evidence
  );
}

/**
 * Derive a normalized `UnifiedSession.activity` summary combining live runtime
 * counts (when managed) with disk/projected `unknown` counts while enforcing
 * evidence honesty:
 * - `evidence: "runtime"` ONLY when `backgroundRunning + subagentsRunning > 0`
 *   (so finished runtime tasks or disk-only `unknown` tasks never claim
 *   `"runtime"` evidence on a session row).
 * - `evidence: "transcript"` when only `unknown > 0`.
 * - `undefined` when all active and unknown counts are zero.
 */
export function deriveSessionActivitySummary(
  runtimeSummary: SessionActivitySummary | undefined,
  projectedCounts: SessionActivitySummary | undefined,
  fallbackDiskUnknown?: number,
): SessionActivitySummary | undefined {
  // When a live managed runtime exists, `runtimeSummary` is the authoritative
  // source for runtime-confirmed active counts (so decrementing a finished
  // runtime task never lags behind a stale cached `projectedCounts` snapshot);
  // when `runtimeSummary` is undefined, runtime counts are always 0.
  const backgroundRunning =
    runtimeSummary?.evidence === "runtime"
      ? Math.max(0, Math.floor(runtimeSummary.backgroundRunning))
      : 0;
  const subagentsRunning =
    runtimeSummary?.evidence === "runtime"
      ? Math.max(0, Math.floor(runtimeSummary.subagentsRunning))
      : 0;
  const rawUnknown =
    projectedCounts !== undefined
      ? projectedCounts.unknown
      : backgroundRunning > 0 || subagentsRunning > 0
        ? (runtimeSummary?.unknown ?? 0)
        : (fallbackDiskUnknown ?? runtimeSummary?.unknown ?? 0);
  const unknown = Number.isFinite(rawUnknown)
    ? Math.max(0, Math.floor(rawUnknown))
    : 0;
  if (backgroundRunning === 0 && subagentsRunning === 0 && unknown === 0) {
    return undefined;
  }
  return {
    backgroundRunning,
    subagentsRunning,
    unknown,
    evidence:
      backgroundRunning > 0 || subagentsRunning > 0 ? "runtime" : "transcript",
  };
}

/** Hard serialized UTF-8 byte ceiling for a `SessionTaskSnapshot` SSE frame. */
export const MAX_TASK_SNAPSHOT_BYTES = 64 * 1024;
export const MAX_TASK_LABEL_LENGTH = 160;
export const MAX_TASK_DETAIL_LENGTH = 240;
export const MAX_TASK_RESULT_SUMMARY_LENGTH = 2_000;
export const MAX_UNKNOWN_TASKS_IN_SNAPSHOT = 20;
export const MAX_FINISHED_TASKS_IN_SNAPSHOT = 20;

export const PHASE1_TASK_CAPABILITIES: SessionTaskCapabilities = Object.freeze({
  stop: false,
  readOutput: false,
  openTranscript: false,
});

function sliceSafeUtf16(text: string, maxLen: number): string {
  if (text.length <= maxLen) {
    return text;
  }
  let end = maxLen;
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

export function truncateTaskSingleLine(
  raw: string | undefined,
  maxLen: number,
): string | undefined {
  if (!raw) {
    return undefined;
  }
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return undefined;
  }
  if (normalized.length <= maxLen) {
    return normalized;
  }
  const cut = Math.max(1, maxLen - 1);
  return `${sliceSafeUtf16(normalized, cut).trimEnd()}…`;
}

export function truncateTaskMultiline(
  raw: string | undefined,
  maxLen: number,
): string | undefined {
  if (!raw) {
    return undefined;
  }
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    return undefined;
  }
  if (normalized.length <= maxLen) {
    return normalized;
  }
  const cut = Math.max(1, maxLen - 1);
  return `${sliceSafeUtf16(normalized, cut).trimEnd()}…`;
}

/**
 * Produce an opaque URL-safe task identifier matching `SAFE_TASK_ID_PATTERN`
 * (never contains `/` or `:`). Preserves clean `<prefix>-<raw>` forms when
 * already safe; appends a deterministic short hash when sanitizing or clipping
 * so distinct native identifiers cannot collide.
 */
export function sanitizeTaskId(prefix: string, raw: string): string {
  const cleanPrefix =
    prefix
      .replace(/[^A-Za-z0-9._-]+/g, "")
      .replace(/^[^A-Za-z0-9]+/, "")
      .slice(0, 16) || "task";
  const trimmed = raw.trim();
  if (trimmed) {
    const direct = `${cleanPrefix}-${trimmed}`;
    if (SAFE_TASK_ID_PATTERN.test(direct)) {
      return direct;
    }
  }
  const hash = createHash("sha256")
    .update(`${cleanPrefix}:${raw}`)
    .digest("hex")
    .slice(0, 12);
  const cleanedRaw = trimmed
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[_.-]+|[_.-]+$/g, "");
  const suffix = `-${hash}`;
  const maxBodyLen = Math.max(0, 96 - cleanPrefix.length - 1 - suffix.length);
  const body = cleanedRaw.slice(0, maxBodyLen).replace(/[_.-]+$/g, "");
  const candidate = body
    ? `${cleanPrefix}-${body}${suffix}`
    : `${cleanPrefix}${suffix}`;
  return SAFE_TASK_ID_PATTERN.test(candidate) ? candidate : `task-${hash}`;
}

function defaultLabelForTaskKind(kind: SessionTask["kind"]): string {
  switch (kind) {
    case "shell":
      return "Background command";
    case "subagent":
      return "Subagent";
    case "timer":
      return "Scheduled task";
  }
}

function normalizeTaskForSnapshot(task: SessionTask): SessionTask {
  const id = SAFE_TASK_ID_PATTERN.test(task.id)
    ? task.id
    : sanitizeTaskId(task.kind, task.id || task.nativeTaskId || "item");
  const nativeTaskId = truncateTaskSingleLine(task.nativeTaskId, 256) || id;
  const label =
    truncateTaskSingleLine(task.label, MAX_TASK_LABEL_LENGTH) ||
    defaultLabelForTaskKind(task.kind);
  const detail = truncateTaskSingleLine(task.detail, MAX_TASK_DETAIL_LENGTH);
  const resultSummary = truncateTaskMultiline(
    task.resultSummary,
    MAX_TASK_RESULT_SUMMARY_LENGTH,
  );
  // Only verified live runtime evidence may project `state: "running"`.
  const state =
    task.state === "running" && task.stateEvidence !== "runtime"
      ? "unknown"
      : task.state;
  const pendingIds = task.pendingInteractionIds
    ? Array.from(
        new Set(
          task.pendingInteractionIds.filter(
            (v) => typeof v === "string" && v.length > 0,
          ),
        ),
      )
    : [];
  let usage: SessionTaskUsage | undefined;
  if (task.usage) {
    const toolCalls =
      typeof task.usage.toolCalls === "number" &&
      Number.isFinite(task.usage.toolCalls) &&
      task.usage.toolCalls >= 0
        ? Math.floor(task.usage.toolCalls)
        : undefined;
    const tokens =
      typeof task.usage.tokens === "number" &&
      Number.isFinite(task.usage.tokens) &&
      task.usage.tokens >= 0
        ? Math.floor(task.usage.tokens)
        : undefined;
    if (toolCalls !== undefined || tokens !== undefined) {
      usage = {
        ...(toolCalls !== undefined ? { toolCalls } : {}),
        ...(tokens !== undefined ? { tokens } : {}),
      };
    }
  }
  const durationMs =
    typeof task.durationMs === "number" &&
    Number.isFinite(task.durationMs) &&
    task.durationMs >= 0
      ? Math.round(task.durationMs)
      : undefined;
  const exitCode =
    typeof task.exitCode === "number" && Number.isInteger(task.exitCode)
      ? task.exitCode
      : undefined;

  return {
    id,
    kind: task.kind,
    nativeTaskId,
    label,
    ...(detail !== undefined ? { detail } : {}),
    ...(resultSummary !== undefined ? { resultSummary } : {}),
    ...(task.originCallId ? { originCallId: task.originCallId } : {}),
    ...(task.childSessionId ? { childSessionId: task.childSessionId } : {}),
    ...(task.activeChildTurnId
      ? { activeChildTurnId: task.activeChildTurnId }
      : {}),
    state,
    stateEvidence: task.stateEvidence,
    ...(task.startedAt ? { startedAt: task.startedAt } : {}),
    ...(task.endedAt ? { endedAt: task.endedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(usage ? { usage } : {}),
    ...(pendingIds.length > 0 ? { pendingInteractionIds: pendingIds } : {}),
    capabilities: {
      stop: Boolean(task.capabilities.stop),
      readOutput: Boolean(task.capabilities.readOutput),
      openTranscript: Boolean(task.capabilities.openTranscript),
    },
  };
}

function parseIsoTimestampMs(raw: string | undefined): number {
  if (!raw) {
    return Number.NEGATIVE_INFINITY;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

function compareTasksNewestFirst(a: SessionTask, b: SessionTask): number {
  const ta = parseIsoTimestampMs(a.startedAt ?? a.endedAt);
  const tb = parseIsoTimestampMs(b.startedAt ?? b.endedAt);
  if (ta !== tb) {
    return tb - ta;
  }
  const ea = parseIsoTimestampMs(a.endedAt);
  const eb = parseIsoTimestampMs(b.endedAt);
  if (ea !== eb) {
    return eb - ea;
  }
  return a.id.localeCompare(b.id);
}

function compareFinishedTasksNewestFirst(
  a: SessionTask,
  b: SessionTask,
): number {
  const ea = parseIsoTimestampMs(a.endedAt ?? a.startedAt);
  const eb = parseIsoTimestampMs(b.endedAt ?? b.startedAt);
  if (ea !== eb) {
    return eb - ea;
  }
  const sa = parseIsoTimestampMs(a.startedAt);
  const sb = parseIsoTimestampMs(b.startedAt);
  if (sa !== sb) {
    return sb - sa;
  }
  return a.id.localeCompare(b.id);
}

export interface BuildSessionTaskSnapshotInput {
  sessionId: string;
  generation: string;
  revision: number;
  tasks: ReadonlyArray<SessionTask>;
  /**
   * Additional runtime-confirmed running subagents not represented as
   * individual entries in `tasks` (e.g. Claude count-only
   * `pendingBackgroundAgentCount` fallback).
   */
  extraRunningSubagents?: number;
  /** Byte ceiling override for deterministic unit tests (default 64 KiB). */
  maxBytes?: number;
}

/**
 * Build a deterministic `<= 64 KiB` `SessionTaskSnapshot` with authoritative
 * unclipped `counts` and strict 4-tier priority trimming:
 *  1. Runtime-active tasks with pending interactions (newest-first)
 *  2. Remaining runtime-active tasks (newest-first)
 *  3. Up to 20 newest `unknown` tasks
 *  4. Up to 20 newest finished tasks
 * Overflow trims strictly in reverse order (4 → 3 → 2 → 1) and records exact
 * omitted totals in `truncatedFinished`, `truncatedUnknown`, and `truncatedActive`.
 */
export function buildBoundedSessionTaskSnapshot(
  input: BuildSessionTaskSnapshotInput,
): SessionTaskSnapshot {
  const maxBytes = Math.max(256, input.maxBytes ?? MAX_TASK_SNAPSHOT_BYTES);
  // Deduplicate by normalized `id`, preferring later entries in `input.tasks`.
  const deduped = new Map<string, SessionTask>();
  for (const rawTask of input.tasks) {
    const normalized = normalizeTaskForSnapshot(rawTask);
    deduped.set(normalized.id, normalized);
  }
  const allTasks = Array.from(deduped.values());

  let backgroundRunning = 0;
  let runtimeSubagents = 0;
  let unknownCount = 0;
  let anyRuntimeEvidence = false;

  const waitingActive: SessionTask[] = [];
  const otherActive: SessionTask[] = [];
  const unknownAll: SessionTask[] = [];
  const finishedAll: SessionTask[] = [];

  for (const task of allTasks) {
    if (task.stateEvidence === "runtime") {
      anyRuntimeEvidence = true;
    }
    const isRuntimeRunning =
      task.state === "running" && task.stateEvidence === "runtime";
    if (isRuntimeRunning) {
      if (task.kind === "subagent") {
        runtimeSubagents += 1;
      } else {
        backgroundRunning += 1;
      }
      if ((task.pendingInteractionIds?.length ?? 0) > 0) {
        waitingActive.push(task);
      } else {
        otherActive.push(task);
      }
    } else if (task.state === "unknown") {
      unknownCount += 1;
      unknownAll.push(task);
    } else {
      finishedAll.push(task);
    }
  }

  const extraSubagents =
    typeof input.extraRunningSubagents === "number" &&
    Number.isFinite(input.extraRunningSubagents) &&
    input.extraRunningSubagents > 0
      ? Math.floor(input.extraRunningSubagents)
      : 0;
  const subagentsRunning = runtimeSubagents + extraSubagents;
  const counts: SessionActivitySummary = {
    backgroundRunning,
    subagentsRunning,
    unknown: unknownCount,
    evidence:
      anyRuntimeEvidence || backgroundRunning > 0 || subagentsRunning > 0
        ? "runtime"
        : "transcript",
  };

  waitingActive.sort(compareTasksNewestFirst);
  otherActive.sort(compareTasksNewestFirst);
  unknownAll.sort(compareTasksNewestFirst);
  finishedAll.sort(compareFinishedTasksNewestFirst);

  let truncatedActive = 0;
  let truncatedUnknown = Math.max(
    0,
    unknownAll.length - MAX_UNKNOWN_TASKS_IN_SNAPSHOT,
  );
  let truncatedFinished = Math.max(
    0,
    finishedAll.length - MAX_FINISHED_TASKS_IN_SNAPSHOT,
  );

  const unknownKept = unknownAll.slice(0, MAX_UNKNOWN_TASKS_IN_SNAPSHOT);
  const finishedKept = finishedAll.slice(0, MAX_FINISHED_TASKS_IN_SNAPSHOT);

  const compose = (): SessionTaskSnapshot => ({
    sessionId: input.sessionId,
    generation: input.generation,
    revision: input.revision,
    counts,
    tasks: [...waitingActive, ...otherActive, ...unknownKept, ...finishedKept],
    ...(truncatedActive > 0 ? { truncatedActive } : {}),
    ...(truncatedUnknown > 0 ? { truncatedUnknown } : {}),
    ...(truncatedFinished > 0 ? { truncatedFinished } : {}),
  });

  let snapshot = compose();
  while (Buffer.byteLength(JSON.stringify(snapshot), "utf8") > maxBytes) {
    if (finishedKept.length > 0) {
      finishedKept.pop();
      truncatedFinished += 1;
    } else if (unknownKept.length > 0) {
      unknownKept.pop();
      truncatedUnknown += 1;
    } else if (otherActive.length > 0) {
      otherActive.pop();
      truncatedActive += 1;
    } else if (waitingActive.length > 0) {
      waitingActive.pop();
      truncatedActive += 1;
    } else {
      break;
    }
    snapshot = compose();
  }

  return snapshot;
}

/**
 * Re-enforce the serialized UTF-8 byte ceiling on an already-bounded
 * `SessionTaskSnapshot` after federation ID prefixing (`ep:<endpointId>:`)
 * while preserving the owner's authoritative `counts` and accumulating any
 * pre-existing `truncated*` overflow counters.
 */
export function reboundTaskSnapshotToByteCeiling(
  snapshot: SessionTaskSnapshot,
  maxBytes = MAX_TASK_SNAPSHOT_BYTES,
): SessionTaskSnapshot {
  const ceiling = Math.max(256, maxBytes);
  if (Buffer.byteLength(JSON.stringify(snapshot), "utf8") <= ceiling) {
    return snapshot;
  }

  const waitingActive: SessionTask[] = [];
  const otherActive: SessionTask[] = [];
  const unknownKept: SessionTask[] = [];
  const finishedKept: SessionTask[] = [];

  for (const task of snapshot.tasks) {
    const isRuntimeRunning =
      task.state === "running" && task.stateEvidence === "runtime";
    if (isRuntimeRunning) {
      if ((task.pendingInteractionIds?.length ?? 0) > 0) {
        waitingActive.push(task);
      } else {
        otherActive.push(task);
      }
    } else if (task.state === "unknown") {
      unknownKept.push(task);
    } else {
      finishedKept.push(task);
    }
  }

  let truncatedActive = snapshot.truncatedActive ?? 0;
  let truncatedUnknown = snapshot.truncatedUnknown ?? 0;
  let truncatedFinished = snapshot.truncatedFinished ?? 0;

  const compose = (): SessionTaskSnapshot => ({
    sessionId: snapshot.sessionId,
    generation: snapshot.generation,
    revision: snapshot.revision,
    counts: snapshot.counts,
    tasks: [...waitingActive, ...otherActive, ...unknownKept, ...finishedKept],
    ...(truncatedActive > 0 ? { truncatedActive } : {}),
    ...(truncatedUnknown > 0 ? { truncatedUnknown } : {}),
    ...(truncatedFinished > 0 ? { truncatedFinished } : {}),
  });

  let trimmed = compose();
  while (Buffer.byteLength(JSON.stringify(trimmed), "utf8") > ceiling) {
    if (finishedKept.length > 0) {
      finishedKept.pop();
      truncatedFinished += 1;
    } else if (unknownKept.length > 0) {
      unknownKept.pop();
      truncatedUnknown += 1;
    } else if (otherActive.length > 0) {
      otherActive.pop();
      truncatedActive += 1;
    } else if (waitingActive.length > 0) {
      waitingActive.pop();
      truncatedActive += 1;
    } else {
      break;
    }
    trimmed = compose();
  }

  return trimmed;
}

export function taskSnapshotsStructurallyEqual(
  a: SessionTaskSnapshot | undefined,
  b: SessionTaskSnapshot | undefined,
): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  if (
    a.sessionId !== b.sessionId ||
    a.generation !== b.generation ||
    !activitySummariesEqual(a.counts, b.counts) ||
    (a.truncatedActive ?? 0) !== (b.truncatedActive ?? 0) ||
    (a.truncatedUnknown ?? 0) !== (b.truncatedUnknown ?? 0) ||
    (a.truncatedFinished ?? 0) !== (b.truncatedFinished ?? 0) ||
    a.tasks.length !== b.tasks.length
  ) {
    return false;
  }
  return JSON.stringify(a.tasks) === JSON.stringify(b.tasks);
}

interface StoredProjection {
  generation: string;
  revision: number;
  snapshot: SessionTaskSnapshot;
}

/**
 * Per-driver store maintaining independent task-projection `generation`,
 * monotonic `revision`, structural deduplication, and `task_state` change
 * notifications across transcript tail resets.
 */
export class SessionTaskProjectionStore {
  private readonly entries = new Map<string, StoredProjection>();
  private onChanged?: (nativeId: string, snapshot: SessionTaskSnapshot) => void;

  setOnChanged(
    cb: ((nativeId: string, snapshot: SessionTaskSnapshot) => void) | undefined,
  ): void {
    this.onChanged = cb;
  }

  getCached(nativeId: string): SessionTaskSnapshot | undefined {
    return this.entries.get(nativeId)?.snapshot;
  }

  /**
   * Project tasks into a bounded snapshot, bump `revision` only when the
   * projection structurally changes (or `rotateGeneration` is set), and
   * notify the registered listener when changed.
   */
  publish(
    nativeId: string,
    input: {
      sessionId: string;
      tasks: ReadonlyArray<SessionTask>;
      extraRunningSubagents?: number;
      rotateGeneration?: boolean;
      emit?: boolean;
    },
  ): { snapshot: SessionTaskSnapshot; changed: boolean } {
    const prev = this.entries.get(nativeId);
    const generation =
      !prev || input.rotateGeneration ? randomUUID() : prev.generation;
    const nextRevision =
      !prev || input.rotateGeneration ? 1 : prev.revision + 1;
    const candidate = buildBoundedSessionTaskSnapshot({
      sessionId: input.sessionId,
      generation,
      revision: nextRevision,
      tasks: input.tasks,
      extraRunningSubagents: input.extraRunningSubagents,
    });
    if (
      prev &&
      !input.rotateGeneration &&
      taskSnapshotsStructurallyEqual(prev.snapshot, candidate)
    ) {
      return { snapshot: prev.snapshot, changed: false };
    }
    this.entries.set(nativeId, {
      generation,
      revision: nextRevision,
      snapshot: candidate,
    });
    if (input.emit !== false) {
      this.onChanged?.(nativeId, candidate);
    }
    return { snapshot: candidate, changed: true };
  }

  delete(nativeId: string): void {
    this.entries.delete(nativeId);
  }

  clear(): void {
    this.entries.clear();
  }
}

/**
 * Slices a plain-text string down to its final `tailBytes` UTF-8 bytes
 * (clamped to `[1, MAX_TASK_OUTPUT_BYTES]`), rejecting NUL binary bytes and
 * trimming any split leading UTF-8 continuation bytes.
 */
export function sliceTextOutputTail(
  text: string,
  tailBytes = DEFAULT_TASK_OUTPUT_BYTES,
): TaskOutputResult {
  const full = Buffer.from(text, "utf8");
  const totalBytes = full.length;
  if (totalBytes === 0) {
    return { content: "", truncated: false, totalBytes: 0 };
  }
  const clampedTail = Math.min(
    MAX_TASK_OUTPUT_BYTES,
    Math.max(1, Math.floor(tailBytes)),
  );
  const start = Math.max(0, totalBytes - clampedTail);
  return decodeBoundedUtf8Tail(
    full.subarray(start),
    totalBytes,
    start > 0,
    clampedTail,
  );
}

/**
 * Bounded per-task UTF-8 ring buffer for live streamed background shell output
 * (Codex `item/commandExecution/outputDelta`, Copilot `tool.shell_output`).
 * Hard-capped at `MAX_TASK_OUTPUT_BYTES` (256 KiB) in a single circular byte
 * buffer (O(1) per-byte append with zero chunk-array overhead or `shift()`
 * storms under sustained 1-byte deltas) while tracking cumulative `totalBytes`
 * observed across the task's lifetime.
 */
export class BoundedTaskOutputBuffer {
  private readonly maxBytes: number;
  private ring: Buffer | null = null;
  /** Write head index in `[0, ring.length)`. */
  private writePos = 0;
  /** Number of valid bytes currently stored in `ring` (`<= maxBytes`). */
  private storedBytes = 0;
  private totalBytesObserved = 0;

  constructor(maxBytes = MAX_TASK_OUTPUT_BYTES) {
    this.maxBytes = Math.min(
      MAX_TASK_OUTPUT_BYTES,
      Math.max(1, Math.floor(maxBytes)),
    );
  }

  get totalBytes(): number {
    return this.totalBytesObserved;
  }

  append(text: string): void {
    if (!text) {
      return;
    }
    const buf = Buffer.from(text, "utf8");
    if (buf.length === 0) {
      return;
    }
    this.appendRaw(buf);
  }

  private ensureRingCapacity(neededBytes: number): Buffer {
    const target = Math.min(this.maxBytes, Math.max(4096, neededBytes));
    if (!this.ring) {
      const cap = Math.min(this.maxBytes, nextPowerOfTwo(target));
      this.ring = Buffer.allocUnsafe(cap);
      this.writePos = 0;
      this.storedBytes = 0;
      return this.ring;
    }
    if (this.ring.length >= this.maxBytes || neededBytes <= this.ring.length) {
      return this.ring;
    }
    const newCap = Math.min(this.maxBytes, nextPowerOfTwo(target));
    const next = Buffer.allocUnsafe(newCap);
    this.copyStoredTo(next, 0);
    this.ring = next;
    this.writePos = this.storedBytes;
    return this.ring;
  }

  /** Copies all `storedBytes` in chronological order into `dest` starting at `destOffset`. */
  private copyStoredTo(dest: Buffer, destOffset: number): void {
    if (!this.ring || this.storedBytes === 0) {
      return;
    }
    const cap = this.ring.length;
    const start = (this.writePos - this.storedBytes + cap) % cap;
    const firstLen = Math.min(this.storedBytes, cap - start);
    this.ring.copy(dest, destOffset, start, start + firstLen);
    if (firstLen < this.storedBytes) {
      this.ring.copy(
        dest,
        destOffset + firstLen,
        0,
        this.storedBytes - firstLen,
      );
    }
  }

  /** Returns a contiguous copy of all currently stored bytes in chronological order. */
  private snapshotBytes(): Buffer {
    if (!this.ring || this.storedBytes === 0) {
      return Buffer.alloc(0);
    }
    const out = Buffer.allocUnsafe(this.storedBytes);
    this.copyStoredTo(out, 0);
    return out;
  }

  private appendRaw(buf: Buffer): void {
    if (buf.length === 0) {
      return;
    }
    this.totalBytesObserved += buf.length;
    if (buf.length >= this.maxBytes) {
      const ring = this.ensureRingCapacity(this.maxBytes);
      buf.copy(ring, 0, buf.length - this.maxBytes, buf.length);
      this.storedBytes = this.maxBytes;
      this.writePos = 0;
      return;
    }
    const ring = this.ensureRingCapacity(this.storedBytes + buf.length);
    const cap = ring.length;
    const firstLen = Math.min(buf.length, cap - this.writePos);
    buf.copy(ring, this.writePos, 0, firstLen);
    if (firstLen < buf.length) {
      buf.copy(ring, 0, firstLen, buf.length);
    }
    this.writePos = (this.writePos + buf.length) % cap;
    this.storedBytes = Math.min(this.maxBytes, this.storedBytes + buf.length);
  }

  /**
   * Prepends raw buffered bytes and cumulative byte counts from an earlier
   * buffer (e.g. migrating placeholder `callId` output ahead of `shellId`
   * output) without UTF-8 decoding or NUL-byte exceptions.
   */
  prependBuffer(earlier: BoundedTaskOutputBuffer): void {
    if (earlier.totalBytesObserved === 0) {
      return;
    }
    const combinedTotal = earlier.totalBytesObserved + this.totalBytesObserved;
    const currentBytes = this.snapshotBytes();
    const earlierBytes = earlier.snapshotBytes();
    const keepCurrent = currentBytes.subarray(
      Math.max(0, currentBytes.length - this.maxBytes),
    );
    const earlierBudget = Math.max(0, this.maxBytes - keepCurrent.length);
    const keepEarlier =
      earlierBudget > 0
        ? earlierBytes.subarray(
            Math.max(0, earlierBytes.length - earlierBudget),
          )
        : Buffer.alloc(0);
    const combinedLen = keepEarlier.length + keepCurrent.length;
    if (combinedLen > 0) {
      const ring = this.ensureRingCapacity(combinedLen);
      if (keepEarlier.length > 0) {
        keepEarlier.copy(ring, 0);
      }
      if (keepCurrent.length > 0) {
        keepCurrent.copy(ring, keepEarlier.length);
      }
      this.storedBytes = combinedLen;
      this.writePos = combinedLen % ring.length;
    }
    this.totalBytesObserved = combinedTotal;
  }

  /**
   * Reconciles a completed command's full `aggregatedOutput` against already
   * streamed bytes (e.g. when a connection resumed mid-command and captured
   * only post-resume deltas). Preserves a fuller live buffer when the final
   * aggregate is truncated, avoids duplicating already-streamed suffixes, and
   * fills in missing pre-resume prefix bytes when the aggregate ends with the
   * streamed bytes (or contains strictly more bytes).
   */
  reconcileCompletedOutput(aggregatedOutput: string): void {
    if (!aggregatedOutput) {
      return;
    }
    const aggBuf = Buffer.from(aggregatedOutput, "utf8");
    if (aggBuf.length === 0) {
      return;
    }
    if (this.totalBytesObserved === 0) {
      this.appendRaw(aggBuf);
      return;
    }
    // If streamed output already observed at least as many bytes as the final
    // aggregate, keep the fuller streamed buffer (the aggregate may be capped).
    if (this.totalBytesObserved >= aggBuf.length) {
      return;
    }
    // Replace with the fuller aggregate when the live buffer is smaller than
    // the completed output (e.g. post-resume tail or missed early deltas).
    const ring = this.ensureRingCapacity(
      Math.min(aggBuf.length, this.maxBytes),
    );
    const start = Math.max(0, aggBuf.length - this.maxBytes);
    const copyLen = aggBuf.length - start;
    aggBuf.copy(ring, 0, start, aggBuf.length);
    this.storedBytes = copyLen;
    this.writePos = copyLen % ring.length;
    this.totalBytesObserved = aggBuf.length;
  }

  readTail(tailBytes = DEFAULT_TASK_OUTPUT_BYTES): TaskOutputResult {
    if (this.totalBytesObserved === 0 || this.storedBytes === 0 || !this.ring) {
      return {
        content: "",
        truncated: this.totalBytesObserved > 0,
        totalBytes: this.totalBytesObserved,
      };
    }
    const clampedTail = Math.min(
      this.maxBytes,
      Math.max(1, Math.floor(tailBytes)),
    );
    const len = Math.min(this.storedBytes, clampedTail);
    const cap = this.ring.length;
    const start = (this.writePos - len + cap) % cap;
    const slice = Buffer.allocUnsafe(len);
    const firstLen = Math.min(len, cap - start);
    this.ring.copy(slice, 0, start, start + firstLen);
    if (firstLen < len) {
      this.ring.copy(slice, firstLen, 0, len - firstLen);
    }
    const truncated = this.totalBytesObserved > slice.length;
    return decodeBoundedUtf8Tail(
      slice,
      this.totalBytesObserved,
      truncated,
      clampedTail,
    );
  }
}

function nextPowerOfTwo(n: number): number {
  let p = 1;
  while (p < n) {
    p <<= 1;
  }
  return p;
}
