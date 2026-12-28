import { logger } from "../utils/logger";
import type { AgentDriver, ProbeOptions } from "./driver";
import { ExternalReplies } from "./externalReplies";
import {
  AgentControlError,
  type AgentId,
  type AgentInfo,
  type AuthorizedCwdIdentity,
  type CreateSessionInput,
  type CreateSessionResult,
  type ForkSessionResult,
  type InteractionReply,
  MAX_SESSION_TITLE_LENGTH,
  type PendingInteraction,
  type PodiumSettings,
  type ReplyLookup,
  type ReplyStatus,
  type SendMessageInput,
  type SendMessageResult,
  type SessionConfig,
  type SessionConfigOptions,
  type SessionDelta,
  type SessionStreamEvent,
  type UnifiedEvent,
  type UnifiedSession,
  type UpdateSessionConfigInput,
  makeSessionId,
  normalizeSessionTitle,
  parseSessionId,
} from "./types";

const DEFAULT_IDLE_GRACE_MS = 60_000;
const DEFAULT_CREATE_IDEMPOTENCY_TTL_MS = 120_000;
const MAX_ACTIVE_IDEMPOTENCY_ENTRIES = 512;

interface MutationIdempotencyEntry<
  TResult extends { session: UnifiedSession },
> {
  fingerprint: string;
  status: "in_flight" | "succeeded" | "uncertain";
  promise?: Promise<TResult>;
  result?: TResult;
  sessionId?: string;
  terminalError?: string;
  removed?: boolean;
  expiresAt?: number;
}

export interface SessionHubOptions {
  /** Idle grace period after the last SSE subscriber disconnects before stopping driver watchers. */
  idleGraceMs?: number;
  /** Override settled `clientRequestId` idempotency TTL in ms (default 120_000). */
  createIdempotencyTtlMs?: number;
  /** Clock injection for unit tests. */
  now?: () => number;
}

function normalizeCreateConfig(
  config?: SessionConfig,
): SessionConfig | undefined {
  if (!config) {
    return undefined;
  }
  const normalized: SessionConfig = {};
  if (config.model !== undefined) {
    normalized.model = config.model;
  }
  if (config.effort !== undefined) {
    normalized.effort = config.effort;
  }
  if (config.permissionMode !== undefined) {
    normalized.permissionMode = config.permissionMode;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function buildCreateFingerprint(
  agentId: AgentId,
  cwd: string,
  text: string,
  config?: SessionConfig,
): string {
  return JSON.stringify({
    agentId,
    cwd,
    text,
    config: config
      ? {
          effort: config.effort ?? null,
          model: config.model ?? null,
          permissionMode: config.permissionMode ?? null,
        }
      : null,
  });
}

type GlobalListener = (delta: SessionDelta) => void;
type PodiumStateListener = (settings: PodiumSettings) => void;
type GlobalClientCountListener = (count: number) => void;
type SessionEventListener = (event: SessionStreamEvent) => void;

/**
 * Multi-agent session registry and SSE fan-out coordinator.
 *
 * Drivers are started lazily on the first SSE subscriber and stopped after an
 * idle grace period once all subscribers disconnect (and no driver holds
 * pending interactions), keeping background I/O at zero when Podium is closed.
 */
export class SessionHub {
  private readonly externalReplies: ExternalReplies;
  private readonly drivers = new Map<AgentId, AgentDriver>();
  private readonly globalListeners = new Map<
    GlobalListener,
    { isPeer: boolean; isBackground: boolean }
  >();
  private readonly podiumStateListeners = new Set<PodiumStateListener>();
  private readonly globalClientCountListeners =
    new Set<GlobalClientCountListener>();
  private readonly interactiveGlobalClientCountListeners =
    new Set<GlobalClientCountListener>();
  private readonly sessionListeners = new Map<
    string,
    Set<SessionEventListener>
  >();
  private readonly disposeListeners = new Set<() => void>();
  private readonly mutationIdempotency = new Map<
    string,
    MutationIdempotencyEntry<CreateSessionResult | ForkSessionResult>
  >();
  private readonly inFlightDeletes = new Set<string>();
  private readonly activeMutations = new Map<string, number>();
  private readonly suppressedDeleteDeltas = new Map<string, SessionDelta>();
  private readonly idleGraceMs: number;
  private readonly createIdempotencyTtlMs: number;
  private readonly now: () => number;
  private watching = false;
  private disposed = false;
  private stopTimer?: NodeJS.Timeout;

  constructor(drivers: AgentDriver[] = [], options: SessionHubOptions = {}) {
    this.idleGraceMs = options.idleGraceMs ?? DEFAULT_IDLE_GRACE_MS;
    this.createIdempotencyTtlMs =
      options.createIdempotencyTtlMs ?? DEFAULT_CREATE_IDEMPOTENCY_TTL_MS;
    this.now = options.now ?? (() => Date.now());
    this.externalReplies = new ExternalReplies(this.now);
    for (const driver of drivers) {
      this.registerDriver(driver);
    }
  }

  registerDriver(driver: AgentDriver): void {
    if ((driver.id as string) === "ep") {
      throw new Error(
        'Agent driver id "ep" is reserved for federated sessions',
      );
    }
    this.drivers.set(driver.id, driver);
    driver.setOnPendingInteractionsChanged?.(() => {
      this.notifyPendingInteractionsChanged();
    });
    if (this.watching) {
      this.startDriverWatcher(driver);
    }
  }

  getDriver(agentId: AgentId): AgentDriver | undefined {
    return this.drivers.get(agentId);
  }

  get isWatching(): boolean {
    return this.watching;
  }

  /** Total active subscribers to `/api/v1/events` (interactive browsers + peer hubs). */
  get globalClientCount(): number {
    return this.globalListeners.size;
  }

  /** Active direct interactive browser subscribers to `/api/v1/events` (excludes peer hubs and background services). */
  get interactiveGlobalClientCount(): number {
    let count = 0;
    for (const meta of this.globalListeners.values()) {
      if (!meta.isPeer && !meta.isBackground) {
        count++;
      }
    }
    return count;
  }

  /** Active remote peer hub subscribers to `/api/v1/events`. */
  get peerGlobalClientCount(): number {
    let count = 0;
    for (const meta of this.globalListeners.values()) {
      if (meta.isPeer) {
        count++;
      }
    }
    return count;
  }

  async probeAgents(options?: ProbeOptions): Promise<AgentInfo[]> {
    const results = await Promise.all(
      Array.from(this.drivers.values()).map((driver) =>
        driver.probe(options).catch((error): AgentInfo => {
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
              renameSession: false,
              configureSession: false,
              createSession: false,
              deleteSession: false,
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

  async getSessionDetail(id: string): Promise<UnifiedSession | undefined> {
    const s = await this.getSession(id);
    const driver = s && this.drivers.get(s.agentId);
    return s && driver ? this.externalReplies.detail(driver, s) : s;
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

  getTurnJournal(sessionId: string) {
    const parsed = parseSessionId(sessionId);
    return parsed
      ? this.drivers.get(parsed.agentId)?.getTurnJournal?.(parsed.nativeId)
      : undefined;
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

  async getExternalReplyStatus(
    sessionId: string,
    input: ReplyLookup,
  ): Promise<ReplyStatus> {
    const { driver, nativeId } = await this.requireSessionDriver(sessionId);
    return this.externalReplies.status(driver, sessionId, nativeId, input);
  }

  private enterSessionMutation(sessionId: string): () => void {
    if (this.inFlightDeletes.has(sessionId)) {
      throw new AgentControlError(
        "session_busy",
        "Session deletion is currently in progress",
      );
    }
    this.activeMutations.set(
      sessionId,
      (this.activeMutations.get(sessionId) ?? 0) + 1,
    );
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const next = (this.activeMutations.get(sessionId) ?? 1) - 1;
      if (next <= 0) {
        this.activeMutations.delete(sessionId);
      } else {
        this.activeMutations.set(sessionId, next);
      }
    };
  }

  async sendMessage(
    sessionId: string,
    input: SendMessageInput,
  ): Promise<SendMessageResult> {
    const releaseMutation = this.enterSessionMutation(sessionId);
    try {
      if (input.mode === "externalReply") {
        const parsed = parseSessionId(sessionId);
        const driver = parsed && this.drivers.get(parsed.agentId);
        if (!parsed || !driver) {
          throw new AgentControlError("session_not_found", "Session not found");
        }
        return await this.externalReplies.send(
          driver,
          sessionId,
          parsed.nativeId,
          input,
        );
      }
      if (this.externalReplies.pending(sessionId)) {
        throw new AgentControlError(
          "session_busy",
          "Waiting for the external client to pick up the previous message",
        );
      }
      const { driver, nativeId } = await this.requireSessionDriver(sessionId);
      if (!driver.sendMessage) {
        throw new AgentControlError(
          "unsupported",
          `Agent "${driver.id}" does not support sending messages`,
        );
      }
      return await driver.sendMessage(nativeId, input);
    } finally {
      releaseMutation();
    }
  }

  async createSession(input: CreateSessionInput): Promise<CreateSessionResult> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Session hub has been disposed",
      );
    }
    const driver = this.drivers.get(input.agentId);
    if (!driver) {
      throw new AgentControlError("session_not_found", "Agent not found");
    }
    if (!driver.createSession) {
      throw new AgentControlError(
        "unsupported",
        `Agent "${driver.id}" does not support creating new sessions`,
      );
    }
    const trimmedText = input.text.trim();
    if (!trimmedText) {
      throw new AgentControlError(
        "unsupported",
        "Message text cannot be empty",
      );
    }
    const normalizedConfig = normalizeCreateConfig(input.config);
    const clientRequestId = input.clientRequestId?.trim() || undefined;

    if (!clientRequestId) {
      return driver.createSession({
        cwd: input.cwd,
        ...(input.cwdIdentity ? { cwdIdentity: input.cwdIdentity } : {}),
        text: trimmedText,
        ...(normalizedConfig ? { config: normalizedConfig } : {}),
      });
    }

    this.pruneExpiredIdempotencyEntries();

    const fingerprint = buildCreateFingerprint(
      input.agentId,
      input.cwd,
      trimmedText,
      normalizedConfig,
    );

    const key = `create:${clientRequestId}`;
    const existing = this.mutationIdempotency.get(key) as
      MutationIdempotencyEntry<CreateSessionResult> | undefined;
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new AgentControlError(
          "idempotency_conflict",
          "clientRequestId was already used with different session parameters",
        );
      }
      if (existing.status === "in_flight" && existing.promise) {
        return existing.promise;
      }
      if (existing.status === "uncertain") {
        throw new AgentControlError(
          "idempotency_conflict",
          "Turn 1 may already be running after an interrupted creation request; check the session list or submit as a new draft",
          {
            uncertainDispatch: true,
            sessionId: existing.sessionId,
          },
        );
      }
      if (existing.status === "succeeded" && existing.result) {
        if (existing.removed) {
          throw new AgentControlError(
            "runtime_unavailable",
            existing.terminalError ??
              "Session failed to start before writing history",
          );
        }
        const live = await this.getSession(existing.result.session.id);
        if (!live) {
          existing.removed = true;
          throw new AgentControlError(
            "runtime_unavailable",
            existing.terminalError ??
              "Session failed to start before writing history",
          );
        }
        return {
          session: live,
          ...(existing.result.turnId ? { turnId: existing.result.turnId } : {}),
        };
      }
    }

    if (this.mutationIdempotency.size >= MAX_ACTIVE_IDEMPOTENCY_ENTRIES) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Too many concurrent or recently settled session mutation requests; please retry shortly",
      );
    }

    const entry: MutationIdempotencyEntry<CreateSessionResult> = {
      fingerprint,
      status: "in_flight",
    };

    const promise = driver
      .createSession({
        cwd: input.cwd,
        ...(input.cwdIdentity ? { cwdIdentity: input.cwdIdentity } : {}),
        text: trimmedText,
        ...(normalizedConfig ? { config: normalizedConfig } : {}),
      })
      .then((result) => {
        if (this.mutationIdempotency.get(key) === entry) {
          entry.status = "succeeded";
          entry.result = result;
          entry.sessionId = result.session.id;
          entry.promise = undefined;
          entry.expiresAt = this.now() + this.createIdempotencyTtlMs;
        }
        return result;
      })
      .catch((error: unknown) => {
        if (this.mutationIdempotency.get(key) === entry) {
          if (error instanceof AgentControlError && error.uncertainDispatch) {
            entry.status = "uncertain";
            entry.sessionId = error.sessionId;
            entry.terminalError = error.message;
            entry.promise = undefined;
            entry.expiresAt = this.now() + this.createIdempotencyTtlMs;
          } else {
            this.mutationIdempotency.delete(key);
          }
        }
        throw error;
      });

    entry.promise = promise;
    this.mutationIdempotency.set(key, entry);
    return promise;
  }

  async hydrateSessionCwd(sessionId: string): Promise<string | undefined> {
    const parsed = parseSessionId(sessionId);
    if (!parsed) {
      return undefined;
    }
    const driver = this.drivers.get(parsed.agentId);
    if (!driver?.hydrateSessionCwd) {
      return undefined;
    }
    return driver.hydrateSessionCwd(parsed.nativeId);
  }

  private normalizeForkTitle(rawTitle?: string): string | undefined {
    if (rawTitle === undefined) {
      return undefined;
    }
    const normalized = normalizeSessionTitle(rawTitle);
    if (!normalized) {
      throw new AgentControlError(
        "unsupported",
        "Session title cannot be empty",
      );
    }
    if (normalized.length > MAX_SESSION_TITLE_LENGTH) {
      throw new AgentControlError(
        "unsupported",
        `Session title must be ${MAX_SESSION_TITLE_LENGTH} characters or fewer`,
      );
    }
    return normalized;
  }

  private async checkForkIdempotencyReplay(
    sessionId: string,
    clientRequestId: string | undefined,
    normalizedTitle: string | undefined,
  ): Promise<ForkSessionResult | undefined> {
    if (!clientRequestId) {
      return undefined;
    }
    this.pruneExpiredIdempotencyEntries();
    const fingerprint = JSON.stringify({
      op: "fork",
      sessionId,
      title: normalizedTitle ?? null,
    });
    const key = `fork:${clientRequestId}`;
    const existing = this.mutationIdempotency.get(key) as
      MutationIdempotencyEntry<ForkSessionResult> | undefined;
    if (!existing) {
      return undefined;
    }
    if (existing.fingerprint !== fingerprint) {
      throw new AgentControlError(
        "idempotency_conflict",
        "clientRequestId was already used with different fork parameters",
      );
    }
    if (existing.status === "in_flight" && existing.promise) {
      return existing.promise;
    }
    if (existing.status === "uncertain") {
      throw new AgentControlError(
        "idempotency_conflict",
        "A previous fork attempt did not settle cleanly; check the session list or retry with a new request",
        {
          uncertainDispatch: true,
          sessionId: existing.sessionId,
        },
      );
    }
    if (existing.status === "succeeded" && existing.result) {
      if (existing.removed) {
        throw new AgentControlError(
          "runtime_unavailable",
          existing.terminalError ??
            "Forked session is no longer available on disk",
        );
      }
      const live = await this.getSession(existing.result.session.id);
      if (!live) {
        existing.removed = true;
        throw new AgentControlError(
          "runtime_unavailable",
          existing.terminalError ??
            "Forked session is no longer available on disk",
        );
      }
      return {
        session: live,
        forkedFrom: existing.result.forkedFrom,
      };
    }
    return undefined;
  }

  /**
   * Checks whether a `POST /sessions/:id/fork` request matches an existing
   * `clientRequestId` entry BEFORE source-session lookup or cwd authorization,
   * so retries continue to replay (or report 409 uncertain/conflict) even if
   * the source session has since been deleted or rotated.
   */
  async tryReplayForkIdempotency(
    sessionId: string,
    input: { title?: string; clientRequestId?: string },
  ): Promise<ForkSessionResult | undefined> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Session hub has been disposed",
      );
    }
    const clientRequestId = input.clientRequestId?.trim() || undefined;
    if (!clientRequestId) {
      return undefined;
    }
    const normalizedTitle = this.normalizeForkTitle(input.title);
    return this.checkForkIdempotencyReplay(
      sessionId,
      clientRequestId,
      normalizedTitle,
    );
  }

  async forkSession(
    sessionId: string,
    input: {
      canonicalCwd: string;
      cwdIdentity: AuthorizedCwdIdentity;
      title?: string;
      clientRequestId?: string;
    },
  ): Promise<ForkSessionResult> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Session hub has been disposed",
      );
    }
    const normalizedTitle = this.normalizeForkTitle(input.title);
    const clientRequestId = input.clientRequestId?.trim() || undefined;

    const executeFork = async (): Promise<ForkSessionResult> => {
      const releaseMutation = this.enterSessionMutation(sessionId);
      try {
        const { driver, nativeId } = await this.requireSessionDriver(sessionId);
        if (!driver.forkSession) {
          throw new AgentControlError(
            "unsupported",
            `Agent "${driver.id}" does not support forking sessions`,
          );
        }
        const forkedSession = await driver.forkSession(nativeId, {
          ...(normalizedTitle ? { title: normalizedTitle } : {}),
          canonicalCwd: input.canonicalCwd,
          cwdIdentity: input.cwdIdentity,
        });
        return {
          session: forkedSession,
          forkedFrom: sessionId,
        };
      } finally {
        releaseMutation();
      }
    };

    if (!clientRequestId) {
      return executeFork();
    }

    // Check existing entry and reserve the `in_flight` slot synchronously in the
    // same turn with NO `await` between miss detection and `map.set`, preventing
    // concurrent retries with the same `clientRequestId` from dispatching twice.
    this.pruneExpiredIdempotencyEntries();
    const fingerprint = JSON.stringify({
      op: "fork",
      sessionId,
      title: normalizedTitle ?? null,
    });
    const key = `fork:${clientRequestId}`;
    if (this.mutationIdempotency.has(key)) {
      const replayed = await this.checkForkIdempotencyReplay(
        sessionId,
        clientRequestId,
        normalizedTitle,
      );
      if (replayed) {
        return replayed;
      }
    }

    if (this.mutationIdempotency.size >= MAX_ACTIVE_IDEMPOTENCY_ENTRIES) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Too many concurrent or recently settled session mutation requests; please retry shortly",
      );
    }

    const entry: MutationIdempotencyEntry<ForkSessionResult> = {
      fingerprint,
      status: "in_flight",
    };

    const promise = executeFork()
      .then((result) => {
        if (this.mutationIdempotency.get(key) === entry) {
          entry.status = "succeeded";
          entry.result = result;
          entry.sessionId = result.session.id;
          entry.promise = undefined;
          entry.expiresAt = this.now() + this.createIdempotencyTtlMs;
        }
        return result;
      })
      .catch((error: unknown) => {
        if (this.mutationIdempotency.get(key) === entry) {
          if (error instanceof AgentControlError && error.uncertainDispatch) {
            entry.status = "uncertain";
            entry.sessionId = error.sessionId;
            entry.terminalError = error.message;
            entry.promise = undefined;
            entry.expiresAt = this.now() + this.createIdempotencyTtlMs;
          } else {
            this.mutationIdempotency.delete(key);
          }
        }
        throw error;
      });

    entry.promise = promise;
    this.mutationIdempotency.set(key, entry);
    return promise;
  }

  async interruptTurn(sessionId: string): Promise<void> {
    const releaseMutation = this.enterSessionMutation(sessionId);
    try {
      const { driver, nativeId } = await this.requireSessionDriver(sessionId);
      if (!driver.interruptTurn) {
        throw new AgentControlError(
          "unsupported",
          `Agent "${driver.id}" does not support interrupting turns`,
        );
      }
      return await driver.interruptTurn(nativeId);
    } finally {
      releaseMutation();
    }
  }

  async respondInteraction(
    sessionId: string,
    requestId: string,
    reply: InteractionReply,
  ): Promise<void> {
    const releaseMutation = this.enterSessionMutation(sessionId);
    try {
      const { driver, nativeId } = await this.requireSessionDriver(sessionId);
      if (!driver.respondInteraction) {
        throw new AgentControlError(
          "unsupported",
          `Agent "${driver.id}" does not support responding to interactions`,
        );
      }
      return await driver.respondInteraction(nativeId, requestId, reply);
    } finally {
      releaseMutation();
    }
  }

  async renameSession(
    sessionId: string,
    title: string,
  ): Promise<UnifiedSession> {
    const releaseMutation = this.enterSessionMutation(sessionId);
    try {
      const { driver, nativeId } = await this.requireSessionDriver(sessionId);
      if (!driver.renameSession) {
        throw new AgentControlError(
          "unsupported",
          `Agent "${driver.id}" does not support renaming sessions`,
        );
      }
      const normalized = normalizeSessionTitle(title);
      if (!normalized) {
        throw new AgentControlError(
          "unsupported",
          "Session title cannot be empty",
        );
      }
      if (normalized.length > MAX_SESSION_TITLE_LENGTH) {
        throw new AgentControlError(
          "unsupported",
          `Session title must be ${MAX_SESSION_TITLE_LENGTH} characters or fewer`,
        );
      }
      return await driver.renameSession(nativeId, normalized);
    } finally {
      releaseMutation();
    }
  }

  async deleteSession(sessionId: string): Promise<void> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Session hub has been disposed",
      );
    }
    const parsed = parseSessionId(sessionId);
    if (!parsed) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    const driver = this.drivers.get(parsed.agentId);
    if (!driver) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    if (!driver.deleteSession) {
      throw new AgentControlError(
        "unsupported",
        `Agent "${driver.id}" does not support deleting sessions`,
      );
    }
    // Perform all preflight checks and reserve `inFlightDeletes` strictly
    // BEFORE entering `try / finally`, so a rejected concurrent Delete never
    // clears the first caller's reservation.
    if (
      this.inFlightDeletes.has(sessionId) ||
      (this.activeMutations.get(sessionId) ?? 0) > 0
    ) {
      throw new AgentControlError(
        "session_busy",
        "Another operation is currently in progress for this session",
      );
    }
    if (this.externalReplies.pending(sessionId)) {
      throw new AgentControlError(
        "session_busy",
        "Waiting for the external client to pick up the previous message",
      );
    }

    this.inFlightDeletes.add(sessionId);
    this.suppressedDeleteDeltas.delete(sessionId);

    let succeeded = false;
    let caughtError: unknown;
    let hasError = false;
    let recovered: UnifiedSession | undefined;
    let bufferedDelta: SessionDelta | undefined;

    try {
      try {
        await driver.deleteSession(parsed.nativeId);
        succeeded = true;
        this.externalReplies.clearSession(sessionId);
        this.suppressedDeleteDeltas.delete(sessionId);
      } catch (error: unknown) {
        caughtError = error;
        hasError = true;
        const shouldRecover =
          !(error instanceof AgentControlError) ||
          error.runtimeReleased === true;
        if (shouldRecover) {
          try {
            recovered = await driver.getSession(parsed.nativeId);
          } catch (recoverErr) {
            logger.warn(
              `SessionHub deleteSession recovery getSession failed for ${sessionId}:`,
              recoverErr,
            );
          }
        }
        bufferedDelta = this.suppressedDeleteDeltas.get(sessionId);
        this.suppressedDeleteDeltas.delete(sessionId);
      }
    } finally {
      this.inFlightDeletes.delete(sessionId);
      this.suppressedDeleteDeltas.delete(sessionId);
    }

    // Emit strictly AFTER `try / finally` releases `inFlightDeletes` once, so
    // synchronous globalListeners starting another Delete cannot have their
    // new reservation cleared by an outer `finally`.
    if (succeeded) {
      this.emitGlobal({
        type: "session_removed",
        sessionId,
        deleted: true,
      });
      return;
    }

    if (recovered && recovered.id === sessionId) {
      this.emitGlobal({
        type: "session_upsert",
        sessionId,
        session: recovered,
      });
    } else if (bufferedDelta) {
      this.emitGlobal(bufferedDelta);
    }

    if (hasError) {
      throw caughtError;
    }
  }

  async getAgentConfigOptions(agentId: AgentId): Promise<SessionConfigOptions> {
    const driver = this.drivers.get(agentId);
    if (!driver) {
      throw new AgentControlError("session_not_found", "Agent not found");
    }
    if (!driver.getConfigOptions) {
      return {
        models: [],
        efforts: [],
        permissionModes: [],
        editable: { model: false, effort: false, permissionMode: false },
      };
    }
    return driver.getConfigOptions();
  }

  async getSessionConfigOptions(
    sessionId: string,
  ): Promise<SessionConfigOptions> {
    const { driver, nativeId } = await this.requireSessionDriver(sessionId);
    if (!driver.getConfigOptions) {
      return {
        models: [],
        efforts: [],
        permissionModes: [],
        editable: { model: false, effort: false, permissionMode: false },
      };
    }
    return driver.getConfigOptions(nativeId);
  }

  async updateSessionConfig(
    sessionId: string,
    patch: UpdateSessionConfigInput,
  ): Promise<UnifiedSession> {
    const releaseMutation = this.enterSessionMutation(sessionId);
    try {
      const { driver, nativeId } = await this.requireSessionDriver(sessionId);
      if (!driver.updateSessionConfig) {
        throw new AgentControlError(
          "unsupported",
          `Agent "${driver.id}" does not support changing session configuration`,
        );
      }
      if (
        patch.model === undefined &&
        patch.effort === undefined &&
        patch.permissionMode === undefined
      ) {
        throw new AgentControlError(
          "unsupported",
          "At least one configuration field (model, effort, or permissionMode) must be provided",
        );
      }
      return await driver.updateSessionConfig(nativeId, patch);
    } finally {
      releaseMutation();
    }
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

  subscribeGlobal(
    listener: GlobalListener,
    options?: { isPeer?: boolean; isBackground?: boolean },
  ): () => void {
    if (this.disposed) {
      return () => undefined;
    }
    const isPeer = Boolean(options?.isPeer);
    const isBackground = Boolean(options?.isBackground);
    const prevTotal = this.globalListeners.size;
    const prevInteractive = this.interactiveGlobalClientCount;
    this.globalListeners.set(listener, { isPeer, isBackground });
    this.ensureWatching();
    this.notifyGlobalClientCountChanged(prevTotal, prevInteractive);

    return () => {
      const prevT = this.globalListeners.size;
      const prevI = this.interactiveGlobalClientCount;
      const removed = this.globalListeners.delete(listener);
      if (removed && !this.disposed) {
        this.notifyGlobalClientCountChanged(prevT, prevI);
      }
      if (
        isBackground &&
        this.globalListeners.size === 0 &&
        this.sessionListeners.size === 0 &&
        !this.hasAnyPendingInteractions()
      ) {
        if (this.stopTimer) {
          clearTimeout(this.stopTimer);
          this.stopTimer = undefined;
        }
        if (this.watching) {
          this.watching = false;
          for (const driver of this.drivers.values()) {
            driver.stopWatching();
          }
        }
        return;
      }
      this.maybeScheduleStop();
    };
  }

  /** Subscribes to `podium_state` broadcasts on the global SSE channel. */
  subscribePodiumState(listener: PodiumStateListener): () => void {
    if (this.disposed) {
      return () => undefined;
    }
    this.podiumStateListeners.add(listener);
    return () => {
      this.podiumStateListeners.delete(listener);
    };
  }

  /** Broadcasts a `podium_state` snapshot to all connected global SSE listeners. */
  broadcastPodiumState(settings: PodiumSettings): void {
    for (const listener of Array.from(this.podiumStateListeners)) {
      try {
        listener(settings);
      } catch (error) {
        logger.debug("SessionHub podium_state listener error:", error);
      }
    }
  }

  /**
   * Registers a callback invoked whenever `globalClientCount` changes during
   * normal operation (not invoked during `dispose()`).
   */
  onGlobalClientCountChange(listener: GlobalClientCountListener): () => void {
    this.globalClientCountListeners.add(listener);
    return () => {
      this.globalClientCountListeners.delete(listener);
    };
  }

  /**
   * Registers a callback invoked whenever `interactiveGlobalClientCount` changes
   * during normal operation (excluding peer hub SSE subscribers).
   */
  onInteractiveGlobalClientCountChange(
    listener: GlobalClientCountListener,
  ): () => void {
    this.interactiveGlobalClientCountListeners.add(listener);
    return () => {
      this.interactiveGlobalClientCountListeners.delete(listener);
    };
  }

  /**
   * Called by drivers when pending interactions settle so watchers that stayed
   * active after the last SSE subscriber disconnected can wind down cleanly.
   */
  notifyPendingInteractionsChanged(): void {
    if (this.disposed) {
      return;
    }
    this.maybeScheduleStop();
  }

  subscribeSession(
    sessionId: string,
    listener: SessionEventListener,
  ): (() => void) | undefined {
    if (this.disposed) {
      return undefined;
    }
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
    if (this.disposed) {
      try {
        listener();
      } catch {
        // Ignore teardown listener errors.
      }
      return () => undefined;
    }
    this.disposeListeners.add(listener);
    return () => {
      this.disposeListeners.delete(listener);
    };
  }

  /** Immediately stop all watchers, clear pending timers, and dispose driver runtimes. */
  dispose(): void {
    this.disposed = true;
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
    this.podiumStateListeners.clear();
    this.globalClientCountListeners.clear();
    this.interactiveGlobalClientCountListeners.clear();
    this.sessionListeners.clear();
    this.externalReplies.dispose();
    this.mutationIdempotency.clear();
    for (const cb of Array.from(this.disposeListeners)) {
      this.disposeListeners.delete(cb);
      try {
        cb();
      } catch {
        // Ignore teardown listener errors.
      }
    }
  }

  private hasAnyPendingInteractions(): boolean {
    for (const driver of this.drivers.values()) {
      if (driver.hasPendingInteractions?.()) {
        return true;
      }
    }
    return false;
  }

  private notifyGlobalClientCountChanged(
    prevTotal: number,
    prevInteractive: number,
  ): void {
    const count = this.globalListeners.size;
    if (count !== prevTotal) {
      for (const listener of Array.from(this.globalClientCountListeners)) {
        try {
          listener(count);
        } catch (error) {
          logger.debug("SessionHub global client count listener error:", error);
        }
      }
    }
    const interactive = this.interactiveGlobalClientCount;
    if (interactive !== prevInteractive) {
      for (const listener of Array.from(
        this.interactiveGlobalClientCountListeners,
      )) {
        try {
          listener(interactive);
        } catch (error) {
          logger.debug(
            "SessionHub interactive global client count listener error:",
            error,
          );
        }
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
    if (
      !this.watching ||
      this.totalSubscribers > 0 ||
      this.hasAnyPendingInteractions()
    ) {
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
      if (this.totalSubscribers === 0 && !this.hasAnyPendingInteractions()) {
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
    if (
      this.inFlightDeletes.has(delta.sessionId) &&
      !(delta.type === "session_removed" && delta.deleted === true)
    ) {
      // Buffer only the latest suppressed frame while delete is in flight so
      // concurrent approvals / external removals can be replayed if delete fails.
      this.suppressedDeleteDeltas.set(delta.sessionId, delta);
      return;
    }
    if (delta.type === "session_removed") {
      for (const entry of this.mutationIdempotency.values()) {
        if (
          entry.sessionId === delta.sessionId ||
          entry.result?.session.id === delta.sessionId
        ) {
          entry.removed = true;
          if (delta.reason) {
            entry.terminalError = delta.reason;
          }
        }
      }
    }
    for (const listener of this.globalListeners.keys()) {
      try {
        listener(delta);
      } catch (error) {
        logger.debug("SessionHub global listener error:", error);
      }
    }
  }

  private pruneExpiredIdempotencyEntries(): void {
    const now = this.now();
    for (const [key, entry] of this.mutationIdempotency.entries()) {
      if (
        entry.status !== "in_flight" &&
        entry.expiresAt !== undefined &&
        entry.expiresAt <= now
      ) {
        this.mutationIdempotency.delete(key);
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
