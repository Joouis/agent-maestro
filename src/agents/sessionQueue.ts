import { randomUUID } from "node:crypto";
import * as http from "node:http";

import { MAX_MESSAGE_TEXT_LENGTH } from "../server/schemas/podium";
import {
  MAX_HOST_QUEUE_ITEMS_PER_SESSION,
  MAX_SESSIONS_WITH_QUEUES,
  MAX_SESSION_QUEUE_SNAPSHOT_BYTES,
  type PersistedQueueFile,
  type PersistedQueueItem,
  type PersistedQueueOwner,
  type PersistedSessionQueue,
  PodiumQueueStore,
  QueueStoreError,
  isHostQueueSessionId,
} from "../server/utils/podiumQueueStore";
import { logger } from "../utils/logger";
import { probePidLiveness } from "./drivers/pathSafety";
import {
  AgentControlError,
  type EnqueueSessionMessageInput,
  type EnqueueSessionMessageResult,
  type PendingInteraction,
  type QueuePauseReason,
  type QueuedMessageItem,
  type ResumeSessionQueueInput,
  type SendMessageInput,
  type SendMessageResult,
  type SessionQueueSnapshot,
  type TurnFinishedEvent,
  type UnifiedSession,
  type UpdateSessionQueueItemResult,
} from "./types";

export const QUEUE_OWNER_HEADER = "x-agent-maestro-queue-owner";
const DEFAULT_IDEMPOTENCY_TTL_MS = 120_000;
const MAX_IDEMPOTENCY_ENTRIES = 512;
const ORPHAN_EXPIRY_MS = 14 * 24 * 60 * 60 * 1000;
const OWNER_HEALTH_PROBE_TIMEOUT_MS = 1_500;
const SHUTDOWN_DISPATCH_WAIT_MS = 5_000;

interface CachedEnqueueEntry {
  fingerprint: string;
  item: QueuedMessageItem;
  expiresAt: number;
}

interface InFlightDispatch {
  itemId: string;
  cancelRequested: boolean;
  deferredFinish?: TurnFinishedEvent;
  promise: Promise<void>;
}

interface PendingPauseIntent {
  pauseReason: QueuePauseReason;
  lastError: string;
  updatedAt: string;
}

export interface SessionQueueManagerDeps {
  getSession(sessionId: string): Promise<UnifiedSession | undefined>;
  getPendingInteractions(sessionId: string): PendingInteraction[];
  hasActiveManagedTurn(sessionId: string): boolean;
  hasPendingQuestion?(sessionId: string): boolean;
  sendMessage(
    sessionId: string,
    input: SendMessageInput,
  ): Promise<SendMessageResult>;
  interruptTurnDriver(sessionId: string): Promise<void>;
  emitQueueState(sessionId: string, snapshot: SessionQueueSnapshot): void;
}

export interface SessionQueueManagerOptions {
  store: PodiumQueueStore;
  deps: SessionQueueManagerDeps;
  /** Dedicated random queue-owner ID exposed on local loopback `/health` header. */
  instanceId?: string;
  /** Override current process PID for deterministic tests. */
  pid?: number;
  /** Override live-owner probe for deterministic tests. */
  isOwnerAlive?: (owner: PersistedQueueOwner) => Promise<boolean>;
  /** Override clock for tests. */
  now?: () => number;
  /** Override idempotency TTL in ms (default 120_000). */
  idempotencyTtlMs?: number;
  /** Override orphan pruning age threshold in ms (default 14 days). */
  orphanExpiryMs?: number;
  /** Override shutdown wait time for active dispatches in ms (default 5_000). */
  shutdownWaitMs?: number;
}

function defaultProbeOwnerHealth(
  port: number,
  expectedInstanceId: string,
): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(
      {
        hostname: "127.0.0.1",
        port,
        path: "/health",
        timeout: OWNER_HEALTH_PROBE_TIMEOUT_MS,
      },
      (res) => {
        const headerVal = res.headers[QUEUE_OWNER_HEADER];
        const ownerHeader = Array.isArray(headerVal) ? headerVal[0] : headerVal;
        let body = "";
        res.on("data", (chunk: Buffer | string) => {
          if (body.length < 4096) {
            body += String(chunk);
          }
        });
        res.on("end", () => {
          if (res.statusCode !== 200 || ownerHeader !== expectedInstanceId) {
            resolve(false);
            return;
          }
          try {
            const parsed = JSON.parse(body) as { name?: unknown };
            resolve(parsed?.name === "Agent Maestro");
          } catch {
            resolve(false);
          }
        });
      },
    );
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

function truncateError(message: string | undefined): string | undefined {
  if (!message) {
    return undefined;
  }
  const trimmed = message.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.length > 2048 ? `${trimmed.slice(0, 2045)}...` : trimmed;
}

function ownerKey(owner: PersistedQueueOwner | undefined): string | undefined {
  return owner ? `${owner.instanceId}:${owner.pid}:${owner.port}` : undefined;
}

function toPublicItem(item: PersistedQueueItem): QueuedMessageItem {
  return {
    id: item.id,
    text: item.text,
    status: item.status,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    ...(item.deliveryUncertain ? { deliveryUncertain: true } : {}),
    editable: true,
  };
}

function cloneEntry(entry: PersistedSessionQueue): PersistedSessionQueue {
  return {
    ...(entry.owner ? { owner: { ...entry.owner } } : {}),
    paused: entry.paused,
    ...(entry.pauseReason ? { pauseReason: entry.pauseReason } : {}),
    ...(entry.lastError ? { lastError: entry.lastError } : {}),
    updatedAt: entry.updatedAt,
    items: entry.items.map((item) => ({ ...item })),
  };
}

/**
 * Host-side FIFO message queue engine for Claude Code, GitHub Copilot CLI,
 * and Antigravity CLI, backed by `~/.agent-maestro/podium-queues.json`.
 */
export class SessionQueueManager {
  readonly instanceId: string;
  readonly generation: string;
  private readonly store: PodiumQueueStore;
  private readonly deps: SessionQueueManagerDeps;
  private readonly pid: number;
  private readonly isOwnerAliveOverride?: (
    owner: PersistedQueueOwner,
  ) => Promise<boolean>;
  private readonly now: () => number;
  private readonly idempotencyTtlMs: number;
  private readonly orphanExpiryMs: number;
  private readonly shutdownWaitMs: number;

  private boundPort?: number;
  private armed = false;
  private disarmed = false;
  private storeError?: string;
  private readyPromise?: Promise<void>;
  private shutdownPromise?: Promise<void>;

  /** Cached per-session views (always re-merged against authoritative disk on write). */
  private readonly sessions = new Map<string, PersistedSessionQueue>();
  private readonly revisions = new Map<string, number>();
  /**
   * Last observed lock/capability key per session for emitted snapshots so
   * `notifySessionStateChanged` and `getSessionQueue` bump revisions and push
   * refreshed `queue_state` frames whenever lock-derived writability changes.
   */
  private readonly lastSessionEligibilityKeys = new Map<string, string>();
  private readonly inFlightDispatches = new Map<string, InFlightDispatch>();
  private readonly pendingDrainAfterInteraction = new Set<string>();
  /**
   * Tracks in-flight `enqueueMessage` / `resumeQueue` calls per session (from
   * before `getSession` until commit finishes) so any `TurnFinishedEvent`
   * arriving during disk/lock awaits is buffered and replayed afterward instead
   * of being dropped on an empty/paused cache.
   */
  private readonly inFlightEnqueueOrResume = new Map<string, number>();
  private readonly deferredMutationFinishes = new Map<
    string,
    TurnFinishedEvent
  >();
  /**
   * Item IDs whose `sendMessage` already succeeded but whose post-send removal
   * write to disk failed. Filtered from views and retried on the next store write
   * so this process never resends an already-dispatched prompt.
   */
  private readonly sentPendingRemoval = new Map<string, Set<string>>();
  /**
   * Item IDs proven to have been aborted BEFORE calling `sendMessage` whose
   * disk rollback write failed. Only these IDs may clear a stale `dispatching`
   * flag without requiring uncertain-delivery confirmation.
   */
  private readonly provenPreSendAborts = new Map<string, Set<string>>();
  /**
   * Fail-closed automatic pause intents that failed to persist to disk (e.g.
   * transient lock/read/write error during `persistPauseIfNonEmpty`,
   * `session_busy`, or Step A/B/pre-send-abort rollback). Preserved across disk
   * refreshes and drains until either persisted to disk, explicitly resumed,
   * cleared, or deleted.
   */
  private readonly pendingPauseIntents = new Map<string, PendingPauseIntent>();
  private readonly recentClientRequests = new Map<string, CachedEnqueueEntry>();
  /** Per-session async serialization queue for in-process mutations. */
  private readonly sessionChains = new Map<string, Promise<void>>();
  /** Background drain / pause tasks fired from synchronous hooks (`handleTurnFinished`, etc.). */
  private readonly backgroundTasks = new Set<Promise<void>>();

  constructor(options: SessionQueueManagerOptions) {
    this.store = options.store;
    this.deps = options.deps;
    this.instanceId = options.instanceId ?? randomUUID();
    this.generation = randomUUID();
    this.pid = options.pid ?? process.pid;
    this.isOwnerAliveOverride = options.isOwnerAlive;
    this.now = options.now ?? (() => Date.now());
    this.idempotencyTtlMs =
      options.idempotencyTtlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS;
    this.orphanExpiryMs = options.orphanExpiryMs ?? ORPHAN_EXPIRY_MS;
    this.shutdownWaitMs = options.shutdownWaitMs ?? SHUTDOWN_DISPATCH_WAIT_MS;
  }

  private getCurrentOwner(): PersistedQueueOwner | undefined {
    if (this.boundPort === undefined) {
      return undefined;
    }
    return {
      instanceId: this.instanceId,
      pid: this.pid,
      port: this.boundPort,
    };
  }

  private nextRevision(sessionId: string): number {
    const next = (this.revisions.get(sessionId) ?? 0) + 1;
    this.revisions.set(sessionId, next);
    return next;
  }

  private currentRevision(sessionId: string): number {
    const rev = this.revisions.get(sessionId);
    if (rev !== undefined) {
      return rev;
    }
    return this.nextRevision(sessionId);
  }

  private isOwnedByThisInstance(owner?: PersistedQueueOwner): boolean {
    return owner !== undefined && owner.instanceId === this.instanceId;
  }

  private async isOtherOwnerAlive(
    owner: PersistedQueueOwner | undefined,
  ): Promise<boolean> {
    if (!owner) {
      return false;
    }
    if (owner.instanceId === this.instanceId) {
      return false;
    }
    // Same OS process restarted ProxyServer -> always take over.
    if (owner.pid === this.pid) {
      return false;
    }
    // This instance has already bound `owner.port` -> old owner cannot still serve it.
    if (this.boundPort !== undefined && owner.port === this.boundPort) {
      return false;
    }
    if (this.isOwnerAliveOverride) {
      return this.isOwnerAliveOverride(owner);
    }
    const liveness = probePidLiveness(owner.pid);
    if (liveness === "dead") {
      return false;
    }
    return defaultProbeOwnerHealth(owner.port, owner.instanceId);
  }

  private applyTakeoverRecovery(
    entry: PersistedSessionQueue,
    nowIso: string,
  ): boolean {
    let changed = false;
    let sawDispatching = false;
    for (const item of entry.items) {
      if (item.status === "dispatching") {
        item.status = "queued";
        item.deliveryUncertain = true;
        item.updatedAt = nowIso;
        sawDispatching = true;
        changed = true;
      }
    }
    if (sawDispatching) {
      entry.paused = true;
      entry.pauseReason = "delivery_uncertain";
      entry.lastError =
        "Agent Maestro restarted while this queued message was being sent. Check the transcript before sending again.";
      entry.updatedAt = nowIso;
      changed = true;
    } else if (!entry.paused && entry.items.length > 0) {
      entry.paused = true;
      entry.pauseReason = "restarted";
      entry.lastError = "Queue paused after Agent Maestro restarted.";
      entry.updatedAt = nowIso;
      changed = true;
    }
    const nextOwner = this.getCurrentOwner();
    if (
      nextOwner &&
      (!entry.owner ||
        entry.owner.instanceId !== nextOwner.instanceId ||
        entry.owner.pid !== nextOwner.pid ||
        entry.owner.port !== nextOwner.port)
    ) {
      entry.owner = nextOwner;
      changed = true;
    }
    return changed;
  }

  /**
   * Arms the queue manager strictly after the HTTP port is bound, performing
   * crash/restart/takeover recovery and orphan expiry before serving requests.
   */
  arm(port: number): Promise<void> {
    if (this.disarmed) {
      return Promise.resolve();
    }
    this.boundPort = port;
    this.armed = true;
    if (!this.readyPromise) {
      this.readyPromise = this.runStartupRecovery();
    }
    return this.readyPromise;
  }

  /**
   * Synchronously stops new auto-drains on server shutdown.
   * Follow with `waitForIdleAndRelease()` in `ProxyServer.stop()`.
   */
  disarm(): void {
    this.disarmed = true;
    this.armed = false;
    this.pendingDrainAfterInteraction.clear();
  }

  /**
   * Waits (up to `shutdownWaitMs`) for in-flight dispatches to settle, then
   * releases ownership on entries owned by this instance so the next server
   * instance or same-process restart can take over immediately.
   */
  waitForIdleAndRelease(): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }
    this.disarm();
    this.shutdownPromise = this.performShutdownRelease();
    return this.shutdownPromise;
  }

  private async performShutdownRelease(): Promise<void> {
    if (this.readyPromise) {
      await this.readyPromise.catch(() => undefined);
    }

    // Let active dispatches finish writing/removing before releasing ownership.
    const activeDispatches = Array.from(this.inFlightDispatches.values()).map(
      (d) => d.promise.catch(() => undefined),
    );
    if (activeDispatches.length > 0) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.all(activeDispatches),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.shutdownWaitMs);
          timer.unref?.();
        }),
      ]).finally(() => {
        if (timer) {
          clearTimeout(timer);
        }
      });
    }

    // Wait for queued per-session chains that are not blocked on a hung dispatch.
    const stillDispatchingIds = new Set(this.inFlightDispatches.keys());
    const pendingChains: Promise<void>[] = [];
    for (const [sessionId, chain] of this.sessionChains) {
      if (!stillDispatchingIds.has(sessionId)) {
        pendingChains.push(chain.catch(() => undefined));
      }
    }
    if (pendingChains.length > 0) {
      await Promise.all(pendingChains);
    }

    // Release ownership on settled entries owned by this instance; leave any
    // unsettled dispatch as `dispatching` (and unowned or owned) so recovery
    // marks it `deliveryUncertain: true`.
    try {
      const flushedRemovals: Array<{ sessionId: string; ids: string[] }> = [];
      await this.store.update((state) => {
        let changed = false;
        const nowIso = new Date(this.now()).toISOString();
        for (const [sessionId, entry] of Object.entries(state.sessions)) {
          if (!entry || !this.isOwnedByThisInstance(entry.owner)) {
            continue;
          }
          // Apply any pending in-memory removals first (cleared from
          // `sentPendingRemoval` strictly AFTER `store.update` commits).
          const pendingIds = this.applyPendingRemovalsToEntry(sessionId, entry);
          if (pendingIds.length > 0) {
            flushedRemovals.push({ sessionId, ids: pendingIds });
            changed = true;
          }

          if (stillDispatchingIds.has(sessionId)) {
            // Leave head item as `dispatching` so next startup marks it uncertain.
            delete entry.owner;
            changed = true;
            continue;
          }

          delete entry.owner;
          const pendingPause = this.pendingPauseIntents.get(sessionId);
          if (pendingPause && entry.items.length > 0) {
            this.applyPendingPauseIntentToEntry(entry, pendingPause);
            this.pendingPauseIntents.delete(sessionId);
          } else if (!entry.paused && entry.items.length > 0) {
            entry.paused = true;
            entry.pauseReason = "restarted";
            entry.lastError = "Queue paused after Agent Maestro stopped.";
            entry.updatedAt = nowIso;
          }
          changed = true;
        }
        return { changed, result: undefined };
      });
      for (const flushed of flushedRemovals) {
        this.clearAppliedPendingRemovals(flushed.sessionId, flushed.ids);
      }
    } catch (error) {
      logger.warn(
        "Failed to release Podium queue ownership on shutdown:",
        error,
      );
    }

    await this.store.waitForIdle().catch(() => undefined);
  }

  private async runStartupRecovery(): Promise<void> {
    try {
      // Read first outside the lock to identify candidates for live-owner & orphan checks
      // so we never hold `withClaudeSettingsLock` across network/driver probes.
      let initial: Record<string, PersistedSessionQueue>;
      try {
        initial = (await this.store.readAll()).sessions;
      } catch (error) {
        if (error instanceof QueueStoreError) {
          this.storeError = error.message;
          logger.warn("Podium queue store is unreadable:", error.message);
          return;
        }
        throw error;
      }

      const nowMs = this.now();
      const aliveOwners = new Set<string>();
      const deadOrTakeoverOwners = new Set<string>();
      // Record probed `(ownerKey, updatedAt)` so orphan deletion under lock
      // never deletes an entry that a peer claimed or refreshed after pre-read.
      const orphanExpiredSnapshots = new Map<
        string,
        { ownerKey: string | undefined; updatedAt: string }
      >();

      for (const [sessionId, entry] of Object.entries(initial)) {
        const owner = entry.owner;
        if (owner && !this.isOwnedByThisInstance(owner)) {
          const key = ownerKey(owner)!;
          if (!aliveOwners.has(key) && !deadOrTakeoverOwners.has(key)) {
            const alive = await this.isOtherOwnerAlive(owner).catch(
              () => false,
            );
            if (alive) {
              aliveOwners.add(key);
            } else {
              deadOrTakeoverOwners.add(key);
            }
          }
          if (aliveOwners.has(key)) {
            continue;
          }
        }

        // Orphan expiry check (only for entries older than 14 days).
        const updatedMs = Date.parse(entry.updatedAt);
        if (
          Number.isFinite(updatedMs) &&
          nowMs - updatedMs >= this.orphanExpiryMs
        ) {
          const exists = await this.deps
            .getSession(sessionId)
            .catch(() => ({ id: sessionId }));
          if (!exists) {
            orphanExpiredSnapshots.set(sessionId, {
              ownerKey: ownerKey(entry.owner),
              updatedAt: entry.updatedAt,
            });
          }
        }
      }

      const recoveredIds = await this.store.update<string[]>((state) => {
        let changed = false;
        const nowIso = new Date(this.now()).toISOString();
        const nextCache = new Map<string, PersistedSessionQueue>();
        const touchedIds: string[] = [];

        for (const [sessionId, entry] of Object.entries(state.sessions)) {
          if (!entry || entry.items.length === 0) {
            delete state.sessions[sessionId];
            changed = true;
            continue;
          }

          const expectedOrphan = orphanExpiredSnapshots.get(sessionId);
          if (
            expectedOrphan &&
            ownerKey(entry.owner) === expectedOrphan.ownerKey &&
            entry.updatedAt === expectedOrphan.updatedAt
          ) {
            delete state.sessions[sessionId];
            changed = true;
            continue;
          }

          const owner = entry.owner;
          if (owner && !this.isOwnedByThisInstance(owner)) {
            const key = ownerKey(owner)!;
            // ONLY take over owners explicitly verified dead in the pre-read;
            // any live owner OR unprobed new owner that appeared after pre-read
            // stays read-only until lazily verified on access.
            if (!deadOrTakeoverOwners.has(key)) {
              nextCache.set(sessionId, cloneEntry(entry));
              touchedIds.push(sessionId);
              continue;
            }
          }

          // Takeover or unowned recovery (also recovers unowned leftover `dispatching` items).
          if (this.applyTakeoverRecovery(entry, nowIso)) {
            changed = true;
          }
          nextCache.set(sessionId, cloneEntry(entry));
          touchedIds.push(sessionId);
        }

        this.sessions.clear();
        for (const [id, entry] of nextCache) {
          this.sessions.set(id, entry);
        }
        this.storeError = undefined;
        return { changed, result: touchedIds };
      });

      // Notify any SSE subscribers that connected while startup recovery was
      // still running so restored/paused/uncertain queues appear immediately.
      for (const sessionId of recoveredIds) {
        const entry = this.sessions.get(sessionId);
        if (!entry) {
          continue;
        }
        const session = await this.deps
          .getSession(sessionId)
          .catch(() => undefined);
        if (!session) {
          continue;
        }
        const readOnlyOwnerPort =
          entry.owner && !this.isOwnedByThisInstance(entry.owner)
            ? entry.owner.port
            : undefined;
        const snapshot = this.buildSnapshot(sessionId, session, entry, {
          bumpRevision: true,
          readOnlyOwnerPort,
        });
        this.deps.emitQueueState(sessionId, snapshot);
      }
    } catch (error) {
      const msg =
        error instanceof Error
          ? error.message
          : "Failed to load podium-queues.json";
      this.storeError = msg;
      logger.warn("Podium queue startup recovery failed:", error);
    }
  }

  private trackBackgroundTask(task: Promise<void>): void {
    const tracked = task.catch((err) => {
      logger.debug("Podium queue background task error:", err);
    });
    this.backgroundTasks.add(tracked);
    void tracked.finally(() => {
      this.backgroundTasks.delete(tracked);
    });
  }

  /**
   * Waits for all in-flight dispatches, background drains/pauses, per-session
   * mutation chains, and store writes to settle WITHOUT disarming the manager.
   */
  async waitForIdle(): Promise<void> {
    if (this.readyPromise) {
      await this.readyPromise.catch(() => undefined);
    }
    for (let pass = 0; pass < 32; pass++) {
      const pending: Promise<void>[] = [
        ...Array.from(this.backgroundTasks),
        ...Array.from(this.inFlightDispatches.values()).map((d) =>
          d.promise.catch(() => undefined),
        ),
        ...Array.from(this.sessionChains.values()).map((p) =>
          p.catch(() => undefined),
        ),
      ];
      if (pending.length === 0) {
        await this.store.waitForIdle().catch(() => undefined);
        if (
          this.backgroundTasks.size === 0 &&
          this.inFlightDispatches.size === 0 &&
          this.sessionChains.size === 0
        ) {
          return;
        }
        continue;
      }
      await Promise.all(pending);
      await this.store.waitForIdle().catch(() => undefined);
    }
  }

  async waitForReady(): Promise<void> {
    if (this.readyPromise) {
      await this.readyPromise;
    }
  }

  isDispatching(sessionId: string): boolean {
    return this.inFlightDispatches.has(sessionId);
  }

  hasQueuedItems(sessionId: string): boolean {
    const entry = this.sessions.get(sessionId);
    if (!entry) {
      return false;
    }
    return this.filterSentPendingRemoval(sessionId, entry.items).length > 0;
  }

  private filterSentPendingRemoval(
    sessionId: string,
    items: PersistedQueueItem[],
  ): PersistedQueueItem[] {
    const pending = this.sentPendingRemoval.get(sessionId);
    if (!pending || pending.size === 0) {
      return items;
    }
    return items.filter((item) => !pending.has(item.id));
  }

  private serializeSessionChain<T>(
    sessionId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = this.sessionChains.get(sessionId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.sessionChains.set(sessionId, tail);
    void tail.finally(() => {
      if (this.sessionChains.get(sessionId) === tail) {
        this.sessionChains.delete(sessionId);
      }
    });
    return run;
  }

  private sessionEligibilityKey(session: UnifiedSession): string {
    return [
      session.lockState ?? "",
      session.capabilities.queueMessage ? "1" : "0",
      session.capabilities.sendMessage ? "1" : "0",
      this.deps.hasPendingQuestion?.(session.id) ? "1" : "0",
    ].join("|");
  }

  /**
   * Emits a refreshed `queue_state` frame whenever a subscribed Host session's
   * lock state or queue/send capabilities change (e.g. an external client
   * releases or acquires a lock while a Podium tab is open).
   */
  notifySessionStateChanged(session: UnifiedSession): void {
    if (!isHostQueueSessionId(session.id) || this.disarmed) {
      return;
    }
    const prevKey = this.lastSessionEligibilityKeys.get(session.id);
    const nextKey = this.sessionEligibilityKey(session);
    if (prevKey === undefined || prevKey === nextKey) {
      return;
    }
    const entry = this.sessions.get(session.id);
    const readOnlyOwnerPort =
      entry?.owner && !this.isOwnedByThisInstance(entry.owner)
        ? entry.owner.port
        : undefined;
    const snapshot = this.buildSnapshot(session.id, session, entry, {
      bumpRevision: true,
      readOnlyOwnerPort,
    });
    this.deps.emitQueueState(session.id, snapshot);
  }

  private recordPendingPauseIntent(
    sessionId: string,
    pauseReason: QueuePauseReason,
    lastError: string,
    updatedAt = new Date(this.now()).toISOString(),
  ): PendingPauseIntent {
    const intent: PendingPauseIntent = {
      pauseReason,
      lastError: truncateError(lastError) ?? lastError,
      updatedAt,
    };
    this.pendingPauseIntents.set(sessionId, intent);
    return intent;
  }

  private applyPendingPauseIntentToEntry(
    entry: PersistedSessionQueue,
    intent: PendingPauseIntent,
  ): boolean {
    if (entry.items.length === 0) {
      return false;
    }
    const alreadyMatches =
      entry.paused &&
      entry.pauseReason === intent.pauseReason &&
      entry.lastError === intent.lastError;
    if (alreadyMatches) {
      return false;
    }
    // Do not downgrade a stronger `delivery_uncertain` pause to an ordinary pause.
    if (entry.paused && entry.pauseReason === "delivery_uncertain") {
      return false;
    }
    entry.paused = true;
    entry.pauseReason = intent.pauseReason;
    entry.lastError = intent.lastError;
    entry.updatedAt = intent.updatedAt;
    return true;
  }

  private overlayPendingPauseIntent(
    sessionId: string,
    entry: PersistedSessionQueue | undefined,
  ): PersistedSessionQueue | undefined {
    if (!entry) {
      return undefined;
    }
    const intent = this.pendingPauseIntents.get(sessionId);
    if (!intent || entry.items.length === 0) {
      return entry;
    }
    const copy = cloneEntry(entry);
    this.applyPendingPauseIntentToEntry(copy, intent);
    return copy;
  }

  private buildSnapshot(
    sessionId: string,
    session: UnifiedSession | undefined,
    entry: PersistedSessionQueue | undefined,
    options?: { bumpRevision?: boolean; readOnlyOwnerPort?: number },
  ): SessionQueueSnapshot {
    if (session) {
      this.lastSessionEligibilityKeys.set(
        sessionId,
        this.sessionEligibilityKey(session),
      );
    }
    const revision = options?.bumpRevision
      ? this.nextRevision(sessionId)
      : this.currentRevision(sessionId);

    const effectiveEntry = this.overlayPendingPauseIntent(sessionId, entry);
    const rawItems = effectiveEntry
      ? this.filterSentPendingRemoval(sessionId, effectiveEntry.items)
      : [];
    const items = rawItems.map(toPublicItem);
    const sessionWritable = Boolean(
      session?.capabilities.queueMessage &&
      session.capabilities.sendMessage &&
      session.lockState !== "busy",
    );

    if (options?.readOnlyOwnerPort !== undefined) {
      return {
        sessionId,
        backend: "host",
        generation: this.generation,
        revision,
        items,
        paused: true,
        pauseReason: "read_only_owner",
        lastError: `Managed by another running Agent Maestro instance (port ${options.readOnlyOwnerPort}).`,
        canResume: false,
        writable: false,
        canEnqueue: false,
        ...(this.storeError ? { error: this.storeError } : {}),
      };
    }

    const writable = sessionWritable && !this.storeError && !this.disarmed;
    const paused = items.length > 0 ? Boolean(effectiveEntry?.paused) : false;
    const pauseReason: QueuePauseReason | undefined = paused
      ? effectiveEntry?.pauseReason
      : undefined;
    const lastError = paused ? effectiveEntry?.lastError : undefined;

    const head = items[0];
    const hasPending =
      this.deps.getPendingInteractions(sessionId).length > 0 ||
      Boolean(this.deps.hasPendingQuestion?.(sessionId));
    const hasActiveTurn =
      this.deps.hasActiveManagedTurn(sessionId) ||
      session?.status === "running" ||
      session?.status === "waiting_approval" ||
      session?.status === "waiting_question";
    const isDispatching =
      this.inFlightDispatches.has(sessionId) ||
      items.some((item) => item.status === "dispatching");

    // Expose `canResume` whenever paused (and head is not uncertain, which uses
    // explicit Send Again confirmation) OR when items are sitting unpaused on an
    // idle session with no active managed turn (escape hatch against stuck queues).
    const canResume =
      writable &&
      items.length > 0 &&
      !isDispatching &&
      !hasPending &&
      !head?.deliveryUncertain &&
      (paused || (!hasActiveTurn && session?.status === "idle"));

    return {
      sessionId,
      backend: "host",
      generation: this.generation,
      revision,
      items,
      paused,
      ...(pauseReason ? { pauseReason } : {}),
      ...(lastError ? { lastError } : {}),
      canResume,
      writable,
      canEnqueue: writable,
      ...(this.storeError ? { error: this.storeError } : {}),
    };
  }

  private assertSnapshotSizeWithinLimit(
    sessionId: string,
    entry: PersistedSessionQueue,
  ): void {
    const probe = this.buildSnapshot(sessionId, undefined, entry);
    const bytes = Buffer.byteLength(JSON.stringify(probe), "utf8");
    if (bytes > MAX_SESSION_QUEUE_SNAPSHOT_BYTES) {
      throw new AgentControlError(
        "queue_conflict",
        "Session queue size limit reached (1 MiB). Wait for queued messages to run or remove older items.",
      );
    }
  }

  private async ensureWritableEntryOwner(
    _sessionId: string,
    entry: PersistedSessionQueue | undefined,
  ): Promise<{
    takeOver: boolean;
    probedDeadOwnerKey?: string;
    readOnlyOwnerPort?: number;
  }> {
    if (!entry || entry.items.length === 0) {
      return { takeOver: false };
    }
    if (!entry.owner) {
      return { takeOver: true };
    }
    if (this.isOwnedByThisInstance(entry.owner)) {
      return { takeOver: false };
    }
    const alive = await this.isOtherOwnerAlive(entry.owner).catch(() => false);
    if (alive) {
      return { takeOver: false, readOnlyOwnerPort: entry.owner.port };
    }
    return { takeOver: true, probedDeadOwnerKey: ownerKey(entry.owner) };
  }

  private assertHostSessionWritable(
    sessionId: string,
    session: UnifiedSession | undefined,
    options?: { allowStoreRecovery?: boolean },
  ): UnifiedSession {
    if (!isHostQueueSessionId(sessionId)) {
      throw new AgentControlError(
        "unsupported",
        "Session does not use the Host message queue",
      );
    }
    if (!session) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    if (this.storeError && !options?.allowStoreRecovery) {
      throw new AgentControlError(
        "runtime_unavailable",
        `Message queue storage is unavailable: ${this.storeError}`,
      );
    }
    if (this.disarmed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Message queue manager is shutting down",
      );
    }
    if (session.lockState === "busy") {
      throw new AgentControlError(
        "session_busy",
        session.lockReason ?? "Session is currently busy in another window",
      );
    }
    if (
      !session.capabilities.queueMessage ||
      !session.capabilities.sendMessage
    ) {
      throw new AgentControlError(
        "unsupported",
        "Message queueing is not available for this session",
      );
    }
    return session;
  }

  /**
   * Shared TOCTOU-safe ownership & persistence helper for all Host queue
   * mutators. Probes ownership outside the file lock, re-verifies inside
   * `store.update` that `entry.owner` did not switch to a different unprobed
   * owner (re-probing up to 2 times before returning `409 session_busy`),
   * applies takeover recovery and pending removals atomically, and flushes
   * `sentPendingRemoval` ONLY after `store.update` commits cleanly.
   */
  private async runOwnedStoreMutation<T>(
    sessionId: string,
    mutate: (ctx: {
      state: PersistedQueueFile;
      entry: PersistedSessionQueue | undefined;
      nowIso: string;
      tookOver: boolean;
    }) => { changed: boolean; result: T },
  ): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt++) {
      let preRead: PersistedQueueFile;
      try {
        preRead = await this.store.readAll();
        this.storeError = undefined;
      } catch (error) {
        if (error instanceof QueueStoreError) {
          this.storeError = error.message;
          throw new AgentControlError(
            "runtime_unavailable",
            `Message queue storage is unavailable: ${error.message}`,
          );
        }
        throw error;
      }

      const preEntry = preRead.sessions[sessionId];
      const ownership = await this.ensureWritableEntryOwner(
        sessionId,
        preEntry,
      );
      if (ownership.readOnlyOwnerPort !== undefined) {
        throw new AgentControlError(
          "session_busy",
          `This session's queue is managed by another running Agent Maestro instance (port ${ownership.readOnlyOwnerPort}).`,
        );
      }

      const nowIso = new Date(this.now()).toISOString();
      let appliedPendingIds: string[] = [];
      let clearedPreSendAbortIds: string[] = [];
      let flushedPendingPauseIntent: PendingPauseIntent | undefined;
      let outcome:
        { status: "ok"; value: T } | { status: "retry"; ownerPort: number };
      try {
        outcome = await this.store.update<
          { status: "ok"; value: T } | { status: "retry"; ownerPort: number }
        >((state) => {
          appliedPendingIds = [];
          clearedPreSendAbortIds = [];
          flushedPendingPauseIntent = undefined;
          const entry = state.sessions[sessionId];
          let tookOver = false;
          if (entry && entry.items.length > 0) {
            if (!entry.owner) {
              // Apply pending removals first so an item we already sent is
              // pruned instead of marked `deliveryUncertain` during takeover.
              appliedPendingIds = this.applyPendingRemovalsToEntry(
                sessionId,
                entry,
              );
              if (entry.items.length > 0) {
                tookOver = this.applyTakeoverRecovery(entry, nowIso);
              }
            } else if (!this.isOwnedByThisInstance(entry.owner)) {
              const currentKey = ownerKey(entry.owner);
              if (
                !ownership.takeOver ||
                currentKey !== ownership.probedDeadOwnerKey
              ) {
                return {
                  changed: false,
                  result: {
                    status: "retry",
                    ownerPort: entry.owner.port,
                  },
                };
              }
              this.applyTakeoverRecovery(entry, nowIso);
              tookOver = true;
              appliedPendingIds = this.applyPendingRemovalsToEntry(
                sessionId,
                entry,
              );
            } else {
              appliedPendingIds = this.applyPendingRemovalsToEntry(
                sessionId,
                entry,
              );
            }
            if (
              entry.items.length > 0 &&
              !this.inFlightDispatches.has(sessionId)
            ) {
              const recovered = this.recoverStaleDispatchingInEntry(
                sessionId,
                entry,
                nowIso,
              );
              if (recovered.changed) {
                tookOver = true;
              }
              clearedPreSendAbortIds = recovered.clearedPreSendAbortIds;
            }
            const pendingPause = this.pendingPauseIntents.get(sessionId);
            if (pendingPause) {
              if (entry.items.length > 0) {
                if (this.applyPendingPauseIntentToEntry(entry, pendingPause)) {
                  tookOver = true;
                }
              }
              flushedPendingPauseIntent = pendingPause;
            }
          } else {
            flushedPendingPauseIntent = this.pendingPauseIntents.get(sessionId);
          }

          const mutated = mutate({ state, entry, nowIso, tookOver });
          return {
            changed:
              mutated.changed || tookOver || appliedPendingIds.length > 0,
            result: { status: "ok", value: mutated.result },
          };
        });
      } catch (error) {
        if (error instanceof QueueStoreError) {
          this.storeError = error.message;
          throw new AgentControlError(
            "runtime_unavailable",
            `Message queue storage is unavailable: ${error.message}`,
          );
        }
        throw error;
      }

      this.storeError = undefined;
      if (outcome.status === "retry") {
        if (attempt === 2) {
          throw new AgentControlError(
            "session_busy",
            `This session's queue is managed by another running Agent Maestro instance (port ${outcome.ownerPort}).`,
          );
        }
        continue;
      }

      if (appliedPendingIds.length > 0) {
        this.clearAppliedPendingRemovals(sessionId, appliedPendingIds);
      }
      if (clearedPreSendAbortIds.length > 0) {
        this.clearProvenPreSendAborts(sessionId, clearedPreSendAbortIds);
      }
      if (
        flushedPendingPauseIntent &&
        this.pendingPauseIntents.get(sessionId) === flushedPendingPauseIntent
      ) {
        this.pendingPauseIntents.delete(sessionId);
      }
      return outcome.value;
    }

    throw new AgentControlError(
      "session_busy",
      "This session's queue ownership changed concurrently; please try again.",
    );
  }

  private pruneRecentRequests(): void {
    const now = this.now();
    for (const [key, value] of this.recentClientRequests) {
      if (value.expiresAt <= now) {
        this.recentClientRequests.delete(key);
      }
    }
    while (this.recentClientRequests.size > MAX_IDEMPOTENCY_ENTRIES) {
      const oldestKey = this.recentClientRequests.keys().next().value;
      if (!oldestKey) {
        break;
      }
      this.recentClientRequests.delete(oldestKey);
    }
  }

  /**
   * Synchronous read of cached queue state for non-blocking SSE replay.
   * Always returns a snapshot for Host-backed sessions (including healthy empty
   * queues) so reconnecting tabs clear stale drained queues deterministically.
   */
  getCachedSnapshot(
    sessionId: string,
    session: UnifiedSession | undefined,
  ): SessionQueueSnapshot {
    const entry = this.sessions.get(sessionId);
    const readOnlyOwnerPort =
      entry?.owner && !this.isOwnedByThisInstance(entry.owner)
        ? entry.owner.port
        : undefined;
    return this.buildSnapshot(sessionId, session, entry, {
      readOnlyOwnerPort,
    });
  }

  async getSessionQueue(sessionId: string): Promise<SessionQueueSnapshot> {
    await this.waitForReady();
    const session = await this.deps.getSession(sessionId);
    if (!session) {
      throw new AgentControlError("session_not_found", "Session not found");
    }

    const prevEligibilityKey = this.lastSessionEligibilityKeys.get(sessionId);
    const eligibilityChanged =
      prevEligibilityKey !== undefined &&
      prevEligibilityKey !== this.sessionEligibilityKey(session);

    for (let attempt = 0; attempt < 2; attempt++) {
      const startRevision = this.revisions.get(sessionId) ?? 0;
      const previousCached = this.sessions.get(sessionId);
      const previousCacheJson = previousCached
        ? JSON.stringify(previousCached)
        : "";
      let diskEntry: PersistedSessionQueue | undefined;
      try {
        const doc = await this.store.readAll();
        diskEntry = doc.sessions[sessionId];
        this.storeError = undefined;
      } catch (error) {
        if (error instanceof QueueStoreError) {
          this.storeError = error.message;
        }
        diskEntry = previousCached;
      }

      // If a concurrent refresh or local mutation already advanced the session
      // revision while we were reading disk, retry once (or return the fresher
      // cache) so a slower read can never overwrite newer state with a higher rev.
      if ((this.revisions.get(sessionId) ?? 0) !== startRevision) {
        if (attempt === 0) {
          continue;
        }
        return this.getCachedSnapshot(sessionId, session);
      }

      const diskChangedVsCache =
        (diskEntry ? JSON.stringify(diskEntry) : "") !== previousCacheJson;
      if (diskEntry) {
        const ownership = await this.ensureWritableEntryOwner(
          sessionId,
          diskEntry,
        );
        if ((this.revisions.get(sessionId) ?? 0) !== startRevision) {
          if (attempt === 0) {
            continue;
          }
          return this.getCachedSnapshot(sessionId, session);
        }
        if (ownership.readOnlyOwnerPort !== undefined) {
          this.sessions.set(sessionId, cloneEntry(diskEntry));
          return this.buildSnapshot(sessionId, session, diskEntry, {
            bumpRevision: diskChangedVsCache || eligibilityChanged,
            readOnlyOwnerPort: ownership.readOnlyOwnerPort,
          });
        }
        if (
          ownership.takeOver ||
          this.pendingPauseIntents.has(sessionId) ||
          (!this.inFlightDispatches.has(sessionId) &&
            diskEntry.items.some((item) => item.status === "dispatching"))
        ) {
          // Previous owner died/released, a failed automatic pause intent needs
          // to be flushed, or a failed failure-write left a stale `dispatching`
          // head -> lazily recover under lock, verifying that ownership did not
          // switch to a live host.
          try {
            const recovered = await this.serializeSessionChain(
              sessionId,
              async () => {
                let appliedPendingIds: string[] = [];
                let clearedPreSendAbortIds: string[] = [];
                let flushedPendingPauseIntent: PendingPauseIntent | undefined;
                const res = await this.store.update<{
                  entry: PersistedSessionQueue | undefined;
                  readOnlyOwnerPort?: number;
                  changed: boolean;
                }>((state) => {
                  appliedPendingIds = [];
                  clearedPreSendAbortIds = [];
                  flushedPendingPauseIntent = undefined;
                  const current = state.sessions[sessionId];
                  if (!current || current.items.length === 0) {
                    this.sessions.delete(sessionId);
                    flushedPendingPauseIntent =
                      this.pendingPauseIntents.get(sessionId);
                    return {
                      changed: false,
                      result: { entry: undefined, changed: false },
                    };
                  }
                  if (
                    current.owner &&
                    !this.isOwnedByThisInstance(current.owner) &&
                    (!ownership.takeOver ||
                      ownerKey(current.owner) !== ownership.probedDeadOwnerKey)
                  ) {
                    const copy = cloneEntry(current);
                    this.sessions.set(sessionId, copy);
                    return {
                      changed: false,
                      result: {
                        entry: copy,
                        readOnlyOwnerPort: current.owner.port,
                        changed: false,
                      },
                    };
                  }
                  const nowIso = new Date(this.now()).toISOString();
                  let changed = false;
                  appliedPendingIds = this.applyPendingRemovalsToEntry(
                    sessionId,
                    current,
                  );
                  if (appliedPendingIds.length > 0) {
                    changed = true;
                  }
                  if (current.items.length === 0) {
                    delete state.sessions[sessionId];
                    this.sessions.delete(sessionId);
                    flushedPendingPauseIntent =
                      this.pendingPauseIntents.get(sessionId);
                    return {
                      changed: true,
                      result: { entry: undefined, changed: true },
                    };
                  }
                  if (
                    !current.owner ||
                    !this.isOwnedByThisInstance(current.owner)
                  ) {
                    changed =
                      this.applyTakeoverRecovery(current, nowIso) || changed;
                  }
                  if (!this.inFlightDispatches.has(sessionId)) {
                    const staleRecovered = this.recoverStaleDispatchingInEntry(
                      sessionId,
                      current,
                      nowIso,
                    );
                    if (staleRecovered.changed) {
                      changed = true;
                    }
                    clearedPreSendAbortIds =
                      staleRecovered.clearedPreSendAbortIds;
                  }
                  const pendingPause = this.pendingPauseIntents.get(sessionId);
                  if (pendingPause) {
                    if (
                      this.applyPendingPauseIntentToEntry(current, pendingPause)
                    ) {
                      changed = true;
                    }
                    flushedPendingPauseIntent = pendingPause;
                  }
                  const copy = cloneEntry(current);
                  this.sessions.set(sessionId, copy);
                  return { changed, result: { entry: copy, changed } };
                });
                if (appliedPendingIds.length > 0) {
                  this.clearAppliedPendingRemovals(
                    sessionId,
                    appliedPendingIds,
                  );
                }
                if (clearedPreSendAbortIds.length > 0) {
                  this.clearProvenPreSendAborts(
                    sessionId,
                    clearedPreSendAbortIds,
                  );
                }
                if (
                  flushedPendingPauseIntent &&
                  this.pendingPauseIntents.get(sessionId) ===
                    flushedPendingPauseIntent
                ) {
                  this.pendingPauseIntents.delete(sessionId);
                }
                return res;
              },
            );
            return this.buildSnapshot(sessionId, session, recovered.entry, {
              bumpRevision:
                recovered.changed || diskChangedVsCache || eligibilityChanged,
              readOnlyOwnerPort: recovered.readOnlyOwnerPort,
            });
          } catch (error) {
            // If lazy recovery/flush fails on a transient store error, keep
            // `pendingPauseIntents` armed and return the fail-closed snapshot
            // instead of failing a read-only GET /queue.
            if (error instanceof QueueStoreError) {
              this.storeError = error.message;
            }
            logger.warn(
              `Lazy recovery/pause flush failed during getSessionQueue for ${sessionId}:`,
              error,
            );
            const fallbackEntry = this.overlayPendingPauseIntent(
              sessionId,
              diskEntry,
            )!;
            this.sessions.set(sessionId, cloneEntry(fallbackEntry));
            return this.buildSnapshot(sessionId, session, fallbackEntry, {
              bumpRevision: diskChangedVsCache || eligibilityChanged,
            });
          }
        }
        const effectiveDiskEntry = this.overlayPendingPauseIntent(
          sessionId,
          diskEntry,
        )!;
        this.sessions.set(sessionId, cloneEntry(effectiveDiskEntry));
      } else {
        this.sessions.delete(sessionId);
        this.pendingPauseIntents.delete(sessionId);
      }

      return this.buildSnapshot(
        sessionId,
        session,
        this.sessions.get(sessionId),
        {
          bumpRevision: diskChangedVsCache || eligibilityChanged,
        },
      );
    }
    return this.getCachedSnapshot(sessionId, session);
  }

  private recordDeferredMutationFinish(
    sessionId: string,
    event: TurnFinishedEvent,
  ): void {
    const existing = this.deferredMutationFinishes.get(sessionId);
    // Never let a `completed` event overwrite a buffered `failed`/`interrupted`
    // pause signal from the same window.
    if (
      existing &&
      existing.outcome !== "completed" &&
      event.outcome === "completed"
    ) {
      return;
    }
    this.deferredMutationFinishes.set(sessionId, event);
  }

  private beginEnqueueOrResume(
    sessionId: string,
  ): () => TurnFinishedEvent | undefined {
    this.inFlightEnqueueOrResume.set(
      sessionId,
      (this.inFlightEnqueueOrResume.get(sessionId) ?? 0) + 1,
    );
    let released = false;
    return () => {
      if (released) {
        return undefined;
      }
      released = true;
      const remaining = (this.inFlightEnqueueOrResume.get(sessionId) ?? 1) - 1;
      if (remaining > 0) {
        this.inFlightEnqueueOrResume.set(sessionId, remaining);
        return undefined;
      }
      this.inFlightEnqueueOrResume.delete(sessionId);
      const deferred = this.deferredMutationFinishes.get(sessionId);
      if (deferred) {
        this.deferredMutationFinishes.delete(sessionId);
      }
      return deferred;
    };
  }

  async enqueueMessage(
    sessionId: string,
    input: EnqueueSessionMessageInput,
  ): Promise<EnqueueSessionMessageResult> {
    await this.waitForReady();
    const finishMutation = this.beginEnqueueOrResume(sessionId);
    let result: EnqueueSessionMessageResult | undefined;
    let shouldDrain = false;
    let deferredFinish: TurnFinishedEvent | undefined;
    try {
      const session = this.assertHostSessionWritable(
        sessionId,
        await this.deps.getSession(sessionId),
        { allowStoreRecovery: true },
      );
      const trimmed = input.text.trim();
      if (!trimmed) {
        throw new AgentControlError(
          "unsupported",
          "Queued message text cannot be empty",
        );
      }
      if (trimmed.length > MAX_MESSAGE_TEXT_LENGTH) {
        throw new AgentControlError(
          "unsupported",
          `Queued message exceeds maximum length of ${MAX_MESSAGE_TEXT_LENGTH} characters`,
        );
      }

      // Prune expired orphans proactively before checking session limit (outside lock).
      await this.pruneExpiredOrphansIfNearCap();

      const outcome = await this.serializeSessionChain(sessionId, async () => {
        this.pruneRecentRequests();
        const clientRequestId = input.clientRequestId?.trim() || undefined;
        const dedupeKey = clientRequestId
          ? `${sessionId}:${clientRequestId}`
          : undefined;
        if (dedupeKey) {
          const cached = this.recentClientRequests.get(dedupeKey);
          if (cached) {
            if (cached.fingerprint !== trimmed) {
              throw new AgentControlError(
                "idempotency_conflict",
                "clientRequestId was already used for a different queued message",
              );
            }
            const freshSession =
              (await this.deps.getSession(sessionId).catch(() => undefined)) ??
              session;
            const queue = await this.getSessionQueueUnlocked(
              sessionId,
              freshSession,
            );
            return {
              result: { item: cached.item, queue, deduplicated: true },
              shouldDrain: false,
            };
          }
        }

        const created = await this.runOwnedStoreMutation<{
          item: QueuedMessageItem;
          entry: PersistedSessionQueue;
          deduplicated: boolean;
          wasEmpty: boolean;
        }>(sessionId, ({ state, entry: initialEntry, nowIso }) => {
          let entry = initialEntry;
          if (clientRequestId && entry) {
            const existing = entry.items.find(
              (i) => i.clientRequestId === clientRequestId,
            );
            if (existing) {
              if (existing.text !== trimmed) {
                throw new AgentControlError(
                  "idempotency_conflict",
                  "clientRequestId was already used for a different queued message",
                );
              }
              return {
                changed: false,
                result: {
                  item: toPublicItem(existing),
                  entry: cloneEntry(entry),
                  deduplicated: true,
                  wasEmpty: false,
                },
              };
            }
          }

          const wasEmpty = !entry || entry.items.length === 0;
          if (entry && entry.items.length >= MAX_HOST_QUEUE_ITEMS_PER_SESSION) {
            throw new AgentControlError(
              "queue_conflict",
              `Queue is full (maximum ${MAX_HOST_QUEUE_ITEMS_PER_SESSION} messages per session).`,
            );
          }

          if (!entry) {
            if (
              Object.keys(state.sessions).length >= MAX_SESSIONS_WITH_QUEUES
            ) {
              throw new AgentControlError(
                "queue_conflict",
                `Queue session limit reached (${MAX_SESSIONS_WITH_QUEUES}). Clear older session queues first.`,
              );
            }
            const startPausedFromError = session.status === "error";
            entry = {
              ...(this.getCurrentOwner()
                ? { owner: this.getCurrentOwner() }
                : {}),
              paused: startPausedFromError,
              ...(startPausedFromError
                ? {
                    pauseReason: "turn_failed" as const,
                    ...(session.lastError
                      ? { lastError: truncateError(session.lastError) }
                      : {}),
                  }
                : {}),
              updatedAt: nowIso,
              items: [],
            };
            state.sessions[sessionId] = entry;
          } else if (this.getCurrentOwner()) {
            entry.owner = this.getCurrentOwner();
          }

          const newItem: PersistedQueueItem = {
            id: `q_${randomUUID()}`,
            text: trimmed,
            status: "queued",
            ...(clientRequestId ? { clientRequestId } : {}),
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          entry.items.push(newItem);
          entry.updatedAt = nowIso;

          try {
            this.assertSnapshotSizeWithinLimit(sessionId, entry);
          } catch (err) {
            entry.items.pop();
            throw err;
          }

          return {
            changed: true,
            result: {
              item: toPublicItem(newItem),
              entry: cloneEntry(entry),
              deduplicated: false,
              wasEmpty,
            },
          };
        });

        this.sessions.set(sessionId, created.entry);

        if (dedupeKey) {
          this.recentClientRequests.set(dedupeKey, {
            fingerprint: trimmed,
            item: created.item,
            expiresAt: this.now() + this.idempotencyTtlMs,
          });
        }

        const freshSession =
          (await this.deps.getSession(sessionId).catch(() => undefined)) ??
          session;
        const snapshot = this.buildSnapshot(
          sessionId,
          freshSession,
          created.entry,
          { bumpRevision: !created.deduplicated },
        );
        if (!created.deduplicated) {
          this.deps.emitQueueState(sessionId, snapshot);
        }

        const hasPending =
          this.deps.getPendingInteractions(sessionId).length > 0 ||
          Boolean(this.deps.hasPendingQuestion?.(sessionId));
        const hasActiveTurn =
          this.deps.hasActiveManagedTurn(sessionId) ||
          freshSession.status === "running" ||
          freshSession.status === "waiting_approval" ||
          freshSession.status === "waiting_question";
        const canDrainNow =
          !created.deduplicated &&
          created.wasEmpty &&
          !created.entry.paused &&
          freshSession.status === "idle" &&
          !hasPending &&
          !hasActiveTurn &&
          this.armed &&
          !this.disarmed;

        return {
          result: {
            item: created.item,
            queue: snapshot,
            deduplicated: created.deduplicated,
          },
          shouldDrain: canDrainNow,
        };
      });

      result = outcome.result;
      shouldDrain = outcome.shouldDrain;
    } finally {
      deferredFinish = finishMutation();
      // If `enqueueMessage` threw after buffering a finish event, still replay
      // it so pre-existing queued items are not left stuck or unpaused.
      if (deferredFinish && !result) {
        this.handleTurnFinished(sessionId, deferredFinish);
        deferredFinish = undefined;
      }
    }

    if (deferredFinish) {
      // Replay through `handleTurnFinished` instead of blindly draining so a
      // failed or interrupted turn that ended mid-enqueue pauses the queue.
      this.handleTurnFinished(sessionId, deferredFinish);
    } else if (shouldDrain && !this.deferredMutationFinishes.has(sessionId)) {
      this.trackBackgroundTask(this.tryDrain(sessionId));
    }

    return result!;
  }

  async updateQueueItem(
    sessionId: string,
    itemId: string,
    text: string,
  ): Promise<UpdateSessionQueueItemResult> {
    await this.waitForReady();
    const session = this.assertHostSessionWritable(
      sessionId,
      await this.deps.getSession(sessionId),
      { allowStoreRecovery: true },
    );
    const trimmed = text.trim();
    if (!trimmed) {
      throw new AgentControlError(
        "unsupported",
        "Queued message text cannot be empty",
      );
    }
    if (trimmed.length > MAX_MESSAGE_TEXT_LENGTH) {
      throw new AgentControlError(
        "unsupported",
        `Queued message exceeds maximum length of ${MAX_MESSAGE_TEXT_LENGTH} characters`,
      );
    }

    return this.serializeSessionChain(sessionId, async () => {
      const updated = await this.runOwnedStoreMutation<{
        item: QueuedMessageItem;
        entry: PersistedSessionQueue;
      }>(sessionId, ({ entry, nowIso }) => {
        if (!entry) {
          throw new AgentControlError(
            "queue_item_not_found",
            "Queued message not found",
          );
        }

        const target = entry.items.find((i) => i.id === itemId);
        if (!target) {
          throw new AgentControlError(
            "queue_item_not_found",
            "Queued message not found",
          );
        }
        if (
          target.status === "dispatching" ||
          this.inFlightDispatches.get(sessionId)?.itemId === itemId
        ) {
          throw new AgentControlError(
            "queue_conflict",
            "Cannot edit a queued message that is currently being sent",
          );
        }
        const prevText = target.text;
        target.text = trimmed;
        target.updatedAt = nowIso;
        entry.updatedAt = nowIso;
        if (this.getCurrentOwner()) {
          entry.owner = this.getCurrentOwner();
        }
        try {
          this.assertSnapshotSizeWithinLimit(sessionId, entry);
        } catch (err) {
          target.text = prevText;
          throw err;
        }
        const copy = cloneEntry(entry);
        this.sessions.set(sessionId, copy);
        return {
          changed: true,
          result: { item: toPublicItem(target), entry: copy },
        };
      });

      const snapshot = this.buildSnapshot(sessionId, session, updated.entry, {
        bumpRevision: true,
      });
      this.deps.emitQueueState(sessionId, snapshot);
      return { item: updated.item, queue: snapshot };
    });
  }

  async deleteQueueItem(
    sessionId: string,
    itemId: string,
  ): Promise<SessionQueueSnapshot> {
    await this.waitForReady();
    const session = this.assertHostSessionWritable(
      sessionId,
      await this.deps.getSession(sessionId),
      { allowStoreRecovery: true },
    );

    return this.serializeSessionChain(sessionId, async () => {
      const nextEntry = await this.runOwnedStoreMutation<
        PersistedSessionQueue | undefined
      >(sessionId, ({ state, entry, nowIso }) => {
        if (!entry) {
          throw new AgentControlError(
            "queue_item_not_found",
            "Queued message not found",
          );
        }

        const idx = entry.items.findIndex((i) => i.id === itemId);
        if (idx === -1) {
          throw new AgentControlError(
            "queue_item_not_found",
            "Queued message not found",
          );
        }
        if (
          entry.items[idx].status === "dispatching" ||
          this.inFlightDispatches.get(sessionId)?.itemId === itemId
        ) {
          throw new AgentControlError(
            "queue_conflict",
            "Cannot remove a queued message that is currently being sent",
          );
        }

        const removed = entry.items.splice(idx, 1)[0];
        entry.updatedAt = nowIso;
        if (entry.items.length === 0) {
          delete state.sessions[sessionId];
          this.sessions.delete(sessionId);
          return { changed: true, result: undefined };
        }

        if (
          removed.deliveryUncertain &&
          entry.pauseReason === "delivery_uncertain" &&
          !entry.items.some((i) => i.deliveryUncertain)
        ) {
          entry.pauseReason = "restarted";
          entry.lastError =
            "Uncertain message dismissed. Click Continue to send remaining messages.";
        }
        if (this.getCurrentOwner()) {
          entry.owner = this.getCurrentOwner();
        }
        const copy = cloneEntry(entry);
        this.sessions.set(sessionId, copy);
        return { changed: true, result: copy };
      });

      const snapshot = this.buildSnapshot(sessionId, session, nextEntry, {
        bumpRevision: true,
      });
      this.deps.emitQueueState(sessionId, snapshot);
      return snapshot;
    });
  }

  async reorderQueue(
    sessionId: string,
    itemIds: string[],
  ): Promise<SessionQueueSnapshot> {
    await this.waitForReady();
    const session = this.assertHostSessionWritable(
      sessionId,
      await this.deps.getSession(sessionId),
      { allowStoreRecovery: true },
    );

    return this.serializeSessionChain(sessionId, async () => {
      if (this.inFlightDispatches.has(sessionId)) {
        throw new AgentControlError(
          "queue_conflict",
          "Cannot reorder the queue while a message is being sent",
        );
      }

      const nextEntry = await this.runOwnedStoreMutation<PersistedSessionQueue>(
        sessionId,
        ({ entry, nowIso }) => {
          if (!entry || entry.items.length === 0) {
            throw new AgentControlError(
              "queue_conflict",
              "Queue is empty; refresh before reordering",
            );
          }

          if (entry.items.some((item) => item.status === "dispatching")) {
            throw new AgentControlError(
              "queue_conflict",
              "Cannot reorder the queue while a message is being sent",
            );
          }

          if (itemIds.length !== entry.items.length) {
            throw new AgentControlError(
              "queue_conflict",
              "Queue changed while reordering; refresh and try again",
            );
          }
          const byId = new Map(entry.items.map((item) => [item.id, item]));
          const reordered: PersistedQueueItem[] = [];
          const seen = new Set<string>();
          for (const id of itemIds) {
            if (seen.has(id)) {
              throw new AgentControlError(
                "queue_conflict",
                "Duplicate item ID in reorder request",
              );
            }
            const found = byId.get(id);
            if (!found) {
              throw new AgentControlError(
                "queue_conflict",
                "Queue changed while reordering; refresh and try again",
              );
            }
            seen.add(id);
            reordered.push(found);
          }

          entry.items = reordered;
          entry.updatedAt = nowIso;
          if (this.getCurrentOwner()) {
            entry.owner = this.getCurrentOwner();
          }
          const copy = cloneEntry(entry);
          this.sessions.set(sessionId, copy);
          return { changed: true, result: copy };
        },
      );

      const snapshot = this.buildSnapshot(sessionId, session, nextEntry, {
        bumpRevision: true,
      });
      this.deps.emitQueueState(sessionId, snapshot);
      return snapshot;
    });
  }

  async resumeQueue(
    sessionId: string,
    input?: ResumeSessionQueueInput,
  ): Promise<SessionQueueSnapshot> {
    await this.waitForReady();
    const finishMutation = this.beginEnqueueOrResume(sessionId);
    let snapshot: SessionQueueSnapshot | undefined;
    let shouldDrain = false;
    let deferredFinish: TurnFinishedEvent | undefined;
    try {
      const session = this.assertHostSessionWritable(
        sessionId,
        await this.deps.getSession(sessionId),
        { allowStoreRecovery: true },
      );

      const hasUncertainConfirmation =
        input?.confirmUncertainHead !== undefined ||
        input?.expectedUncertainItemId !== undefined;

      const resumed = await this.serializeSessionChain(sessionId, async () => {
        if (this.inFlightDispatches.has(sessionId)) {
          throw new AgentControlError(
            "queue_conflict",
            "A queued message is already being sent",
          );
        }

        let rejectedUncertain:
          | { entry: PersistedSessionQueue; error: AgentControlError }
          | undefined;
        const nextEntry = await this.runOwnedStoreMutation<
          PersistedSessionQueue | undefined
        >(sessionId, ({ state, entry, nowIso, tookOver }) => {
          rejectedUncertain = undefined;
          if (!entry || entry.items.length === 0) {
            if (hasUncertainConfirmation) {
              throw new AgentControlError(
                "queue_conflict",
                "The uncertain queued message is no longer at the head of the queue; refresh and try again.",
              );
            }
            const hadEmptyEntry = Boolean(entry);
            if (hadEmptyEntry) {
              delete state.sessions[sessionId];
            }
            return { changed: hadEmptyEntry, result: undefined };
          }

          const head = entry.items[0];
          if (head.deliveryUncertain) {
            if (
              input?.confirmUncertainHead !== true ||
              input.expectedUncertainItemId !== head.id
            ) {
              const conflictErr = new AgentControlError(
                "queue_conflict",
                "Resolve the uncertain head message first: dismiss it or explicitly confirm sending it again.",
              );
              if (tookOver) {
                // Persist the newly recovered uncertain state so disk & SSE
                // reflect `deliveryUncertain: true` before rejecting with 409.
                rejectedUncertain = {
                  entry: cloneEntry(entry),
                  error: conflictErr,
                };
                return { changed: true, result: cloneEntry(entry) };
              }
              throw conflictErr;
            }
            head.deliveryUncertain = undefined;
            head.updatedAt = nowIso;
          } else if (hasUncertainConfirmation) {
            // Reject stale "Send again" clicks when another tab already
            // dismissed/replaced the uncertain head with an ordinary item.
            throw new AgentControlError(
              "queue_conflict",
              "The uncertain queued message was already resolved or replaced; refresh before resuming.",
            );
          }

          entry.paused = false;
          delete entry.pauseReason;
          delete entry.lastError;
          entry.updatedAt = nowIso;
          if (this.getCurrentOwner()) {
            entry.owner = this.getCurrentOwner();
          }
          return { changed: true, result: cloneEntry(entry) };
        });

        if (rejectedUncertain) {
          this.sessions.set(sessionId, rejectedUncertain.entry);
          const freshSession =
            (await this.deps.getSession(sessionId).catch(() => undefined)) ??
            session;
          const snap = this.buildSnapshot(
            sessionId,
            freshSession,
            rejectedUncertain.entry,
            { bumpRevision: true },
          );
          this.deps.emitQueueState(sessionId, snap);
          throw rejectedUncertain.error;
        }

        if (nextEntry) {
          this.sessions.set(sessionId, nextEntry);
        } else {
          this.sessions.delete(sessionId);
        }

        const freshSession =
          (await this.deps.getSession(sessionId).catch(() => undefined)) ??
          session;
        const snap = this.buildSnapshot(sessionId, freshSession, nextEntry, {
          bumpRevision: true,
        });
        this.deps.emitQueueState(sessionId, snap);

        const hasPending =
          this.deps.getPendingInteractions(sessionId).length > 0 ||
          Boolean(this.deps.hasPendingQuestion?.(sessionId));
        const hasActiveTurn =
          this.deps.hasActiveManagedTurn(sessionId) ||
          freshSession.status === "running" ||
          freshSession.status === "waiting_approval" ||
          freshSession.status === "waiting_question";
        const canDrainNow =
          Boolean(nextEntry && nextEntry.items.length > 0) &&
          !hasPending &&
          !hasActiveTurn &&
          this.armed &&
          !this.disarmed;
        return { snapshot: snap, shouldDrain: canDrainNow };
      });
      snapshot = resumed.snapshot;
      shouldDrain = resumed.shouldDrain;
    } finally {
      deferredFinish = finishMutation();
      if (deferredFinish && !snapshot) {
        this.handleTurnFinished(sessionId, deferredFinish);
        deferredFinish = undefined;
      }
    }

    if (deferredFinish) {
      if (deferredFinish.outcome === "completed") {
        // Mirror `handleTurnFinished` while awaiting `tryDrain` inline so
        // `resumeQueue` returns the post-drain snapshot consistently.
        if (
          this.armed &&
          !this.disarmed &&
          !this.sessions.get(sessionId)?.paused
        ) {
          if (this.deps.getPendingInteractions(sessionId).length > 0) {
            this.pendingDrainAfterInteraction.add(sessionId);
          } else if (
            !this.deps.hasPendingQuestion?.(sessionId) &&
            this.hasQueuedItems(sessionId)
          ) {
            await this.tryDrain(sessionId);
          }
        }
      } else {
        this.handleTurnFinished(sessionId, deferredFinish);
      }
      const refreshedSession = await this.deps
        .getSession(sessionId)
        .catch(() => undefined);
      return this.buildSnapshot(
        sessionId,
        refreshedSession,
        this.sessions.get(sessionId),
      );
    }

    if (shouldDrain && !this.deferredMutationFinishes.has(sessionId)) {
      await this.tryDrain(sessionId);
      const refreshedSession = await this.deps.getSession(sessionId);
      return this.buildSnapshot(
        sessionId,
        refreshedSession,
        this.sessions.get(sessionId),
      );
    }

    return snapshot!;
  }

  async clearQueue(sessionId: string): Promise<SessionQueueSnapshot> {
    await this.waitForReady();
    const session = this.assertHostSessionWritable(
      sessionId,
      await this.deps.getSession(sessionId),
      { allowStoreRecovery: true },
    );

    return this.serializeSessionChain(sessionId, async () => {
      if (this.inFlightDispatches.has(sessionId)) {
        throw new AgentControlError(
          "queue_conflict",
          "Cannot clear the queue while a message is being sent",
        );
      }

      await this.runOwnedStoreMutation<void>(sessionId, ({ state, entry }) => {
        if (!entry) {
          this.sessions.delete(sessionId);
          return { changed: false, result: undefined };
        }
        if (entry.items.some((item) => item.status === "dispatching")) {
          throw new AgentControlError(
            "queue_conflict",
            "Cannot clear the queue while a message is being sent",
          );
        }
        delete state.sessions[sessionId];
        this.sessions.delete(sessionId);
        return { changed: true, result: undefined };
      });
      this.sentPendingRemoval.delete(sessionId);
      this.provenPreSendAborts.delete(sessionId);
      this.pendingPauseIntents.delete(sessionId);
      this.pendingDrainAfterInteraction.delete(sessionId);

      const snapshot = this.buildSnapshot(sessionId, session, undefined, {
        bumpRevision: true,
      });
      this.deps.emitQueueState(sessionId, snapshot);
      return snapshot;
    });
  }

  /**
   * Synchronously records a user Stop request before any driver or disk await.
   * Returns `true` when an in-flight queue dispatch exists so SessionHub can
   * absorb a racing `turn_not_running` error from the driver.
   *
   * Never saves a pause when the queue is empty (otherwise the next message
   * queued later would start out paused).
   */
  requestInterrupt(sessionId: string): boolean {
    const dispatch = this.inFlightDispatches.get(sessionId);
    if (dispatch) {
      dispatch.cancelRequested = true;
    }

    // Record a buffered interrupted finish when Stop arrives while an
    // enqueueMessage / resumeQueue is awaiting disk/lock so the newly
    // committed/resumed queue still pauses even if the driver does not emit a
    // subsequent interrupted turn-finished callback.
    if ((this.inFlightEnqueueOrResume.get(sessionId) ?? 0) > 0) {
      const sep = sessionId.indexOf(":");
      const nativeId = sep >= 0 ? sessionId.slice(sep + 1) : sessionId;
      this.recordDeferredMutationFinish(sessionId, {
        nativeId,
        outcome: "interrupted",
        reason: "Paused because the turn was stopped.",
      });
    }

    const cached = this.sessions.get(sessionId);
    const hasItems = Boolean(
      cached &&
      this.filterSentPendingRemoval(sessionId, cached.items).length > 0,
    );
    if (!hasItems && !dispatch) {
      return false;
    }

    this.pendingDrainAfterInteraction.delete(sessionId);

    if (cached && hasItems) {
      cached.paused = true;
      cached.pauseReason = "interrupted";
      cached.lastError = "Paused because the turn was stopped.";
      cached.updatedAt = new Date(this.now()).toISOString();
      // Persist pause asynchronously (skipping if the queue became empty).
      this.trackBackgroundTask(
        this.persistPauseIfNonEmpty(
          sessionId,
          "interrupted",
          "Paused because the turn was stopped.",
        ),
      );
    }

    return Boolean(dispatch);
  }

  /**
   * Handles explicit `onTurnFinished` callbacks from `ClaudeDriver` /
   * `AcpManagedSessionController`.
   */
  handleTurnFinished(sessionId: string, event: TurnFinishedEvent): void {
    if (!this.armed || this.disarmed || !isHostQueueSessionId(sessionId)) {
      return;
    }
    // If an ultra-short turn finished before Step C removed the sent item from
    // disk, defer processing until Step C completes so the next item isn't stuck.
    const activeDispatch = this.inFlightDispatches.get(sessionId);
    if (activeDispatch) {
      activeDispatch.deferredFinish = event;
      return;
    }
    // If an enqueue or resume is mid-await on disk/lock, buffer the finish
    // event so it replays after the commit instead of seeing an empty or
    // still-paused cache.
    if ((this.inFlightEnqueueOrResume.get(sessionId) ?? 0) > 0) {
      this.recordDeferredMutationFinish(sessionId, event);
      return;
    }

    if (event.outcome === "completed") {
      if (!this.hasQueuedItems(sessionId)) {
        return;
      }
      const cached = this.sessions.get(sessionId);
      if (cached?.paused || this.pendingPauseIntents.has(sessionId)) {
        // Recovery message completed while paused (including an unpersisted
        // fail-closed pause intent) -> stay paused until user clicks Continue.
        return;
      }
      if (this.deps.getPendingInteractions(sessionId).length > 0) {
        this.pendingDrainAfterInteraction.add(sessionId);
        return;
      }
      if (this.deps.hasPendingQuestion?.(sessionId)) {
        return;
      }
      this.trackBackgroundTask(this.tryDrain(sessionId));
      return;
    }

    // Turn failed or was interrupted -> pause queue only if non-empty!
    if (!this.hasQueuedItems(sessionId)) {
      return;
    }
    const pauseReason: QueuePauseReason =
      event.outcome === "interrupted" ? "interrupted" : "turn_failed";
    const lastError =
      event.outcome === "interrupted"
        ? "Paused because the turn was stopped."
        : (truncateError(event.reason) ??
          "Paused because the previous turn failed.");
    this.trackBackgroundTask(
      this.persistPauseIfNonEmpty(sessionId, pauseReason, lastError),
    );
  }

  /**
   * Called by SessionHub when pending interactions settle so a queue whose turn
   * finished while an approval/question was still open drains automatically.
   */
  onPendingInteractionsSettled(): void {
    if (
      !this.armed ||
      this.disarmed ||
      this.pendingDrainAfterInteraction.size === 0
    ) {
      return;
    }
    for (const sessionId of Array.from(this.pendingDrainAfterInteraction)) {
      if (this.deps.getPendingInteractions(sessionId).length === 0) {
        this.pendingDrainAfterInteraction.delete(sessionId);
        const cached = this.sessions.get(sessionId);
        if (
          cached &&
          !cached.paused &&
          !this.pendingPauseIntents.has(sessionId) &&
          this.hasQueuedItems(sessionId)
        ) {
          this.trackBackgroundTask(this.tryDrain(sessionId));
        }
      }
    }
  }

  /**
   * Clears persisted Host queue state strictly after `driver.deleteSession`
   * succeeds.
   */
  async clearSessionOnDelete(sessionId: string): Promise<void> {
    this.pendingDrainAfterInteraction.delete(sessionId);
    this.sentPendingRemoval.delete(sessionId);
    this.provenPreSendAborts.delete(sessionId);
    this.pendingPauseIntents.delete(sessionId);
    this.deferredMutationFinishes.delete(sessionId);
    this.lastSessionEligibilityKeys.delete(sessionId);
    if (!isHostQueueSessionId(sessionId)) {
      return;
    }
    this.sessions.delete(sessionId);
    try {
      await this.store.update((state) => {
        if (!state.sessions[sessionId]) {
          return { changed: false, result: undefined };
        }
        delete state.sessions[sessionId];
        return { changed: true, result: undefined };
      });
    } catch (error) {
      logger.debug(
        `Failed to remove deleted session ${sessionId} from podium-queues.json:`,
        error,
      );
    }
  }

  private async persistPauseIfNonEmpty(
    sessionId: string,
    pauseReason: QueuePauseReason,
    lastError: string,
  ): Promise<void> {
    const truncatedError = truncateError(lastError) ?? lastError;
    const intentNowIso = new Date(this.now()).toISOString();
    // Record the fail-closed pause intent immediately (before any async store
    // lock/read/write) so concurrent refreshes or recovery turns cannot observe
    // an unpaused queue if persistence is delayed or fails.
    const intent = this.recordPendingPauseIntent(
      sessionId,
      pauseReason,
      truncatedError,
      intentNowIso,
    );
    const cachedBefore = this.sessions.get(sessionId);
    if (
      cachedBefore &&
      this.filterSentPendingRemoval(sessionId, cachedBefore.items).length > 0
    ) {
      this.applyPendingPauseIntentToEntry(cachedBefore, intent);
    }

    try {
      await this.serializeSessionChain(sessionId, async () => {
        const nowIso = new Date(this.now()).toISOString();
        const updated = await this.store.update<
          PersistedSessionQueue | undefined
        >((state) => {
          const entry = state.sessions[sessionId];
          if (!entry || entry.items.length === 0) {
            this.sessions.delete(sessionId);
            return { changed: false, result: undefined };
          }
          if (entry.owner && !this.isOwnedByThisInstance(entry.owner)) {
            return { changed: false, result: undefined };
          }
          entry.paused = true;
          entry.pauseReason = pauseReason;
          entry.lastError = truncatedError;
          entry.updatedAt = nowIso;
          const copy = cloneEntry(entry);
          this.sessions.set(sessionId, copy);
          return { changed: true, result: copy };
        });

        this.storeError = undefined;
        // Only clear the intent if no newer pause intent superseded it while
        // `store.update` was running.
        if (this.pendingPauseIntents.get(sessionId) === intent) {
          this.pendingPauseIntents.delete(sessionId);
        }

        if (updated) {
          const session = await this.deps.getSession(sessionId);
          const snapshot = this.buildSnapshot(sessionId, session, updated, {
            bumpRevision: true,
          });
          this.deps.emitQueueState(sessionId, snapshot);
        }
      });
    } catch (error) {
      logger.warn(
        `Failed to persist pause state for session queue ${sessionId}:`,
        error,
      );
      // Keep `pendingPauseIntents` armed so subsequent refreshes and drains
      // stay fail-closed until the pause is persisted or explicitly resumed.
      const cached = this.sessions.get(sessionId);
      if (
        cached &&
        this.filterSentPendingRemoval(sessionId, cached.items).length > 0
      ) {
        this.applyPendingPauseIntentToEntry(cached, intent);
        const session = await this.deps
          .getSession(sessionId)
          .catch(() => undefined);
        const snapshot = this.buildSnapshot(sessionId, session, cached, {
          bumpRevision: true,
        });
        this.deps.emitQueueState(sessionId, snapshot);
      }
    }
  }

  /**
   * Three-step write-ahead FIFO drain (never holds the file lock across `sendMessage`).
   */
  async tryDrain(sessionId: string): Promise<void> {
    // Reserve the per-session in-flight slot synchronously BEFORE any await so
    // concurrent drains never overwrite each other and `requestInterrupt` /
    // `deleteSession` always observe an active drain immediately.
    if (this.inFlightDispatches.has(sessionId)) {
      return;
    }
    if (this.disarmed) {
      return;
    }

    let resolveDispatch!: () => void;
    const dispatchPromise = new Promise<void>((resolve) => {
      resolveDispatch = resolve;
    });
    const dispatch: InFlightDispatch = {
      itemId: "",
      cancelRequested: false,
      promise: dispatchPromise,
    };
    this.inFlightDispatches.set(sessionId, dispatch);

    const releaseDispatchSlot = () => {
      if (this.inFlightDispatches.get(sessionId) === dispatch) {
        this.inFlightDispatches.delete(sessionId);
        resolveDispatch();
      }
    };

    let deferredFinish: TurnFinishedEvent | undefined;
    let shouldEmitSettled = false;

    try {
      drainAttempt: {
        await this.waitForReady();
        if (!this.armed || this.disarmed || dispatch.cancelRequested) {
          break drainAttempt;
        }

        const session = await this.deps.getSession(sessionId);
        if (
          !this.armed ||
          this.disarmed ||
          dispatch.cancelRequested ||
          !session
        ) {
          break drainAttempt;
        }
        // Check external busy lock BEFORE capability flags: Host drivers
        // (Claude, Copilot, Agy) advertise read-only capabilities
        // (`queueMessage: false, sendMessage: false`) while locked, so checking
        // capabilities first would skip persisting the `session_busy` pause.
        if (session.lockState === "busy") {
          // Persist and publish a `session_busy` pause when the session becomes
          // externally locked before Step A so the UI surfaces Continue and a
          // subsequent manual turn cannot silently auto-drain without confirmation.
          const busyMessage =
            session.lockReason ?? "Session is currently busy in another window";
          try {
            const pausedEntry = await this.store.update<
              PersistedSessionQueue | undefined
            >((state) => {
              const entry = state.sessions[sessionId];
              if (!entry || entry.items.length === 0) {
                this.sessions.delete(sessionId);
                return { changed: false, result: undefined };
              }
              if (entry.owner && !this.isOwnedByThisInstance(entry.owner)) {
                return { changed: false, result: undefined };
              }
              const nextError = truncateError(busyMessage);
              if (
                entry.paused &&
                entry.pauseReason === "session_busy" &&
                entry.lastError === nextError
              ) {
                const copy = cloneEntry(entry);
                this.sessions.set(sessionId, copy);
                return { changed: false, result: undefined };
              }
              const nowIso = new Date(this.now()).toISOString();
              entry.paused = true;
              entry.pauseReason = "session_busy";
              entry.lastError = nextError;
              entry.updatedAt = nowIso;
              const copy = cloneEntry(entry);
              this.sessions.set(sessionId, copy);
              return { changed: true, result: copy };
            });
            if (pausedEntry) {
              shouldEmitSettled = true;
            }
          } catch (error) {
            logger.warn(
              `Failed to persist session_busy pause for ${sessionId}:`,
              error,
            );
            if (error instanceof QueueStoreError) {
              this.storeError = error.message;
            }
            const nowIso = new Date(this.now()).toISOString();
            const intent = this.recordPendingPauseIntent(
              sessionId,
              "session_busy",
              busyMessage,
              nowIso,
            );
            const cached = this.sessions.get(sessionId);
            if (cached && cached.items.length > 0) {
              this.applyPendingPauseIntentToEntry(cached, intent);
              shouldEmitSettled = true;
            }
          }
          break drainAttempt;
        }
        if (
          !session.capabilities.queueMessage ||
          !session.capabilities.sendMessage
        ) {
          break drainAttempt;
        }
        if (
          this.deps.getPendingInteractions(sessionId).length > 0 ||
          session.status === "waiting_approval" ||
          session.status === "waiting_question"
        ) {
          this.pendingDrainAfterInteraction.add(sessionId);
          break drainAttempt;
        }
        if (this.deps.hasPendingQuestion?.(sessionId)) {
          break drainAttempt;
        }
        if (
          this.deps.hasActiveManagedTurn(sessionId) ||
          session.status === "running"
        ) {
          break drainAttempt;
        }

        // Step A (under store lock): mark head item `dispatching` before calling sendMessage.
        let headToSend: PersistedQueueItem | undefined;
        try {
          let stepAAppliedPendingIds: string[] = [];
          let stepAFlushedPendingPauseIntent: PendingPauseIntent | undefined;
          const stepA = await this.store.update<{
            head?: PersistedQueueItem;
            entry?: PersistedSessionQueue;
            pausedByPendingIntent?: boolean;
          }>((state) => {
            stepAAppliedPendingIds = [];
            stepAFlushedPendingPauseIntent = undefined;
            const entry = state.sessions[sessionId];
            if (!entry || entry.items.length === 0) {
              this.sessions.delete(sessionId);
              stepAFlushedPendingPauseIntent =
                this.pendingPauseIntents.get(sessionId);
              return { changed: false, result: {} };
            }
            if (entry.owner && !this.isOwnedByThisInstance(entry.owner)) {
              return { changed: false, result: {} };
            }
            stepAAppliedPendingIds = this.applyPendingRemovalsToEntry(
              sessionId,
              entry,
            );
            if (entry.items.length === 0) {
              delete state.sessions[sessionId];
              this.sessions.delete(sessionId);
              stepAFlushedPendingPauseIntent =
                this.pendingPauseIntents.get(sessionId);
              return { changed: true, result: {} };
            }
            const pendingPause = this.pendingPauseIntents.get(sessionId);
            if (pendingPause) {
              const pauseApplied = this.applyPendingPauseIntentToEntry(
                entry,
                pendingPause,
              );
              stepAFlushedPendingPauseIntent = pendingPause;
              const copy = cloneEntry(entry);
              this.sessions.set(sessionId, copy);
              return {
                changed: pauseApplied || stepAAppliedPendingIds.length > 0,
                result: { entry: copy, pausedByPendingIntent: true },
              };
            }
            if (entry.paused) {
              this.sessions.set(sessionId, cloneEntry(entry));
              return {
                changed: stepAAppliedPendingIds.length > 0,
                result: {},
              };
            }
            const head = entry.items[0];
            if (head.deliveryUncertain || head.status === "dispatching") {
              this.sessions.set(sessionId, cloneEntry(entry));
              return {
                changed: stepAAppliedPendingIds.length > 0,
                result: {},
              };
            }

            const nowIso = new Date(this.now()).toISOString();
            head.status = "dispatching";
            head.updatedAt = nowIso;
            entry.updatedAt = nowIso;
            if (this.getCurrentOwner()) {
              entry.owner = this.getCurrentOwner();
            }
            const copy = cloneEntry(entry);
            this.sessions.set(sessionId, copy);
            return {
              changed: true,
              result: { head: { ...head }, entry: copy },
            };
          });
          this.storeError = undefined;
          if (stepAAppliedPendingIds.length > 0) {
            this.clearAppliedPendingRemovals(sessionId, stepAAppliedPendingIds);
          }
          if (
            stepAFlushedPendingPauseIntent &&
            this.pendingPauseIntents.get(sessionId) ===
              stepAFlushedPendingPauseIntent
          ) {
            this.pendingPauseIntents.delete(sessionId);
          }
          if (stepA.pausedByPendingIntent) {
            shouldEmitSettled = true;
          }
          headToSend = stepA.head;
          if (headToSend && stepA.entry) {
            dispatch.itemId = headToSend.id;
            const snap = this.buildSnapshot(sessionId, session, stepA.entry, {
              bumpRevision: true,
            });
            this.deps.emitQueueState(sessionId, snap);
          }
        } catch (error) {
          // Storage write failed in Step A -> NEVER call sendMessage!
          const msg =
            error instanceof Error
              ? error.message
              : "Failed to persist dispatching state";
          if (error instanceof QueueStoreError) {
            this.storeError = msg;
          }
          logger.warn(
            `Aborting queued dispatch for ${sessionId} because dispatching write failed:`,
            error,
          );
          const intent = this.recordPendingPauseIntent(
            sessionId,
            "dispatch_failed",
            msg,
          );
          const cached = this.sessions.get(sessionId);
          if (cached) {
            this.applyPendingPauseIntentToEntry(cached, intent);
            shouldEmitSettled = true;
          }
          headToSend = undefined;
        }

        if (headToSend) {
          // If Stop arrived while Step A was persisting, abort BEFORE calling sendMessage!
          if (dispatch.cancelRequested || this.disarmed) {
            const pauseReason: QueuePauseReason = dispatch.cancelRequested
              ? "interrupted"
              : "restarted";
            const pauseMessage = dispatch.cancelRequested
              ? "Paused because the turn was stopped."
              : "Queue paused after Agent Maestro stopped.";
            const revertOutcome = await this.revertHeadAfterPreSendAbort(
              sessionId,
              headToSend.id,
              pauseReason,
              pauseMessage,
            );
            if (revertOutcome.status === "ok") {
              shouldEmitSettled = true;
            } else if (revertOutcome.status === "store_error") {
              // Record in memory that this item was proven aborted BEFORE calling
              // `sendMessage` so a later recovery once storage is healthy does
              // not falsely escalate it to `deliveryUncertain`, and retain the
              // pause intent so disk refreshes cannot clear it.
              this.recordProvenPreSendAbort(sessionId, headToSend.id);
              const nowIso = new Date(this.now()).toISOString();
              const intent = this.recordPendingPauseIntent(
                sessionId,
                pauseReason,
                pauseMessage,
                nowIso,
              );
              // Surface the storage error and reflect the paused queued state in
              // the emitted snapshot rather than leaving subscribers stuck on a
              // misleading `dispatching` banner.
              this.storeError = revertOutcome.message;
              const cached = this.sessions.get(sessionId);
              if (cached) {
                const target = cached.items.find((i) => i.id === headToSend.id);
                if (target && target.status === "dispatching") {
                  target.status = "queued";
                  target.updatedAt = nowIso;
                }
                this.applyPendingPauseIntentToEntry(cached, intent);
                shouldEmitSettled = true;
              }
            }
            // When `status === "ownership_lost"` or `"missing"`, skip emitting
            // stale local cache (matching Step C's ownership-loss handling).
          } else {
            // Step B (outside store lock): dispatch via SessionHub.sendMessage.
            let sendError: unknown;
            let sendSucceeded = false;
            try {
              await this.deps.sendMessage(sessionId, {
                text: headToSend.text,
                mode: "start",
              });
              sendSucceeded = true;
            } catch (error) {
              sendError = error;
            }

            // Step C (under store lock): re-verify ownership before updating disk!
            if (sendSucceeded) {
              let ownershipLost = false;
              try {
                let stepCAppliedPendingIds: string[] = [];
                const result = await this.store.update<{
                  entry?: PersistedSessionQueue;
                  ownershipLost: boolean;
                }>((state) => {
                  stepCAppliedPendingIds = [];
                  const entry = state.sessions[sessionId];
                  if (!entry) {
                    this.sessions.delete(sessionId);
                    return {
                      changed: false,
                      result: { ownershipLost: false },
                    };
                  }
                  // Recheck ownership before writing post-send update.
                  if (entry.owner && !this.isOwnedByThisInstance(entry.owner)) {
                    return { changed: false, result: { ownershipLost: true } };
                  }
                  const nowIso = new Date(this.now()).toISOString();
                  entry.items = entry.items.filter(
                    (i) => i.id !== headToSend.id,
                  );
                  stepCAppliedPendingIds = this.applyPendingRemovalsToEntry(
                    sessionId,
                    entry,
                  );
                  entry.updatedAt = nowIso;

                  if (entry.items.length === 0) {
                    delete state.sessions[sessionId];
                    this.sessions.delete(sessionId);
                    return { changed: true, result: { ownershipLost: false } };
                  }
                  if (dispatch.cancelRequested) {
                    entry.paused = true;
                    entry.pauseReason = "interrupted";
                    entry.lastError = "Paused because the turn was stopped.";
                  } else {
                    delete entry.pauseReason;
                    delete entry.lastError;
                  }
                  const copy = cloneEntry(entry);
                  this.sessions.set(sessionId, copy);
                  return {
                    changed: true,
                    result: { entry: copy, ownershipLost: false },
                  };
                });
                if (stepCAppliedPendingIds.length > 0) {
                  this.clearAppliedPendingRemovals(
                    sessionId,
                    stepCAppliedPendingIds,
                  );
                }
                ownershipLost = result.ownershipLost;
              } catch (storeErr) {
                // Post-send removal write failed -> record in memory so we NEVER resend!
                let set = this.sentPendingRemoval.get(sessionId);
                if (!set) {
                  set = new Set();
                  this.sentPendingRemoval.set(sessionId, set);
                }
                set.add(headToSend.id);
                if (dispatch.cancelRequested) {
                  const intent = this.recordPendingPauseIntent(
                    sessionId,
                    "interrupted",
                    "Paused because the turn was stopped.",
                  );
                  const cached = this.sessions.get(sessionId);
                  if (cached) {
                    this.applyPendingPauseIntentToEntry(cached, intent);
                  }
                }
                const msg =
                  storeErr instanceof Error
                    ? storeErr.message
                    : "Failed to remove dispatched item from disk";
                this.storeError = msg;
                logger.warn(
                  `Queued message ${headToSend.id} was sent for ${sessionId}, but disk removal failed:`,
                  storeErr,
                );
              }

              if (dispatch.cancelRequested) {
                // Stop raced mid-dispatch -> immediately interrupt the newly started turn!
                await this.deps.interruptTurnDriver(sessionId).catch((err) => {
                  if (
                    !(err instanceof AgentControlError) ||
                    err.code !== "turn_not_running"
                  ) {
                    logger.debug(
                      `Post-dispatch interrupt failed for ${sessionId}:`,
                      err,
                    );
                  }
                });
              }

              if (!ownershipLost) {
                shouldEmitSettled = true;
              }
            } else {
              const failedEntry = await this.handleStepBFailure(
                sessionId,
                headToSend.id,
                sendError,
                dispatch.cancelRequested,
              );
              if (failedEntry) {
                shouldEmitSettled = true;
              }
            }
          }
        }
      }
    } finally {
      // Capture any finish event deferred during Step A/B/C OR early exit
      // before releasing the in-flight slot so it is never silently dropped.
      deferredFinish = dispatch.cancelRequested
        ? undefined
        : dispatch.deferredFinish;
      // Release the in-flight slot BEFORE emitting the settled snapshot so
      // `buildSnapshot` computes `isDispatching: false` and `canResume: true`
      // on paused/failed queues (restoring the Continue button immediately).
      releaseDispatchSlot();
    }

    if (shouldEmitSettled) {
      // Serialize settled snapshot publication on `sessionChains` and read the
      // latest cached entry so a concurrent enqueue/edit/delete that ran right
      // after `releaseDispatchSlot()` is never overwritten by an older Step C
      // capture with a higher revision.
      await this.serializeSessionChain(sessionId, async () => {
        const freshSession = await this.deps
          .getSession(sessionId)
          .catch(() => undefined);
        const latestEntry = this.sessions.get(sessionId);
        const readOnlyOwnerPort =
          latestEntry?.owner && !this.isOwnedByThisInstance(latestEntry.owner)
            ? latestEntry.owner.port
            : undefined;
        const snap = this.buildSnapshot(sessionId, freshSession, latestEntry, {
          bumpRevision: true,
          readOnlyOwnerPort,
        });
        this.deps.emitQueueState(sessionId, snap);
      });
    }

    if (deferredFinish) {
      this.handleTurnFinished(sessionId, deferredFinish);
    }
  }

  private async revertHeadAfterPreSendAbort(
    sessionId: string,
    itemId: string,
    pauseReason: QueuePauseReason,
    lastError: string,
  ): Promise<
    | { status: "ok"; entry: PersistedSessionQueue }
    | { status: "ownership_lost" }
    | { status: "missing" }
    | { status: "store_error"; message: string }
  > {
    try {
      return await this.store.update<
        | { status: "ok"; entry: PersistedSessionQueue }
        | { status: "ownership_lost" }
        | { status: "missing" }
      >((state) => {
        const entry = state.sessions[sessionId];
        if (!entry) {
          this.sessions.delete(sessionId);
          return { changed: false, result: { status: "missing" } };
        }
        if (entry.owner && !this.isOwnedByThisInstance(entry.owner)) {
          return { changed: false, result: { status: "ownership_lost" } };
        }
        const nowIso = new Date(this.now()).toISOString();
        const item = entry.items.find((i) => i.id === itemId);
        if (item && item.status === "dispatching") {
          item.status = "queued";
          item.updatedAt = nowIso;
        }
        entry.paused = true;
        entry.pauseReason = pauseReason;
        entry.lastError = truncateError(lastError);
        entry.updatedAt = nowIso;
        const copy = cloneEntry(entry);
        this.sessions.set(sessionId, copy);
        return { changed: true, result: { status: "ok", entry: copy } };
      });
    } catch (err) {
      logger.warn(`Failed to revert pre-send abort for ${sessionId}:`, err);
      const message =
        err instanceof Error
          ? err.message
          : "Failed to revert pre-send abort on disk";
      return { status: "store_error", message };
    }
  }

  private async handleStepBFailure(
    sessionId: string,
    itemId: string,
    error: unknown,
    cancelRequested: boolean,
  ): Promise<PersistedSessionQueue | undefined> {
    const controlErr = error instanceof AgentControlError ? error : undefined;
    const isTurnInProgress = controlErr?.code === "turn_in_progress";
    const isUncertain = Boolean(controlErr?.uncertainDispatch);
    const isSessionBusy = controlErr?.code === "session_busy";
    const errMsg =
      truncateError(error instanceof Error ? error.message : String(error)) ??
      "Failed to dispatch queued message";

    const applyFailureToEntry = (
      entry: PersistedSessionQueue,
      nowIso: string,
    ): void => {
      const item = entry.items.find((i) => i.id === itemId);
      if (item) {
        item.status = "queued";
        if (isUncertain) {
          item.deliveryUncertain = true;
        }
        item.updatedAt = nowIso;
      }
      if (cancelRequested) {
        entry.paused = true;
        entry.pauseReason = "interrupted";
        entry.lastError = "Paused because the turn was stopped.";
      } else if (isTurnInProgress) {
        // Return head to queue WITHOUT pausing; active turn will trigger next drain.
        entry.paused = false;
        delete entry.pauseReason;
        delete entry.lastError;
      } else if (isUncertain) {
        entry.paused = true;
        entry.pauseReason = "delivery_uncertain";
        entry.lastError = errMsg;
      } else if (isSessionBusy) {
        entry.paused = true;
        entry.pauseReason = "session_busy";
        entry.lastError = errMsg;
      } else {
        entry.paused = true;
        entry.pauseReason = "dispatch_failed";
        entry.lastError = errMsg;
      }
      entry.updatedAt = nowIso;
    };

    try {
      return await this.store.update<PersistedSessionQueue | undefined>(
        (state) => {
          const entry = state.sessions[sessionId];
          if (!entry) {
            return { changed: false, result: undefined };
          }
          // Recheck ownership before mutating disk.
          if (entry.owner && !this.isOwnedByThisInstance(entry.owner)) {
            return { changed: false, result: undefined };
          }
          const nowIso = new Date(this.now()).toISOString();
          applyFailureToEntry(entry, nowIso);
          const copy = cloneEntry(entry);
          this.sessions.set(sessionId, copy);
          return { changed: true, result: copy };
        },
      );
    } catch (storeErr) {
      logger.warn(
        `Failed to record dispatch failure for ${sessionId}:`,
        storeErr,
      );
      this.storeError =
        storeErr instanceof Error
          ? storeErr.message
          : "Failed to record dispatch failure on disk";
      const nowIso = new Date(this.now()).toISOString();
      if (cancelRequested) {
        this.recordPendingPauseIntent(
          sessionId,
          "interrupted",
          "Paused because the turn was stopped.",
          nowIso,
        );
      } else if (!isTurnInProgress) {
        this.recordPendingPauseIntent(
          sessionId,
          isUncertain
            ? "delivery_uncertain"
            : isSessionBusy
              ? "session_busy"
              : "dispatch_failed",
          errMsg,
          nowIso,
        );
      }
      const cached = this.sessions.get(sessionId);
      if (cached) {
        applyFailureToEntry(cached, nowIso);
        return cloneEntry(cached);
      }
      return undefined;
    }
  }

  /**
   * Filters already-sent IDs out of `entry.items` inside a `store.update`
   * callback without mutating `this.sentPendingRemoval` until the write commits.
   * Returns the list of IDs that should be cleared via
   * `clearAppliedPendingRemovals` once `store.update` resolves.
   */
  private applyPendingRemovalsToEntry(
    sessionId: string,
    entry: PersistedSessionQueue,
  ): string[] {
    const pending = this.sentPendingRemoval.get(sessionId);
    if (!pending || pending.size === 0) {
      return [];
    }
    const ids = Array.from(pending);
    entry.items = entry.items.filter((item) => !pending.has(item.id));
    return ids;
  }

  private recordProvenPreSendAbort(sessionId: string, itemId: string): void {
    let set = this.provenPreSendAborts.get(sessionId);
    if (!set) {
      set = new Set();
      this.provenPreSendAborts.set(sessionId, set);
    }
    set.add(itemId);
  }

  private clearProvenPreSendAborts(sessionId: string, ids: string[]): void {
    const set = this.provenPreSendAborts.get(sessionId);
    if (!set) {
      return;
    }
    for (const id of ids) {
      set.delete(id);
    }
    if (set.size === 0) {
      this.provenPreSendAborts.delete(sessionId);
    }
  }

  /**
   * Recovers any stale `status === "dispatching"` items on disk when no
   * dispatch is in flight in this process. Items proven aborted BEFORE
   * `sendMessage` revert cleanly to `"queued"`; all other stale `dispatching`
   * items (e.g. Step B threw `uncertainDispatch` AND failure persistence also
   * failed) fail closed by marking `deliveryUncertain: true` and pausing the
   * queue so plain `/queue/resume` can never resend without explicit confirmation.
   */
  private recoverStaleDispatchingInEntry(
    sessionId: string,
    entry: PersistedSessionQueue,
    nowIso: string,
  ): { changed: boolean; clearedPreSendAbortIds: string[] } {
    const preSendSet = this.provenPreSendAborts.get(sessionId);
    let changed = false;
    let sawUncertain = false;
    const clearedPreSendAbortIds: string[] = [];

    for (const item of entry.items) {
      if (item.status !== "dispatching") {
        continue;
      }
      item.status = "queued";
      item.updatedAt = nowIso;
      changed = true;
      if (preSendSet?.has(item.id)) {
        clearedPreSendAbortIds.push(item.id);
      } else {
        item.deliveryUncertain = true;
        sawUncertain = true;
      }
    }

    if (sawUncertain) {
      entry.paused = true;
      entry.pauseReason = "delivery_uncertain";
      entry.lastError =
        "Queue delivery outcome could not be confirmed after a storage error. Check the transcript before sending again.";
      entry.updatedAt = nowIso;
    }
    return { changed, clearedPreSendAbortIds };
  }

  private clearAppliedPendingRemovals(sessionId: string, ids: string[]): void {
    const pending = this.sentPendingRemoval.get(sessionId);
    if (!pending) {
      return;
    }
    for (const id of ids) {
      pending.delete(id);
    }
    if (pending.size === 0) {
      this.sentPendingRemoval.delete(sessionId);
    }
  }

  private async getSessionQueueUnlocked(
    sessionId: string,
    session: UnifiedSession,
  ): Promise<SessionQueueSnapshot> {
    const doc = await this.store.readAll();
    const entry = doc.sessions[sessionId];
    if (entry) {
      this.sessions.set(sessionId, cloneEntry(entry));
    } else {
      this.sessions.delete(sessionId);
    }
    return this.buildSnapshot(sessionId, session, entry);
  }

  private async pruneExpiredOrphansIfNearCap(): Promise<void> {
    try {
      const doc = await this.store.readAll();
      const entries = Object.entries(doc.sessions);
      if (entries.length < MAX_SESSIONS_WITH_QUEUES - 10) {
        return;
      }
      const nowMs = this.now();
      const toDelete = new Map<
        string,
        { ownerKey: string | undefined; updatedAt: string }
      >();
      for (const [sid, entry] of entries) {
        if (entry.owner && !this.isOwnedByThisInstance(entry.owner)) {
          continue;
        }
        const updatedMs = Date.parse(entry.updatedAt);
        if (
          Number.isFinite(updatedMs) &&
          nowMs - updatedMs >= this.orphanExpiryMs
        ) {
          const exists = await this.deps
            .getSession(sid)
            .catch(() => ({ id: sid }));
          if (!exists) {
            toDelete.set(sid, {
              ownerKey: ownerKey(entry.owner),
              updatedAt: entry.updatedAt,
            });
          }
        }
      }
      if (toDelete.size === 0) {
        return;
      }
      await this.store.update((state) => {
        let changed = false;
        for (const [sid, expected] of toDelete) {
          const current = state.sessions[sid];
          if (
            current &&
            ownerKey(current.owner) === expected.ownerKey &&
            current.updatedAt === expected.updatedAt
          ) {
            delete state.sessions[sid];
            this.sessions.delete(sid);
            changed = true;
          }
        }
        return { changed, result: undefined };
      });
    } catch {
      // Best-effort orphan pruning; main enqueue path surfaces real store errors.
    }
  }
}
