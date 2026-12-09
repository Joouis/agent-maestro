import { logger } from "../utils/logger";
import type { AgentDriver } from "./driver";
import {
  AgentControlError,
  type AgentId,
  type AgentInfo,
  type InteractionReply,
  type PendingInteraction,
  type SendMessageInput,
  type SendMessageResult,
  type SessionDelta,
  type SessionStreamEvent,
  type UnifiedEvent,
  type UnifiedSession,
  makeSessionId,
  parseSessionId,
} from "./types";

const DEFAULT_IDLE_GRACE_MS = 60_000;

export interface SessionHubOptions {
  /** Idle grace period after the last SSE subscriber disconnects before stopping driver watchers. */
  idleGraceMs?: number;
}

type GlobalListener = (delta: SessionDelta) => void;
type SessionEventListener = (event: SessionStreamEvent) => void;

/**
 * Multi-agent session registry and SSE fan-out coordinator.
 *
 * Drivers are started lazily on the first SSE subscriber and stopped after an
 * idle grace period once all subscribers disconnect, keeping background I/O at
 * zero when Podium is closed.
 */
export class SessionHub {
  private readonly drivers = new Map<AgentId, AgentDriver>();
  private readonly globalListeners = new Set<GlobalListener>();
  private readonly sessionListeners = new Map<
    string,
    Set<SessionEventListener>
  >();
  private readonly disposeListeners = new Set<() => void>();
  private readonly idleGraceMs: number;
  private watching = false;
  private stopTimer?: NodeJS.Timeout;

  constructor(drivers: AgentDriver[] = [], options: SessionHubOptions = {}) {
    this.idleGraceMs = options.idleGraceMs ?? DEFAULT_IDLE_GRACE_MS;
    for (const driver of drivers) {
      this.registerDriver(driver);
    }
  }

  registerDriver(driver: AgentDriver): void {
    this.drivers.set(driver.id, driver);
    if (this.watching) {
      this.startDriverWatcher(driver);
    }
  }

  get isWatching(): boolean {
    return this.watching;
  }

  async probeAgents(): Promise<AgentInfo[]> {
    const results = await Promise.all(
      Array.from(this.drivers.values()).map((driver) =>
        driver.probe().catch((error): AgentInfo => {
          logger.error(`Agent driver "${driver.id}" probe failed:`, error);
          return {
            id: driver.id,
            displayName: driver.id,
            installed: false,
            storageReadable: false,
            sessionCount: 0,
            capabilities: {
              discoverSessions: false,
              liveTail: false,
              sendMessage: false,
              steerTurn: false,
              approveInteraction: false,
              interruptTurn: false,
              forkSession: false,
            },
            warnings: [error instanceof Error ? error.message : String(error)],
          };
        }),
      ),
    );
    return results;
  }

  async listSessions(options?: {
    agentId?: AgentId;
    limit?: number;
  }): Promise<UnifiedSession[]> {
    const limit = Math.max(1, Math.min(options?.limit ?? 50, 500));
    const selectedDrivers = options?.agentId
      ? this.drivers.has(options.agentId)
        ? [this.drivers.get(options.agentId)!]
        : []
      : Array.from(this.drivers.values());

    const batches = await Promise.all(
      selectedDrivers.map((driver) =>
        driver.listSessions(limit).catch((error) => {
          logger.error(
            `Agent driver "${driver.id}" listSessions failed:`,
            error,
          );
          return [] as UnifiedSession[];
        }),
      ),
    );

    return batches
      .flat()
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit);
  }

  async getSession(sessionId: string): Promise<UnifiedSession | undefined> {
    const parsed = parseSessionId(sessionId);
    if (!parsed) {
      return undefined;
    }
    const driver = this.drivers.get(parsed.agentId);
    if (!driver) {
      return undefined;
    }
    return driver.getSession(parsed.nativeId);
  }

  async getEvents(
    sessionId: string,
    afterSeq = 0,
  ): Promise<UnifiedEvent[] | undefined> {
    const parsed = parseSessionId(sessionId);
    if (!parsed) {
      return undefined;
    }
    const driver = this.drivers.get(parsed.agentId);
    if (!driver) {
      return undefined;
    }
    const session = await driver.getSession(parsed.nativeId);
    if (!session) {
      return undefined;
    }
    return driver.getEvents(parsed.nativeId, afterSeq);
  }

  getPendingInteractions(sessionId: string): PendingInteraction[] {
    const parsed = parseSessionId(sessionId);
    if (!parsed) {
      return [];
    }
    const driver = this.drivers.get(parsed.agentId);
    if (!driver?.getPendingInteractions) {
      return [];
    }
    return driver.getPendingInteractions(parsed.nativeId);
  }

  async sendMessage(
    sessionId: string,
    input: SendMessageInput,
  ): Promise<SendMessageResult> {
    const { driver, nativeId } = await this.requireSessionDriver(sessionId);
    if (!driver.sendMessage) {
      throw new AgentControlError(
        "unsupported",
        `Agent "${driver.id}" does not support sending messages`,
      );
    }
    return driver.sendMessage(nativeId, input);
  }

  async interruptTurn(sessionId: string): Promise<void> {
    const { driver, nativeId } = await this.requireSessionDriver(sessionId);
    if (!driver.interruptTurn) {
      throw new AgentControlError(
        "unsupported",
        `Agent "${driver.id}" does not support interrupting turns`,
      );
    }
    return driver.interruptTurn(nativeId);
  }

  async respondInteraction(
    sessionId: string,
    requestId: string,
    reply: InteractionReply,
  ): Promise<void> {
    const { driver, nativeId } = await this.requireSessionDriver(sessionId);
    if (!driver.respondInteraction) {
      throw new AgentControlError(
        "unsupported",
        `Agent "${driver.id}" does not support responding to interactions`,
      );
    }
    return driver.respondInteraction(nativeId, requestId, reply);
  }

  private async requireSessionDriver(
    sessionId: string,
  ): Promise<{ driver: AgentDriver; nativeId: string }> {
    const parsed = parseSessionId(sessionId);
    if (!parsed) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    const driver = this.drivers.get(parsed.agentId);
    if (!driver) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    const session = await driver.getSession(parsed.nativeId);
    if (!session) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    return { driver, nativeId: parsed.nativeId };
  }

  subscribeGlobal(listener: GlobalListener): () => void {
    this.globalListeners.add(listener);
    this.ensureWatching();

    return () => {
      this.globalListeners.delete(listener);
      this.maybeScheduleStop();
    };
  }

  subscribeSession(
    sessionId: string,
    listener: SessionEventListener,
  ): (() => void) | undefined {
    const parsed = parseSessionId(sessionId);
    if (!parsed) {
      return undefined;
    }
    const driver = this.drivers.get(parsed.agentId);
    if (!driver) {
      return undefined;
    }

    let listeners = this.sessionListeners.get(sessionId);
    const isFirstForSession = !listeners || listeners.size === 0;
    if (!listeners) {
      listeners = new Set();
      this.sessionListeners.set(sessionId, listeners);
    }
    listeners.add(listener);
    this.ensureWatching();

    if (isFirstForSession) {
      driver.watchSession?.(parsed.nativeId);
    }

    return () => {
      const current = this.sessionListeners.get(sessionId);
      if (current) {
        current.delete(listener);
        if (current.size === 0) {
          this.sessionListeners.delete(sessionId);
          driver.unwatchSession?.(parsed.nativeId);
        }
      }
      this.maybeScheduleStop();
    };
  }

  /** Registers a callback invoked when this hub is disposed (e.g. to close open SSE streams). */
  onDispose(listener: () => void): () => void {
    this.disposeListeners.add(listener);
    return () => {
      this.disposeListeners.delete(listener);
    };
  }

  /** Immediately stop all watchers, clear pending timers, and dispose driver runtimes. */
  dispose(): void {
    if (this.stopTimer) {
      clearTimeout(this.stopTimer);
      this.stopTimer = undefined;
    }
    // Dispose drivers BEFORE clearing listeners/callbacks so drivers can notify
    // connected SSE subscribers (e.g. expiring pending interactions) cleanly.
    for (const driver of this.drivers.values()) {
      driver.dispose?.();
    }
    if (this.watching) {
      this.watching = false;
      for (const driver of this.drivers.values()) {
        driver.stopWatching();
      }
    }
    this.globalListeners.clear();
    this.sessionListeners.clear();
    for (const cb of Array.from(this.disposeListeners)) {
      this.disposeListeners.delete(cb);
      try {
        cb();
      } catch {
        // Ignore teardown listener errors.
      }
    }
  }

  private get totalSubscribers(): number {
    let count = this.globalListeners.size;
    for (const set of this.sessionListeners.values()) {
      count += set.size;
    }
    return count;
  }

  private ensureWatching(): void {
    if (this.stopTimer) {
      clearTimeout(this.stopTimer);
      this.stopTimer = undefined;
    }
    if (this.watching) {
      return;
    }
    this.watching = true;
    logger.debug("SessionHub starting driver watchers");
    for (const driver of this.drivers.values()) {
      this.startDriverWatcher(driver);
    }
  }

  private startDriverWatcher(driver: AgentDriver): void {
    driver.startWatching(
      (delta) => this.emitGlobal(delta),
      (nativeId, streamEvent) =>
        this.emitSessionEvent(makeSessionId(driver.id, nativeId), streamEvent),
    );
  }

  private maybeScheduleStop(): void {
    if (!this.watching || this.totalSubscribers > 0) {
      return;
    }
    if (this.stopTimer) {
      return;
    }
    if (this.idleGraceMs <= 0) {
      this.stopAllWatchers();
      return;
    }
    this.stopTimer = setTimeout(() => {
      this.stopTimer = undefined;
      if (this.totalSubscribers === 0) {
        this.stopAllWatchers();
      }
    }, this.idleGraceMs);
    this.stopTimer.unref();
  }

  private stopAllWatchers(): void {
    if (!this.watching) {
      return;
    }
    this.watching = false;
    logger.debug("SessionHub stopping driver watchers after idle grace period");
    for (const driver of this.drivers.values()) {
      driver.stopWatching();
    }
  }

  private emitGlobal(delta: SessionDelta): void {
    for (const listener of this.globalListeners) {
      try {
        listener(delta);
      } catch (error) {
        logger.debug("SessionHub global listener error:", error);
      }
    }
  }

  private emitSessionEvent(
    sessionId: string,
    streamEvent: SessionStreamEvent,
  ): void {
    const listeners = this.sessionListeners.get(sessionId);
    if (!listeners) {
      return;
    }
    for (const listener of listeners) {
      try {
        listener(streamEvent);
      } catch (error) {
        logger.debug(`SessionHub listener error for ${sessionId}:`, error);
      }
    }
  }
}
