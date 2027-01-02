import type {
  AgentId,
  EndpointStatus,
  SessionDelta,
  StoredEndpointRecord,
  UnifiedSession,
} from "../../agents/types";
import type { TunnelTicket } from "./devTunnelAccess";

export interface EndpointRuntimeState {
  record: StoredEndpointRecord;
  generation: number;
  syncVersion: number;
  /** Incremented only when the upstream global SSE stream opens (actual recovery). */
  sseOpenEpoch: number;
  status: EndpointStatus;
  lastError?: string;
  lastErrorCode?: string;
  latencyMs?: number;
  verifiedNodeId?: string;
  verifiedTicket?: TunnelTicket;
  verifiedBaseUrl?: string;
  version?: string;
  sessionsCache: UnifiedSession[];
  syncedAt?: number;
  inFlightSessionsRefresh?: Promise<UnifiedSession[]>;
  /** Bounded opt-in cache for `includeSubagents=1` peer listings (kept strictly separate from parent-only `sessionsCache`). */
  subagentSessionsCache?: {
    sessions: UnifiedSession[];
    fetchedAt: number;
    agentId?: AgentId;
    limit: number;
  };
  inFlightSubagentSessionsRefresh?: {
    key: string;
    promise: Promise<UnifiedSession[]>;
  };
  sseAbort?: AbortController;
  reconnectTimer?: NodeJS.Timeout;
  /** Backed-off HTTP recovery timer when a foreground read failed while global SSE stayed open. */
  liveReadRecoveryTimer?: NodeJS.Timeout;
  liveReadRecoveryAttempt: number;
  reconnectAttempt: number;
  lastWakeAttemptAt?: number;
  sseConnected: boolean;
  syncingSnapshot: boolean;
  syncBuffer: Array<{ delta: SessionDelta; bytes: number }>;
  syncBufferBytes: number;
  /** Confirmed federated deletions that occurred while an upstream snapshot GET was in flight. */
  syncDeletedIds: Set<string>;
  activeSessionStreams: number;
  sessionStreamControllers: Set<AbortController>;
  /** Active Global SSE connection ID paired with the remote peer's `peerResponders` registry. */
  sseConnectionId?: string;
  /** Last responder value confirmed on the current Global SSE connection. */
  sentResponder?: boolean;
  /** True when the remote peer returned 501/404 for `PUT /api/v1/podium/peer-responder` on this SSE connection. */
  responderPutUnsupported?: boolean;
  /** Serialized in-flight responder sync promise for the current SSE connection. */
  responderSyncInFlight?: Promise<unknown>;
  /** Retry timer for transient responder PUT failures while SSE stays open. */
  responderRetryTimer?: NodeJS.Timeout;
  responderRetryAttempt: number;
}

export interface CreateEndpointRuntimeOptions {
  status?: EndpointStatus;
  latencyMs?: number;
  verifiedNodeId?: string;
  verifiedBaseUrl?: string;
  verifiedTicket?: TunnelTicket;
  version?: string;
}

/**
 * Single factory for initializing `EndpointRuntimeState` across stored-endpoint
 * hydration, creation, replacement, and fleet import so counters, caches, and
 * sets never drift between call sites.
 */
export function createEndpointRuntime(
  record: StoredEndpointRecord,
  options?: CreateEndpointRuntimeOptions,
): EndpointRuntimeState {
  const status =
    options?.status ?? (record.enabled ? "connecting" : "disabled");
  return {
    record,
    generation: 1,
    syncVersion: 0,
    sseOpenEpoch: 0,
    status,
    ...(options?.latencyMs !== undefined
      ? { latencyMs: options.latencyMs }
      : {}),
    ...(options?.verifiedNodeId !== undefined
      ? { verifiedNodeId: options.verifiedNodeId }
      : {}),
    ...(options?.verifiedBaseUrl !== undefined
      ? { verifiedBaseUrl: options.verifiedBaseUrl }
      : {}),
    ...(options?.verifiedTicket !== undefined
      ? { verifiedTicket: options.verifiedTicket }
      : {}),
    ...(options?.version !== undefined ? { version: options.version } : {}),
    sessionsCache: [],
    liveReadRecoveryAttempt: 0,
    reconnectAttempt: 0,
    sseConnected: false,
    syncingSnapshot: false,
    syncBuffer: [],
    syncBufferBytes: 0,
    syncDeletedIds: new Set(),
    activeSessionStreams: 0,
    sessionStreamControllers: new Set(),
    responderRetryAttempt: 0,
  };
}
