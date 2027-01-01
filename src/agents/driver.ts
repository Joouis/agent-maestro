import type {
  AgentId,
  AgentInfo,
  CreateSessionInput,
  CreateSessionResult,
  DeleteSessionOptions,
  DriverForkSessionInput,
  EnqueueSessionMessageInput,
  EnqueueSessionMessageResult,
  InteractionReply,
  PendingInteraction,
  ReplyLookup,
  ReplyStatus,
  ResumeSessionQueueInput,
  SendMessageInput,
  SendMessageResult,
  SessionConfigOptions,
  SessionDelta,
  SessionQueueSnapshot,
  SessionStreamEvent,
  SessionTaskSnapshot,
  TurnFinishedEvent,
  UnifiedEvent,
  UnifiedSession,
  UpdateSessionConfigInput,
  UpdateSessionQueueItemResult,
} from "./types";

export interface ProbeOptions {
  /** Bypass short-lived CLI version caches (used by explicit Environment Doctor Re-check). */
  refresh?: boolean;
}

/** Only a verified writer observation can yield a new offer. A queued reply keeps the session locked. */
export type ExternalReplyState =
  string | { blockedReason: string; showLastUpdate?: boolean } | undefined;

export interface AgentDriver {
  getTurnJournal?(
    nativeId: string,
  ): import("./turnJournal").TurnJournal | undefined;
  readonly id: AgentId;
  probe(options?: ProbeOptions): Promise<AgentInfo>;
  listSessions(limit?: number): Promise<UnifiedSession[]>;
  getSession(nativeId: string): Promise<UnifiedSession | undefined>;
  getEvents(nativeId: string, afterSeq?: number): Promise<UnifiedEvent[]>;
  /** A numeric cursor can overlap events replaced while the client was offline. */
  requiresReplayOnResume?(nativeId: string): boolean;
  getPendingInteractions?(nativeId: string): PendingInteraction[];
  /** Returns true while the driver holds any pending interactions that require watchers to stay active. */
  hasPendingInteractions?(): boolean;
  /** Optional hook invoked when pending interactions settle so SessionHub can wind down idle watchers. */
  setOnPendingInteractionsChanged?(cb: (() => void) | undefined): void;
  /** Optional hook invoked when a Podium-managed turn finishes (used by Host-side SessionQueueManager). */
  setOnTurnFinished?(
    cb: ((event: TurnFinishedEvent) => void) | undefined,
  ): void;
  /** Optional hook invoked when a native-queue driver observes a live queue change. */
  setOnQueueStateChanged?(
    cb: ((nativeId: string, queue: SessionQueueSnapshot) => void) | undefined,
  ): void;
  /** Synchronous read of cached task projection for non-blocking SSE replay before `replay_complete`. */
  getCachedTaskSnapshot?(nativeId: string): SessionTaskSnapshot | undefined;
  /** Async task projection refresh triggered after `replay_complete` (e.g. live RPC or metadata enrichment). */
  refreshTaskSnapshot?(
    nativeId: string,
  ): Promise<SessionTaskSnapshot | undefined>;
  /** Optional hook invoked when a driver's projected task snapshot structurally changes. */
  setOnTaskStateChanged?(
    cb: ((nativeId: string, snapshot: SessionTaskSnapshot) => void) | undefined,
  ): void;
  /** Returns true when this driver currently has a live managed turn running for `nativeId`. */
  hasActiveManagedTurn?(nativeId: string): boolean;
  /** Returns true when `nativeId` ended its turn waiting for a text reply to a native question (e.g. Agy `ask_question`). */
  hasPendingQuestion?(nativeId: string): boolean;
  /** Native queue backend methods (implemented by CodexDriver). */
  getSessionQueue?(nativeId: string): Promise<SessionQueueSnapshot>;
  enqueueSessionMessage?(
    nativeId: string,
    input: EnqueueSessionMessageInput,
  ): Promise<EnqueueSessionMessageResult>;
  updateSessionQueueItem?(
    nativeId: string,
    itemId: string,
    text: string,
  ): Promise<UpdateSessionQueueItemResult>;
  deleteSessionQueueItem?(
    nativeId: string,
    itemId: string,
  ): Promise<SessionQueueSnapshot>;
  reorderSessionQueue?(
    nativeId: string,
    itemIds: string[],
  ): Promise<SessionQueueSnapshot>;
  resumeSessionQueue?(
    nativeId: string,
    input?: ResumeSessionQueueInput,
  ): Promise<SessionQueueSnapshot>;
  clearSessionQueue?(nativeId: string): Promise<SessionQueueSnapshot>;
  externalReplyState?(
    nativeId: string,
    questionId?: string,
  ): Promise<ExternalReplyState>;
  /** A typed refusal guarantees no acceptance. Mark ambiguous writes as delivery_unconfirmed or uncertainDispatch. */
  sendExternalReply?(
    nativeId: string,
    state: string,
    text: string,
    clientRequestId: string,
    questionId?: string,
  ): Promise<string>;
  getExternalReplyStatus?(
    nativeId: string,
    input: ReplyLookup,
  ): Promise<ReplyStatus>;
  sendMessage?(
    nativeId: string,
    input: SendMessageInput,
  ): Promise<SendMessageResult>;
  createSession?(
    input: Omit<CreateSessionInput, "agentId" | "clientRequestId">,
  ): Promise<CreateSessionResult>;
  /** Optional hook to hydrate a session's cwd from live agent metadata before fork authorization. */
  hydrateSessionCwd?(nativeId: string): Promise<string | undefined>;
  forkSession?(
    nativeId: string,
    input: DriverForkSessionInput,
  ): Promise<UnifiedSession>;
  interruptTurn?(nativeId: string): Promise<void>;
  respondInteraction?(
    nativeId: string,
    requestId: string,
    reply: InteractionReply,
  ): Promise<void>;
  renameSession?(nativeId: string, title: string): Promise<UnifiedSession>;
  deleteSession?(
    nativeId: string,
    options?: DeleteSessionOptions,
  ): Promise<void>;
  /**
   * Returns selectable models, efforts, and permission modes for this agent
   * (optionally scoped to a specific session). Used by Podium session switchers
   * and future New Chat creation.
   */
  getConfigOptions?(nativeId?: string): Promise<SessionConfigOptions>;
  /**
   * Updates model, reasoning effort, and/or permission mode for a session.
   */
  updateSessionConfig?(
    nativeId: string,
    patch: UpdateSessionConfigInput,
  ): Promise<UnifiedSession>;
  /**
   * Hint that a viewer is actively watching this session so the driver can
   * keep a lightweight incremental tail on files outside the default hot
   * directory window (e.g. an older session opened from the sidebar).
   */
  watchSession?(nativeId: string): void;
  unwatchSession?(nativeId: string): void;
  /** Start background observation; active while at least one client or warm window needs it. */
  startWatching(
    onSession: (delta: SessionDelta) => void,
    onEvent: (nativeId: string, streamEvent: SessionStreamEvent) => void,
  ): void;
  /** Stop background file watching. Does not terminate active interactive runtimes. */
  stopWatching(): void;
  /** Terminate any managed/proxy runtimes on server shutdown. */
  dispose?(): void;
}
