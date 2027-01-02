import type {
  AgentId,
  CreateSessionInput as BackendCreateSessionInput,
  EndpointStatusEvent as BackendEndpointStatusEvent,
  EndpointTestResult as BackendEndpointTestResult,
  EndpointsListResponse as BackendEndpointsListResponse,
  PodiumNodeInfo as BackendPodiumNodeInfo,
  StopTaskInput as BackendStopTaskInput,
  DiscoveredDevTunnel,
  NotificationPreferences,
  PodiumSettings,
  SessionConfig,
  TunnelAuthProvider,
  UnifiedSession,
} from "../../src/agents/types";

export {
  MAX_SESSION_TITLE_LENGTH,
  SAFE_TASK_ID_PATTERN,
  deriveForkTitle,
  isConfirmedSubagentSession,
  isPassiveAgentNotice,
  isTurnOpener,
  normalizeSessionTitle,
} from "../../src/agents/sessionSemantics";

export type { TurnOpenerEvent } from "../../src/agents/sessionSemantics";

export type {
  AgentCapabilities,
  AgentId,
  AgentInfo,
  AgentNoticeOrigin,
  ApprovalAction,
  AssistantMessagePhase,
  ClaudeHookState,
  ClaudeHookStatus,
  CreateSessionResult,
  DiscoveredDevTunnel,
  EndpointPublicView,
  EndpointRemovedEvent,
  EndpointStatus,
  EnqueueSessionMessageInput,
  EnqueueSessionMessageResult,
  ForkSessionInput,
  ForkSessionResult,
  InteractionKind,
  InteractionOption,
  InteractionOutcome,
  InteractionQuestion,
  InteractionReply,
  InteractionResolution,
  NotificationPreferences,
  NotificationsConfigResponse,
  PendingInteraction,
  PendingInteractionOrigin,
  PodiumSettings,
  PushSubscriptionPublicView,
  PushTestResult,
  QueueBackend,
  QueuePauseReason,
  QueuedItemStatus,
  QueuedMessageItem,
  ResumeSessionQueueInput,
  SendMessageMode,
  SendMessageResult,
  SessionActivitySummary,
  SessionConfig,
  SessionConfigOption,
  SessionConfigOptions,
  SessionControlMode,
  SessionDelta,
  SessionLineage,
  SessionLockState,
  SessionQueueSnapshot,
  SessionStatus,
  SessionTask,
  SessionTaskCapabilities,
  SessionTaskKind,
  SessionTaskSnapshot,
  SessionTaskState,
  SessionTaskStateEvidence,
  SessionTaskUsage,
  StopTaskResult,
  TaskOutputResult,
  ToolKind,
  ToolTaskRef,
  TunnelAuthProvider,
  TurnAnchor,
  TurnCompletion,
  TurnOutcome,
  UnifiedEvent,
  UnifiedSession,
  UpdateSessionConfigInput,
  UpdateSessionQueueItemResult,
} from "../../src/agents/types";

export type ModelChoice = Pick<SessionConfig, "model" | "effort">;
export type ModelPreferences = Partial<Record<AgentId, ModelChoice>>;

/** Browser wire DTO for session creation (omits host-only `cwdIdentity`, adds optional remote `endpointId`). */
export interface CreateSessionInput extends Omit<
  BackendCreateSessionInput,
  "cwdIdentity"
> {
  endpointId?: string;
}

export interface WorkspaceSuggestion {
  path: string;
  name: string;
  source: "vscode" | "recent";
  lastUsedAt?: string;
}

export interface PodiumWorkspacesResponse {
  vscodeWorkspaces: WorkspaceSuggestion[];
  recentWorkspaces: WorkspaceSuggestion[];
  homeDir: string | null;
  allowOutsideWorkspaceAccess: boolean;
}

export interface PodiumDirectoryEntry {
  name: string;
  path: string;
}

export interface PodiumDirectoriesResponse {
  path: string;
  parent: string | null;
  directories: PodiumDirectoryEntry[];
  truncated?: boolean;
}

/** Browser wire DTO for stopping a task (requires `ownerNodeId` for stale-owner protection). */
export interface StopTaskInput extends BackendStopTaskInput {
  ownerNodeId: string;
}

export function hasActiveManagedBackgroundWork(
  session: UnifiedSession | undefined,
): boolean {
  if (!session) return false;
  const runtimeTasks =
    session.activity?.evidence === "runtime" &&
    session.activity.backgroundRunning + session.activity.subagentsRunning > 0;
  const childPending = Boolean(
    session.pendingInteractions?.some((p) => Boolean(p.origin)),
  );
  return runtimeTasks || childPending;
}

export interface AuthStatus {
  authRequired: boolean;
  authenticated: boolean;
  adminKeyConfigured: boolean;
}

export type ConnectionState = "connected" | "reconnecting" | "offline";

export interface FleetAwayHookTarget {
  endpointId: string;
  ownerNodeId: string;
  allowPortRepair?: boolean;
}

export interface FleetAwayModeHostResult {
  endpointId: string;
  name: string;
  nodeId?: string;
  ok: boolean;
  skipped?: boolean;
  settings?: PodiumSettings;
  hookInstalled?: boolean;
  hookNeedsInstall?: boolean;
  upgradeRequired?: boolean;
  pendingResponder?: boolean;
  outcomeUnknown?: boolean;
  code?: string;
  message?: string;
}

export interface FleetAwayModeResponse {
  awayMode: boolean;
  results: FleetAwayModeHostResult[];
}

export interface FleetManifestEndpoint {
  name: string;
  baseUrl: string;
  nodeId?: string;
  enabled?: boolean;
  privateTunnelId?: string;
  privateTunnelProvider?: TunnelAuthProvider;
}

export interface FleetManifest {
  format: "agent-maestro-fleet-manifest";
  version: 1;
  exportedAt: string;
  sourceNode?: {
    nodeId: string;
    name: string;
    baseUrl?: string;
    privateTunnelId?: string;
    privateTunnelProvider?: TunnelAuthProvider;
  };
  endpoints: FleetManifestEndpoint[];
}

export type FleetImportItemOutcome =
  | "imported"
  | "imported_needs_key"
  | "skipped_self"
  | "skipped_duplicate"
  | "skipped_no_url"
  | "failed";

export interface FleetImportItemReport {
  name: string;
  baseUrl: string;
  nodeId?: string;
  endpointId?: string;
  outcome: FleetImportItemOutcome;
  pendingVerification?: boolean;
  message?: string;
}

export interface ImportFleetResult {
  importedCount: number;
  needsKeyCount: number;
  skippedSelfCount: number;
  skippedDuplicateCount: number;
  failedCount: number;
  items: FleetImportItemReport[];
}

/** Browser-safe `PodiumNodeInfo` (uses `string` instead of Node-only `NodeJS.Platform`). */
export interface PodiumNodeInfo extends Omit<
  BackendPodiumNodeInfo,
  "platform"
> {
  platform: string;
}

export interface DiscoverDevTunnelsResponse {
  tunnels: DiscoveredDevTunnel[];
}

export interface TestSavedEndpointInput {
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  reconnectPrivateTunnel?: boolean;
  dryRun?: boolean;
}

export interface EndpointsListResponse extends Omit<
  BackendEndpointsListResponse,
  "local"
> {
  local: PodiumNodeInfo;
}

export type EndpointTestResult =
  | (Omit<Extract<BackendEndpointTestResult, { ok: true }>, "node"> & {
      node: PodiumNodeInfo;
    })
  | Extract<BackendEndpointTestResult, { ok: false }>;

export interface UpsertPushSubscriptionInput {
  endpoint: string;
  previousEndpoint?: string;
  replaceOnly?: boolean;
  keys: {
    p256dh: string;
    auth: string;
  };
  label?: string;
  preferences?: Partial<NotificationPreferences>;
}

export interface CreateEndpointInput {
  name: string;
  baseUrl: string;
  apiKey?: string;
  enabled?: boolean;
  allowUnauthenticatedRemote?: boolean;
}

export interface UpdateEndpointInput {
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  enabled?: boolean;
  allowUnauthenticatedRemote?: boolean;
  reconnectPrivateTunnel?: boolean;
}

export interface EndpointStatusEvent extends Omit<
  BackendEndpointStatusEvent,
  "node"
> {
  node?: Partial<PodiumNodeInfo>;
}

/** Public browser SSE payload for `endpoint_sessions_sync` (internal server replay flags stripped, `stale` added). */
export interface EndpointSessionsSyncEvent {
  stale?: boolean;
  liveRequestKeys?: string[];
  bufferedDeletedIds?: string[];
  endpointId: string;
  generation: number;
  sessions: UnifiedSession[];
}

export interface PeerStreamErrorEvent {
  sessionId: string;
  endpointId: string;
  code: string;
  message: string;
}

export function getSessionEndpointId(
  session: Pick<UnifiedSession, "id" | "endpointId"> | null | undefined,
): string {
  if (!session) {
    return "local";
  }
  if (session.endpointId && session.endpointId !== "local") {
    return session.endpointId;
  }
  return getEndpointIdFromSessionId(session.id);
}

export function getEndpointIdFromSessionId(id: string | null): string {
  if (!id?.startsWith("ep:")) return "local";
  const end = id.indexOf(":", 3);
  return end > 3 ? id.slice(3, end) : "local";
}

export function isRemoteSession(
  session: Pick<UnifiedSession, "id" | "endpointId"> | null | undefined,
): boolean {
  return getSessionEndpointId(session) !== "local";
}
