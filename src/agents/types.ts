export const AGENT_IDS = ["codex", "claude", "copilot", "antigravity"] as const;
export type AgentId = (typeof AGENT_IDS)[number];

export const MAX_SESSION_TITLE_LENGTH = 140;

export function normalizeSessionTitle(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

export interface AgentCapabilities {
  discoverSessions: boolean;
  liveTail: boolean;
  sendMessage: boolean;
  replyToExternalSession?: boolean;
  steerTurn: boolean;
  queueMessage?: boolean;
  approveInteraction: boolean;
  interruptTurn: boolean;
  forkSession: boolean;
  renameSession: boolean;
  configureSession: boolean;
  createSession: boolean;
  deleteSession?: boolean;
}

export interface SessionConfigOption {
  value: string;
  label: string;
  description?: string;
  /** Marks elevated-risk permission modes (e.g. bypassPermissions, Allow All, Full Access). */
  dangerous?: boolean;
  /** Supported effort values when this option represents a model. */
  supportedEfforts?: string[];
  /** Default effort value advertised for this model (if any). */
  defaultEffort?: string;
}

export interface SessionConfig {
  model?: string;
  effort?: string;
  permissionMode?: string;
}

export interface SessionConfigOptions {
  models: SessionConfigOption[];
  efforts: SessionConfigOption[];
  permissionModes: SessionConfigOption[];
  /**
   * Optional per-agent current values discovered during catalog/runtime probing
   * (used to pre-populate selectors when disk metadata omits a field).
   */
  current?: SessionConfig;
  /**
   * Whether the driver can change each dimension right now.
   */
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
  /** True when the agent's session storage directory does not exist yet (`ENOENT`). */
  storageMissing?: boolean;
  sessionCount: number;
  /** True when `sessionCount` hit the driver's probe scan cap (display as `N+`). */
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
  /** Globally unique across child processes/threads (e.g. `${nativeId}:${connSeq}:${rpcId}`). */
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
  /** Human-readable summary of the session-scoped rule applied when `accept_session` is chosen. */
  sessionScopeSummary?: string;
  /** Full list of human-readable session-scoped permission updates applied by `accept_session`. */
  sessionScopeRules?: string[];
  actions?: ApprovalAction[];
  questions?: InteractionQuestion[];
  /** Present when this interaction originated from a subagent/child thread and bubbled up to the parent session. */
  origin?: PendingInteractionOrigin;
}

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

export interface SendMessageInput {
  text: string;
  /** Default "auto": steer if a turn is currently running, otherwise start a new turn. */
  mode?: SendMessageMode;
  expectedTurnId?: string;
  externalReplyToken?: string;
  clientRequestId?: string;
}

export interface ReplyLookup {
  clientRequestId: string;
  text: string;
}

export type ReplyStatus =
  | "pending"
  | "submitted"
  | "queued"
  | "delivered"
  | "edited"
  | "rejected"
  | "unknown";

export interface SendMessageResult {
  action: "started" | "steered" | "submitted";
  receiptId?: string;
  turnId?: string;
}

export interface AuthorizedCwdIdentity {
  canonicalPath: string;
  dev: bigint;
  ino: bigint;
}

export interface CreateSessionInput {
  agentId: AgentId;
  /** Canonical absolute path to an existing local directory (validated before driver call). */
  cwd: string;
  /** Optional OS filesystem identity captured at authorization time for spawn-time re-verification. */
  cwdIdentity?: AuthorizedCwdIdentity;
  /** Initial user prompt text (non-empty after trim). */
  text: string;
  /** Optional initial configuration overrides applied before turn 1 starts. */
  config?: SessionConfig;
  /** Optional client-generated token for idempotent retry deduplication. */
  clientRequestId?: string;
}

export interface CreateSessionResult {
  session: UnifiedSession;
  turnId?: string;
}

export interface ForkSessionInput {
  /** Optional custom title for the forked session (normalized via `normalizeSessionTitle`). */
  title?: string;
  /** Optional client-generated token matching `CLIENT_REQUEST_ID_PATTERN` for idempotent retry deduplication. */
  clientRequestId?: string;
}

export interface ForkSessionResult {
  session: UnifiedSession;
  /** Canonical session ID of the source session (`${agentId}:${nativeId}`). */
  forkedFrom: string;
}

export interface DriverForkSessionInput {
  /** Normalized optional title (if omitted, driver derives `<sourceTitle> (fork)`). */
  title?: string;
  /** Verified canonical local working directory path from route authorization. */
  canonicalCwd: string;
  /** Required OS filesystem identity captured at authorization time for spawn-time re-verification. */
  cwdIdentity: AuthorizedCwdIdentity;
}

export type InteractionReply =
  | { kind: "approval"; decision: ApprovalAction }
  | { kind: "user_input"; answers: Record<string, string[]> }
  | { kind: "cancel" };

export type AgentControlErrorCode =
  | "session_not_found"
  | "task_not_found"
  | "task_conflict"
  | "unsupported"
  | "invalid_cwd"
  | "workspace_forbidden"
  | "idempotency_conflict"
  | "session_busy"
  | "background_tasks_running"
  | "delivery_unconfirmed"
  | "turn_in_progress"
  | "interaction_not_found"
  | "turn_not_running"
  | "queue_item_not_found"
  | "queue_conflict"
  | "port_mismatch"
  | "runtime_unavailable"
  | "endpoint_outcome_unknown";

export interface AgentControlErrorOptions {
  /**
   * True when a post-dispatch RPC timeout or unexpected transport close leaves
   * turn-1 execution state uncertain (used by SessionHub idempotency tracking
   * to return 409 idempotency_conflict instead of blindly re-running turn 1).
   */
  uncertainDispatch?: boolean;
  /** Known session ID (`${agentId}:${nativeId}`) when an uncertain error occurred post-init. */
  sessionId?: string;
  /**
   * True when a destructive operation (e.g. `deleteSession`) already began
   * tearing down an idle managed runtime before failing, so SessionHub should
   * run a best-effort recovery `getSession` upsert rather than skipping it.
   */
  runtimeReleased?: boolean;
}

export class AgentControlError extends Error {
  readonly code: AgentControlErrorCode;
  readonly uncertainDispatch?: boolean;
  readonly sessionId?: string;
  readonly runtimeReleased?: boolean;

  constructor(
    code: AgentControlErrorCode,
    message: string,
    options?: AgentControlErrorOptions,
  ) {
    super(message);
    this.name = "AgentControlError";
    this.code = code;
    this.uncertainDispatch = options?.uncertainDispatch;
    this.sessionId = options?.sessionId;
    this.runtimeReleased = options?.runtimeReleased;
  }
}

export interface SessionActivitySummary {
  /** Runtime-confirmed running background shells/timers. */
  backgroundRunning: number;
  /** Runtime-confirmed running subagents. */
  subagentsRunning: number;
  /** Tasks started with no recorded completion and no runtime liveness proof. */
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
  /** Opaque URL-safe ID matching `SAFE_TASK_ID_PATTERN` (never contains `/` or `:`). */
  id: string;
  kind: SessionTaskKind;
  /** Host-internal native identifier (e.g. Codex `itemId`, Claude `b6rhac7i7`, Agy `task-72`, Copilot `shellId` / `agentId`). */
  nativeTaskId: string;
  /** Concise bounded display title (<= 160 chars). */
  label: string;
  /** Optional bounded secondary line (<= 240 chars: command, model, agentPath, live activity snippet). */
  detail?: string;
  /** Optional bounded Markdown/plain-text completion summary preview (<= 2000 chars). */
  resultSummary?: string;
  /** Launching `tool_call.callId` in the parent transcript. */
  originCallId?: string;
  /** Native child session ID ONLY for agents with real native child sessions (`codex:<id>`, `antigravity:<id>`). */
  childSessionId?: string;
  /** Current child turn ID when a managed child thread supports turn-scoped interruption. */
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
  /** Agent-qualified session ID (`${agentId}:${nativeId}`, rewritten on peer federation). */
  sessionId: string;
  /** Independent task-projection generation (runtime tasks can outlive a transcript tail reset). */
  generation: string;
  /** Monotonic per-session revision within `generation`. */
  revision: number;
  /** Authoritative unclipped counts across all projected tasks (independent of array trimming). */
  counts: SessionActivitySummary;
  /** Priority-ordered tasks bounded to fit within the 64 KiB serialized cap. */
  tasks: SessionTask[];
  /** Count of older runtime-active tasks omitted due to the 64 KiB cap (including any trimmed waiting tasks). */
  truncatedActive?: number;
  /** Count of older `unknown` tasks omitted. */
  truncatedUnknown?: number;
  /** Count of older finished tasks omitted. */
  truncatedFinished?: number;
}

export interface ReadTaskOutputOptions {
  /** Requested UTF-8 tail size in bytes (default 64 KiB, hard max 256 KiB). */
  tailBytes?: number;
}

export interface TaskOutputResult {
  content: string;
  truncated: boolean;
  totalBytes: number;
}

export interface StopTaskInput {
  generation: string;
  revision: number;
  expectedTurnId?: string;
}

export interface StopTaskResult {
  stopped: boolean;
  action: "stopped" | "interrupted";
}

export type AgentNoticeOrigin = "background_task" | "subagent" | "system";

export interface DeleteSessionOptions {
  /** User explicitly confirmed stopping active managed background work before deleting. */
  confirmBackgroundStop?: boolean;
}

export interface SessionLineage {
  /** Canonical parent session ID (`${agentId}:${parentNativeId}`) when resolved; rewritten on peer federation. */
  parentSessionId?: string;
  relation: "subagent";
  /** Canonical URL-safe task ID matching `SAFE_TASK_ID_PATTERN` for opening this child under its parent. */
  taskId?: string;
  spawnCallId?: string;
  label?: string;
  agentPath?: string;
  depth?: number;
}

export interface UnifiedSession {
  /** Globally unique within AM: `${agentId}:${nativeId}` */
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
  /** Most recent terminal runtime error (e.g. turn-1 prompt rejection or session_id mismatch), cleared on next turn start. */
  lastError?: string;
  /** Canonical session ID (`${agentId}:${nativeId}`) this session was forked from, when applicable. */
  forkedFrom?: string;
  /** Read-only subagent lineage metadata when this session is a native child subagent. */
  lineage?: SessionLineage;
  /** Background task & subagent activity summary (runtime-confirmed counts in Phase 0b). */
  activity?: SessionActivitySummary;
  pendingInteractions?: PendingInteraction[];
  /** Native prompt visible in a transcript. Never a control request ID. */
  observedRequestId?: string;
  /** Concurrent approval prompts beyond the first, for alert deduplication only. */
  additionalApprovalIds?: string[];
  /** Owning endpoint identifier ("local" or remote endpoint ID). */
  endpointId?: string;
  /** Human-readable owning endpoint label (set for remote federated sessions). */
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
      /** True ONLY when a completion woke an idle session into an autonomous follow-up turn. */
      opensTurn?: boolean;
    };

export interface SessionDelta {
  type: "session_upsert" | "session_removed";
  session?: UnifiedSession;
  sessionId: string;
  /** Optional human-readable reason when a fileless session is removed after a terminal failure. */
  reason?: string;
  /** True when the session was explicitly deleted by the user (disables startup-failure recovery in other tabs). */
  deleted?: true;
}

export type TurnFinishOutcome = "completed" | "failed" | "interrupted";

export interface TurnFinishedEvent {
  nativeId: string;
  outcome: TurnFinishOutcome;
  reason?: string;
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
  /** True when Host-side dispatch did not confirm outcome before error/restart. */
  deliveryUncertain?: boolean;
  /** False for Codex native items with non-text UserInput parts, text_elements, or truncated display text. */
  editable: boolean;
  /** Optional summary note when native attachments exist or oversized native text was truncated for display. */
  attachmentSummary?: string;
}

export interface SessionQueueSnapshot {
  sessionId: string;
  backend: QueueBackend;
  /** Instance generation ID; clients compare `revision` only within the same generation. */
  generation: string;
  /** Monotonic per-session revision within `generation`. */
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

export type SessionStreamEvent =
  | { kind: "turn_outcome"; outcome: TurnOutcome }
  | { kind: "event"; event: UnifiedEvent }
  | { kind: "reset" }
  | { kind: "interaction_request"; interaction: PendingInteraction }
  | { kind: "interaction_resolved"; resolution: InteractionResolution }
  | { kind: "queue_state"; queue: SessionQueueSnapshot }
  | { kind: "task_state"; snapshot: SessionTaskSnapshot };

export function makeSessionId(agentId: AgentId, nativeId: string): string {
  return `${agentId}:${nativeId}`;
}

export function parseSessionId(
  sessionId: string,
): { agentId: AgentId; nativeId: string } | undefined {
  const sep = sessionId.indexOf(":");
  if (sep <= 0 || sep === sessionId.length - 1) {
    return undefined;
  }
  const agentId = sessionId.slice(0, sep);
  const nativeId = sessionId.slice(sep + 1);
  if (!(AGENT_IDS as readonly string[]).includes(agentId)) {
    return undefined;
  }
  return { agentId: agentId as AgentId, nativeId };
}

export const ENDPOINT_ID_PATTERN = /^[a-z0-9]{8,16}$/;

export function isValidEndpointId(id: string): boolean {
  return ENDPOINT_ID_PATTERN.test(id);
}

export function makeFederatedSessionId(
  endpointId: string,
  remoteSessionId: string,
): string {
  return `ep:${endpointId}:${remoteSessionId}`;
}

export type ParsedFederatedSessionId =
  | { scope: "local"; localSessionId: string }
  | { scope: "remote"; endpointId: string; remoteSessionId: string };

/**
 * Parses either a local session ID (`<agentId>:<nativeId>`) or a 1-hop remote
 * federated session ID (`ep:<endpointId>:<remoteSessionId>`). Rejects nested
 * `ep:` IDs and malformed endpoint/session identifiers.
 */
export function parseFederatedSessionId(
  raw: string,
): ParsedFederatedSessionId | null {
  if (!raw) {
    return null;
  }
  if (!raw.startsWith("ep:")) {
    return { scope: "local", localSessionId: raw };
  }
  const secondColon = raw.indexOf(":", 3);
  if (secondColon === -1) {
    return null;
  }
  const endpointId = raw.slice(3, secondColon);
  const remoteSessionId = raw.slice(secondColon + 1);
  if (
    !ENDPOINT_ID_PATTERN.test(endpointId) ||
    remoteSessionId.length === 0 ||
    remoteSessionId.startsWith("ep:") ||
    parseSessionId(remoteSessionId) === undefined
  ) {
    return null;
  }
  return { scope: "remote", endpointId, remoteSessionId };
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

export interface PodiumNodeInfo {
  nodeId: string;
  hostname: string;
  version: string;
  platform: NodeJS.Platform;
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

export interface StoredEndpointRecord {
  privateTunnelId?: string;
  privateTunnelProvider?: TunnelAuthProvider;
  id: string;
  name: string;
  baseUrl: string;
  enabled: boolean;
  hasApiKey: boolean;
  secretRef?: string;
  allowUnauthenticatedRemote?: boolean;
  allowUnauthenticatedBaseUrl?: string;
  nodeId?: string;
  hostname?: string;
  version?: string;
  platform?: string;
  pathSeparator?: "/" | "\\";
  features?: string[];
  /**
   * True when an imported Private Dev Tunnel endpoint with an encrypted API key
   * has not yet completed pre-auth `/health` `nodeIdHash` + `/podium/node`
   * identity verification. Persisted across restarts so credentials are never
   * transmitted to an unverified host.
   */
  pendingVerification?: boolean;
  createdAt: string;
  updatedAt: string;
}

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

export interface EndpointStatusEvent {
  privateTunnel?: boolean;
  endpointId: string;
  hasApiKey?: boolean;
  pendingVerification?: boolean;
  status: EndpointStatus;
  latencyMs?: number;
  lastError?: string;
  lastErrorCode?: string;
  node?: Partial<PodiumNodeInfo>;
}

export interface EndpointSessionsSyncEvent {
  endpointId: string;
  generation: number;
  sessions: UnifiedSession[];
  /**
   * Internal-only flag distinguishing a cached bootstrap replay emitted synchronously
   * by `subscribeFederatedEvents` from a fresh live peer snapshot sync.
   * Stripped before serializing browser SSE frames.
   */
  isCachedReplay?: boolean;
  /**
   * Internal-only flag indicating the upstream SSE connection is already live and synced
   * (so no fresh snapshot will arrive immediately after a cached bootstrap replay).
   * Stripped before serializing browser SSE frames.
   */
  upstreamActive?: boolean;
  /**
   * Keys (`${sessionId}:${requestId}`) received while the peer snapshot was in flight.
   * Both notification paths use them to distinguish live requests from history.
   */
  liveRequestKeys?: string[];
  /**
   * Internal-only terminal failure `session_removed` events (with `reason`) folded
   * from `syncBuffer` during snapshot sync so NotificationManager never loses them.
   * Stripped before serializing browser SSE frames.
   */
  bufferedRemovedErrors?: Array<{
    sessionId: string;
    reason: string;
    excluded?: boolean;
  }>;
  /**
   * Explicitly deleted federated session IDs folded from `syncBuffer` during a
   * live reconnect snapshot sync so browser tabs clear selected/created rows.
   */
  bufferedDeletedIds?: string[];
}

export interface EndpointRemovedEvent {
  endpointId: string;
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
  /** True when the server still considers this device eligible for active background push delivery (within 30-day freshness, unmuted, auth-matched, <5 failures). */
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
