export type AgentId = "codex" | "claude" | "copilot" | "antigravity";

export const MAX_SESSION_TITLE_LENGTH = 140;

export function normalizeSessionTitle(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

export function deriveForkTitle(
  sourceTitle: string | undefined,
  explicitTitle?: string,
): string {
  if (explicitTitle) {
    const normalized = normalizeSessionTitle(explicitTitle);
    if (normalized.length > 0) {
      return normalized.slice(0, MAX_SESSION_TITLE_LENGTH);
    }
  }
  const base = normalizeSessionTitle(sourceTitle ?? "") || "Untitled session";
  const suffix = " (fork)";
  const maxBaseLen = Math.max(1, MAX_SESSION_TITLE_LENGTH - suffix.length);
  const clipped =
    base.length > maxBaseLen ? base.slice(0, maxBaseLen).trimEnd() : base;
  return `${clipped || "Session"}${suffix}`;
}

export interface AgentCapabilities {
  discoverSessions: boolean;
  liveTail: boolean;
  sendMessage: boolean;
  queueMessage?: boolean;
  replyToExternalSession?: boolean;
  steerTurn: boolean;
  approveInteraction: boolean;
  interruptTurn: boolean;
  forkSession: boolean;
  renameSession: boolean;
  deleteSession?: boolean;
  configureSession: boolean;
  createSession: boolean;
}

export interface SessionConfigOption {
  value: string;
  label: string;
  description?: string;
  dangerous?: boolean;
  supportedEfforts?: string[];
  defaultEffort?: string;
}

export interface SessionConfig {
  model?: string;
  effort?: string;
  permissionMode?: string;
}

export type ModelChoice = Pick<SessionConfig, "model" | "effort">;
export type ModelPreferences = Partial<Record<AgentId, ModelChoice>>;

export interface SessionConfigOptions {
  models: SessionConfigOption[];
  efforts: SessionConfigOption[];
  permissionModes: SessionConfigOption[];
  current?: SessionConfig;
  editable: {
    model: boolean;
    effort: boolean;
    permissionMode: boolean;
  };
}

export interface UpdateSessionConfigInput {
  model?: string;
  effort?: string;
  permissionMode?: string;
}

export interface AgentInfo {
  id: AgentId;
  displayName: string;
  installed: boolean;
  cliAvailable?: boolean;
  connector?: { status: "absent" | "installed" | "repair"; connected: number };
  cliVersion?: string;
  storagePath?: string;
  storageReadable: boolean;
  storageMissing?: boolean;
  sessionCount: number;
  sessionCountCapped?: boolean;
  capabilities: AgentCapabilities;
  warnings: string[];
}

export type SessionControlMode = "discovered" | "attached" | "managed";

export type SessionStatus =
  "idle" | "running" | "waiting_approval" | "waiting_question" | "error";

export type SessionLockState = "available" | "busy";

export type InteractionKind =
  "command_approval" | "file_change_approval" | "user_input";

export type ApprovalAction = "accept" | "accept_session" | "decline" | "cancel";

export interface InteractionOption {
  id: string;
  label: string;
  description?: string;
}

export interface InteractionQuestion {
  id: string;
  header: string;
  question: string;
  options: InteractionOption[];
  multiSelect?: boolean;
  allowCustomAnswer?: boolean;
  isSecret?: boolean;
  optional?: boolean;
}

export interface PendingInteractionOrigin {
  taskId?: string;
  childSessionId?: string;
  label?: string;
}

export interface PendingInteraction {
  requestId: string;
  sessionId: string;
  turnId?: string;
  ts: string;
  kind: InteractionKind;
  title: string;
  detail?: string;
  command?: string;
  cwd?: string;
  reason?: string;
  sessionScopeSummary?: string;
  sessionScopeRules?: string[];
  actions?: ApprovalAction[];
  questions?: InteractionQuestion[];
  origin?: PendingInteractionOrigin;
}

export type InteractionOutcome =
  | "accepted"
  | "declined"
  | "cancelled"
  | "answered"
  | "resolved_elsewhere"
  | "expired";

export interface InteractionResolution {
  requestId: string;
  sessionId: string;
  outcome: InteractionOutcome;
}

export type SendMessageMode = "auto" | "start" | "steer" | "externalReply";

export interface SendMessageResult {
  action: "started" | "steered" | "submitted";
  receiptId?: string;
  turnId?: string;
}

export type QueueBackend = "native" | "host";

export type QueuedItemStatus = "queued" | "dispatching";

export type QueuePauseReason =
  | "turn_failed"
  | "interrupted"
  | "session_busy"
  | "dispatch_failed"
  | "restarted"
  | "delivery_uncertain"
  | "read_only_owner"
  | "native_resumes_on_load";

export interface QueuedMessageItem {
  id: string;
  text: string;
  status: QueuedItemStatus;
  createdAt?: string;
  updatedAt?: string;
  deliveryUncertain?: boolean;
  editable: boolean;
  attachmentSummary?: string;
}

export interface SessionQueueSnapshot {
  sessionId: string;
  backend: QueueBackend;
  generation: string;
  revision: number;
  items: QueuedMessageItem[];
  paused: boolean;
  pauseReason?: QueuePauseReason;
  lastError?: string;
  canResume: boolean;
  writable: boolean;
  canEnqueue: boolean;
  error?: string;
}

export interface EnqueueSessionMessageInput {
  text: string;
  clientRequestId?: string;
}

export interface EnqueueSessionMessageResult {
  item: QueuedMessageItem;
  queue: SessionQueueSnapshot;
  deduplicated?: boolean;
}

export interface UpdateSessionQueueItemResult {
  item: QueuedMessageItem;
  queue: SessionQueueSnapshot;
}

export interface ResumeSessionQueueInput {
  confirmUncertainHead?: boolean;
  expectedUncertainItemId?: string;
}

export interface CreateSessionInput {
  agentId: AgentId;
  cwd: string;
  text: string;
  config?: SessionConfig;
  clientRequestId?: string;
  endpointId?: string;
}

export interface CreateSessionResult {
  session: UnifiedSession;
  turnId?: string;
}

export interface ForkSessionInput {
  title?: string;
  clientRequestId?: string;
}

export interface ForkSessionResult {
  session: UnifiedSession;
  forkedFrom: string;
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

export type InteractionReply =
  | { kind: "approval"; decision: ApprovalAction }
  | { kind: "user_input"; answers: Record<string, string[]> }
  | { kind: "cancel" };

export interface SessionActivitySummary {
  backgroundRunning: number;
  subagentsRunning: number;
  unknown: number;
  evidence: "runtime" | "transcript";
}

export type SessionTaskKind = "shell" | "subagent" | "timer";

export const SAFE_TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;

export type SessionTaskState =
  "running" | "idle" | "completed" | "failed" | "cancelled" | "unknown";

export type SessionTaskStateEvidence = "runtime" | "transcript" | "inferred";

export interface ToolTaskRef {
  taskId: string;
  kind: SessionTaskKind;
  openTranscript?: boolean;
  childSessionId?: string;
}

export interface SessionTaskUsage {
  toolCalls?: number;
  tokens?: number;
}

export interface SessionTaskCapabilities {
  stop: boolean;
  readOutput: boolean;
  openTranscript: boolean;
}

export interface SessionTask {
  id: string;
  kind: SessionTaskKind;
  nativeTaskId: string;
  label: string;
  detail?: string;
  resultSummary?: string;
  originCallId?: string;
  childSessionId?: string;
  activeChildTurnId?: string;
  state: SessionTaskState;
  stateEvidence: SessionTaskStateEvidence;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  exitCode?: number;
  usage?: SessionTaskUsage;
  pendingInteractionIds?: string[];
  capabilities: SessionTaskCapabilities;
}

export interface SessionTaskSnapshot {
  sessionId: string;
  generation: string;
  revision: number;
  counts: SessionActivitySummary;
  tasks: SessionTask[];
  truncatedActive?: number;
  truncatedUnknown?: number;
  truncatedFinished?: number;
}

export interface TaskOutputResult {
  content: string;
  truncated: boolean;
  totalBytes: number;
}

export interface StopTaskInput {
  ownerNodeId: string;
  generation: string;
  revision: number;
  expectedTurnId?: string;
}

export interface StopTaskResult {
  stopped: boolean;
  action: "stopped" | "interrupted";
}

export type AgentNoticeOrigin = "background_task" | "subagent" | "system";

export interface SessionLineage {
  parentSessionId?: string;
  relation: "subagent";
  taskId?: string;
  spawnCallId?: string;
  label?: string;
  agentPath?: string;
  depth?: number;
}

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

export interface UnifiedSession {
  id: string;
  agentId: AgentId;
  nativeId: string;
  title: string;
  cwd: string;
  source: string;
  controlMode: SessionControlMode;
  status: SessionStatus;
  capabilities: AgentCapabilities;
  config?: SessionConfig;
  activeTurnId?: string;
  /** Opaque marker for comparing the owner and turn across offer renewals. */
  externalReplyContext?: string;
  externalReplyToken?: string;
  /** Selected detail only. Retry the external check without attempting a managed resume. */
  externalReplyBlockedReason?: string;
  /** Selected detail only. Keep the host-formatted transcript age separate from the live announcement. */
  externalReplyUpdateAge?: string;
  lockState?: SessionLockState;
  lockReason?: string;
  lastError?: string;
  forkedFrom?: string;
  lineage?: SessionLineage;
  pendingInteractions?: PendingInteraction[];
  activity?: SessionActivitySummary;
  /** Native prompt visible in a transcript. Never a control request ID. */
  observedRequestId?: string;
  /** Concurrent approval prompts beyond the first, for alert deduplication only. */
  additionalApprovalIds?: string[];
  endpointId?: string;
  endpointName?: string;
  createdAt: string;
  updatedAt: string;
}

export type ToolKind =
  | "command"
  | "file_read"
  | "file_edit"
  | "search"
  | "web"
  | "mcp"
  | "subagent"
  | "other";

export type AssistantMessagePhase = "commentary" | "final";

export interface TurnCompletion {
  outcome: "completed" | "failed" | "interrupted";
  durationMs?: number;
}

export interface TurnAnchor {
  id: string;
  seq: number;
}

export interface TurnOutcome {
  generation: string;
  opener: TurnAnchor;
  content?: TurnAnchor;
  phase: "reconciling" | "confirmed";
  completion: TurnCompletion;
  reason?: string;
}

export type UnifiedEvent =
  | {
      seq: number;
      ts: string;
      turnId?: string;
      type: "user_message";
      clientId?: string;
      id: string;
      text: string;
    }
  | {
      seq: number;
      ts: string;
      turnId?: string;
      type: "assistant_text";
      id: string;
      text: string;
      phase?: AssistantMessagePhase;
      delta?: boolean;
    }
  | {
      seq: number;
      ts: string;
      turnId?: string;
      type: "assistant_thinking";
      id: string;
      text: string;
      delta?: boolean;
    }
  | {
      seq: number;
      ts: string;
      turnId?: string;
      type: "tool_call";
      callId: string;
      name: string;
      kind: ToolKind;
      summary?: string;
      input?: unknown;
      meta?: Record<string, unknown>;
      task?: ToolTaskRef;
      status: "running" | "done" | "error";
    }
  | {
      seq: number;
      ts: string;
      turnId?: string;
      type: "tool_result";
      backgrounded?: boolean;
      task?: ToolTaskRef;
      callId: string;
      output: string;
      questionAnswers?: Record<string, string>;
      approval?: {
        decision: "accepted" | "declined" | "cancelled";
        byPolicy?: boolean;
      };
      isError?: boolean;
      exitCode?: number;
    }
  | {
      seq: number;
      ts: string;
      turnId?: string;
      type: "turn_status";
      sessionEnded?: boolean;
      completion?: TurnCompletion;
      status: SessionStatus;
      aborted?: boolean;
      error?: string;
    }
  | {
      seq: number;
      ts: string;
      turnId?: string;
      type: "agent_notice";
      id: string;
      origin: AgentNoticeOrigin;
      taskId?: string;
      status?: SessionTaskState;
      label?: string;
      text: string;
      opensTurn?: boolean;
    };

export function isTurnOpener(
  event: UnifiedEvent,
): event is Extract<UnifiedEvent, { type: "user_message" | "agent_notice" }> {
  return (
    event.type === "user_message" ||
    (event.type === "agent_notice" && event.opensTurn === true)
  );
}

export function isPassiveAgentNotice(
  event: UnifiedEvent,
): event is Extract<UnifiedEvent, { type: "agent_notice" }> {
  return event.type === "agent_notice" && event.opensTurn !== true;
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

export interface SessionDelta {
  type: "session_upsert" | "session_removed";
  session?: UnifiedSession;
  sessionId: string;
  reason?: string;
  deleted?: true;
}

export interface AuthStatus {
  authRequired: boolean;
  authenticated: boolean;
  adminKeyConfigured: boolean;
}

export type ConnectionState = "connected" | "reconnecting" | "offline";

export type ClaudeHookState =
  | "not_installed"
  | "installed"
  | "port_mismatch"
  | "secret_mismatch"
  | "secret_locked"
  | "invalid_settings"
  | "unsupported";

export interface ClaudeHookStatus {
  installed: boolean;
  state: ClaudeHookState;
  settingsPath: string;
  configuredUrl?: string;
  expectedUrl: string;
  warning?: string;
}

export interface PodiumSettings {
  serverInstanceId: string;
  version: number;
  awayMode: boolean;
  awayModeEffective: boolean;
  activeClients: number;
  pushResponderActive?: boolean;
  peerResponderActive?: boolean;
  claudeHook: ClaudeHookStatus;
}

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

export interface PodiumNodeInfo {
  nodeId: string;
  hostname: string;
  version: string;
  platform: string;
  pathSeparator: "/" | "\\";
  protocolVersion: number;
  authRequired: boolean;
  features?: string[];
}

export type EndpointStatus =
  | "connecting"
  | "connected"
  | "unreachable"
  | "auth_error"
  | "secret_locked"
  | "node_mismatch"
  | "auth_required_unconfirmed"
  | "disabled"
  | "federation_unavailable";

export interface EndpointPublicView {
  privateTunnel?: boolean;
  id: string;
  name: string;
  baseUrl: string;
  enabled: boolean;
  hasApiKey: boolean;
  status: EndpointStatus;
  lastError?: string;
  lastErrorCode?: string;
  latencyMs?: number;
  nodeId?: string;
  hostname?: string;
  version?: string;
  platform?: string;
  pathSeparator?: "/" | "\\";
  features?: string[];
  pendingVerification?: boolean;
  replacedEndpointId?: string;
  createdAt: string;
  updatedAt: string;
}

export type TunnelAuthProvider = "github";

export interface DiscoveredDevTunnel {
  origin: string;
  port: number;
  cluster: string;
  tunnelId: string;
  provider: TunnelAuthProvider;
  alreadyPairedName?: string;
  matchesDefaultPort: boolean;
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

export interface EndpointsListResponse {
  local: PodiumNodeInfo;
  endpoints: EndpointPublicView[];
  federationAllowed: boolean;
  federationReason?: "admin_key_required";
}

export type EndpointTestResult =
  | {
      ok: true;
      node: PodiumNodeInfo;
      latencyMs: number;
      unauthenticatedRemoteWarning?: boolean;
    }
  | {
      ok: false;
      code: string;
      message: string;
      latencyMs?: number;
      awaitingSignIn?: boolean;
    };

export interface NotificationPreferences {
  approval: boolean;
  error: boolean;
  turnComplete: boolean;
  muted: boolean;
}

export interface PushSubscriptionPublicView {
  id: string;
  label: string;
  endpointHost: string;
  registeredOrigin?: string;
  preferences: NotificationPreferences;
  reauthRequired: boolean;
  watcherEligible?: boolean;
  createdAt: string;
  updatedAt: string;
  lastAcceptedAt?: string;
  lastErrorAt?: string;
  lastErrorCode?: string;
  consecutiveFailures: number;
}

export interface NotificationsConfigResponse {
  notificationsAllowed: boolean;
  notificationsReason?: "admin_key_required";
  vapidPublicKey: string | null;
  vapidReady: boolean;
  secretLocked?: boolean;
  secretCorrupt?: boolean;
  authRequired: boolean;
  subscriptions: PushSubscriptionPublicView[];
}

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

export type PushTestResult =
  | {
      ok: true;
      status: number;
      latencyMs: number;
    }
  | {
      ok: false;
      code: string;
      message: string;
      removed?: boolean;
    };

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

export interface EndpointStatusEvent {
  privateTunnel?: boolean;
  hasApiKey?: boolean;
  pendingVerification?: boolean;
  endpointId: string;
  status: EndpointStatus;
  latencyMs?: number;
  lastError?: string;
  lastErrorCode?: string;
  node?: Partial<PodiumNodeInfo>;
}

export interface EndpointSessionsSyncEvent {
  stale?: boolean;
  liveRequestKeys?: string[];
  bufferedDeletedIds?: string[];
  endpointId: string;
  generation: number;
  sessions: UnifiedSession[];
}

export interface EndpointRemovedEvent {
  endpointId: string;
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
