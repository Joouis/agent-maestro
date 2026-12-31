import type { SessionActivitySummary, UnifiedEvent } from "./types";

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
