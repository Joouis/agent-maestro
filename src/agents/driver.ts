import type {
  AgentId,
  AgentInfo,
  InteractionReply,
  PendingInteraction,
  SendMessageInput,
  SendMessageResult,
  SessionDelta,
  SessionStreamEvent,
  UnifiedEvent,
  UnifiedSession,
} from "./types";

export interface ProbeOptions {
  /** Bypass short-lived CLI version caches (used by explicit Environment Doctor Re-check). */
  refresh?: boolean;
}

export interface AgentDriver {
  readonly id: AgentId;
  probe(options?: ProbeOptions): Promise<AgentInfo>;
  listSessions(limit?: number): Promise<UnifiedSession[]>;
  getSession(nativeId: string): Promise<UnifiedSession | undefined>;
  getEvents(nativeId: string, afterSeq?: number): Promise<UnifiedEvent[]>;
  getPendingInteractions?(nativeId: string): PendingInteraction[];
  /** Returns true while the driver holds any pending interactions that require watchers to stay active. */
  hasPendingInteractions?(): boolean;
  /** Optional hook invoked when pending interactions settle so SessionHub can wind down idle watchers. */
  setOnPendingInteractionsChanged?(cb: (() => void) | undefined): void;
  sendMessage?(
    nativeId: string,
    input: SendMessageInput,
  ): Promise<SendMessageResult>;
  interruptTurn?(nativeId: string): Promise<void>;
  respondInteraction?(
    nativeId: string,
    requestId: string,
    reply: InteractionReply,
  ): Promise<void>;
  renameSession?(nativeId: string, title: string): Promise<UnifiedSession>;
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
