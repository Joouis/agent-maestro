import { createHash, randomBytes, randomUUID } from "node:crypto";
import * as os from "node:os";
import type * as vscode from "vscode";
import { z } from "zod";

import {
  SUBAGENT_LIST_LIMIT,
  isConfirmedSubagentSession,
  isTurnOpener,
  reboundTaskSnapshotToByteCeiling,
} from "../../agents/backgroundTasks";
import { MAX_TASK_OUTPUT_BYTES } from "../../agents/drivers/pathSafety";
import { notificationRequests } from "../../agents/interactionSignals";
import {
  type AgentId,
  type AgentInfo,
  type CreateSessionResult,
  type DeleteSessionOptions,
  type DiscoveredDevTunnel,
  type EndpointPublicView,
  type EndpointRemovedEvent,
  type EndpointSessionsSyncEvent,
  type EndpointStatus,
  type EndpointStatusEvent,
  type EndpointTestResult,
  type EnqueueSessionMessageInput,
  type EnqueueSessionMessageResult,
  type ForkSessionResult,
  type InteractionReply,
  type PendingInteraction,
  type PendingInteractionOrigin,
  type PodiumNodeInfo,
  type PodiumSettings,
  type ReplyLookup,
  type ResumeSessionQueueInput,
  type SendMessageInput,
  type SendMessageResult,
  type SessionConfigOptions,
  type SessionDelta,
  type SessionLineage,
  type SessionQueueSnapshot,
  type SessionTask,
  type SessionTaskSnapshot,
  type StoredEndpointRecord,
  type ToolTaskRef,
  type TunnelAuthProvider,
  type UnifiedEvent,
  type UnifiedSession,
  type UpdateSessionConfigInput,
  type UpdateSessionQueueItemResult,
  isValidEndpointId,
  makeFederatedSessionId,
  parseSessionId,
} from "../../agents/types";
import { devTunnelAddress, needsTunnelAttention } from "../../devTunnel";
import {
  ENDPOINT_API_KEY_SECRET_PREFIX,
  PODIUM_ENDPOINTS_STATE_KEY,
  PODIUM_NODE_ID_STATE_KEY,
} from "../../utils/constant";
import { logger } from "../../utils/logger";
import {
  AgentInfoSchema,
  CopilotConnectorStatusSchema,
  CreateSessionResponseSchema,
  DeleteSessionResponseSchema,
  EnqueueSessionMessageResponseSchema,
  type FleetManifestSchema,
  ForkSessionResponseSchema,
  type ImportFleetResultSchema,
  InteractionReplyResponseSchema,
  InteractionResolutionSchema,
  InterruptTurnResponseSchema,
  MAX_PREVIEW_HTML_BYTES,
  PendingInteractionSchema,
  PodiumDirectoriesResponseSchema,
  PodiumNodeInfoSchema,
  PodiumSettingsSchema,
  PodiumWorkspacesResponseSchema,
  type ReadTaskOutputRequest,
  ReadTaskOutputResponseSchema,
  ReplyStatusSchema,
  SendMessageResponseSchema,
  SessionConfigOptionsSchema,
  SessionDeltaSchema,
  type SessionPreviewRequest,
  SessionPreviewSchema,
  SessionProjectsSchema,
  SessionQueueMutationResponseSchema,
  SessionQueueSnapshotSchema,
  SessionTaskSnapshotSchema,
  type StopTaskRequest,
  StopTaskResponseSchema,
  TranscriptPageSchema,
  TurnOutcomeSchema,
  UnifiedEventSchema,
  UnifiedSessionSchema,
  UpdatePeerResponderResponseSchema,
  UpdateSessionQueueItemResponseSchema,
  type WorkspaceAccess,
  WorkspaceAccessSchema,
} from "../schemas/podium";
import {
  type TranscriptWindow,
  appendTranscriptWindow,
  transcriptWindow,
} from "../utils/transcriptWindow";
import {
  DevTunnelAccess,
  TunnelAccessError,
  type TunnelProvider,
  type TunnelTicket,
  VSCodeTunnelProvider,
  signInRequiredMessage,
} from "./devTunnelAccess";
import {
  type FleetBundlePayload,
  type FleetImportEntryInput,
} from "./fleetBundle";
import {
  type ParsedSseFrame,
  type PeerSseRequestInput,
  PeerSseStatusError,
  type PeerSseStreamControls,
  PeerTransportError,
  type PeerTransportOptions,
  safePeerJsonRequest,
  safePeerSseRequest,
} from "./safePeerTransport";
import {
  EndpointUrlValidationError,
  type NormalizedEndpointUrl,
  PeerSsrfError,
  hasApplicableEnvProxy,
  isDevTunnelAuthRedirectLocation,
  isDevTunnelHostname,
  normalizeAndValidateEndpointUrl,
} from "./urlSafety";

export const MAX_ENDPOINTS = 16;
export const MAX_UNIFIED_SESSIONS = 500;
export const MAX_CONCURRENT_PEER_SESSION_STREAMS = 32;
export const MAX_STREAMS_PER_ENDPOINT = 8;
export const MAX_SSE_FRAME_BYTES = 2 * 1024 * 1024;
export const MAX_SYNC_BUFFER_FRAMES = 500;
export const MAX_SYNC_BUFFER_BYTES = 2 * 1024 * 1024;

const HEALTH_TIMEOUT_MS = 5_000;
const HEALTH_MAX_BYTES = 16 * 1024;
const DEFAULT_JSON_TIMEOUT_MS = 15_000;
const MUTATION_TIMEOUT_MS = 75_000;
const DEFAULT_JSON_MAX_BYTES = 256 * 1024;
const QUEUE_JSON_MAX_BYTES = 2 * 1024 * 1024;
const SESSIONS_LIST_MAX_BYTES = 2 * 1024 * 1024;
const SESSION_SNAPSHOT_MAX_BYTES = 10 * 1024 * 1024;
// A relay may hold the opening comment until the first 15s heartbeat.
// Leave time for that heartbeat and network latency before giving up.
const DEFAULT_SSE_CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_SSE_IDLE_TIMEOUT_MS = 45_000;
const DEFAULT_FAST_PROBE_WAIT_MS = 1_500;
const DEFAULT_CACHE_FRESH_MS = 10_000;
const DEFAULT_UPSTREAM_IDLE_GRACE_MS = 5_000;
const DEFAULT_PROBE_ERROR_FLOOR_MS = 250;
const PROBE_RATE_LIMIT_CAPACITY = 15;
const TUNNEL_AUTH_READY_DEBOUNCE_MS = 300;
const PROBE_RATE_LIMIT_WINDOW_MS = 60_000;
const RECONNECT_BACKOFF_BASE_MS = 1_000;
const RECONNECT_BACKOFF_MAX_MS = 30_000;
const DEFAULT_WAKE_COOLDOWN_MS = 5_000;
const SAVED_TUNNEL_OFFLINE_MESSAGE =
  "Machine may be offline or its forwarded port stopped. Will retry automatically; if the URL changed, edit the endpoint.";

export type PeerHttpStatus =
  400 | 403 | 404 | 409 | 429 | 501 | 502 | 503 | 504;

export const SUPPORTED_PODIUM_PROTOCOL_VERSION = 1;
export const PEER_RESPONDER_FEATURE = "peer_responder";
export const REMOTE_COPILOT_CONNECTOR_FEATURE = "remote_copilot_connector";
export const BACKGROUND_TASKS_V1_FEATURE = "background_tasks_v1";
export const SUBAGENT_TRANSCRIPTS_V1_FEATURE = "subagent_transcripts_v1";
export const TASK_CONTROLS_V1_FEATURE = "task_controls_v1";
export const LOCAL_PODIUM_NODE_FEATURES: readonly string[] = [
  PEER_RESPONDER_FEATURE,
  REMOTE_COPILOT_CONNECTOR_FEATURE,
  BACKGROUND_TASKS_V1_FEATURE,
  SUBAGENT_TRANSCRIPTS_V1_FEATURE,
  TASK_CONTROLS_V1_FEATURE,
];
export const PEER_CONNECTION_ID_HEADER = "X-AM-Peer-Connection-Id";
export const PEER_RESPONDER_HEADER = "X-AM-Peer-Responder";
const PEER_RESPONDER_RETRY_BASE_MS = 500;
const PEER_RESPONDER_RETRY_MAX_MS = 8_000;
const TUNNEL_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}\.[a-z0-9]{1,32}$/;

export function computeNodeIdHash(nodeId: string): string {
  return createHash("sha256")
    .update(`am-node:${nodeId}`, "utf8")
    .digest("hex")
    .slice(0, 16);
}

export class EndpointOperationError extends Error {
  readonly status: PeerHttpStatus;
  readonly code: string;
  readonly sessionId?: string;
  readonly awaitingSignIn?: boolean;

  constructor(
    status: PeerHttpStatus,
    code: string,
    message: string,
    options?: { sessionId?: string; awaitingSignIn?: boolean },
  ) {
    super(message);
    this.name = "EndpointOperationError";
    this.status = status;
    this.code = code;
    this.sessionId = options?.sessionId;
    this.awaitingSignIn = options?.awaitingSignIn;
  }
}

type PeerResponseHead = {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  target?: NormalizedEndpointUrl;
};

/** Keep gateway responses separate from errors returned by a verified AM. */
export function tunnelProblem(
  res: PeerResponseHead,
  health = false,
): EndpointOperationError | undefined {
  const { status, headers, target } = res;
  if (!target || !isDevTunnelHostname(target.bareHostname)) {
    return;
  }
  const redirect =
    status >= 300 &&
    status < 400 &&
    typeof headers.location === "string" &&
    isDevTunnelAuthRedirectLocation(headers.location, target.baseUrl);
  if (redirect || (health && (status === 401 || status === 403))) {
    return new EndpointOperationError(
      502,
      "tunnel_auth_required",
      "Sign in to Dev Tunnels on the Podium host. Your browser login is separate.",
    );
  }
  if (
    String(headers["content-type"] ?? "")
      .trim()
      .toLowerCase()
      .startsWith("text/html")
  ) {
    // 404/5xx HTML error pages from the Dev Tunnels gateway (e.g. a sleeping
    // laptop whose forwarded port stopped while its cached ticket is still
    // valid) are transient outages — return a retryable 502 error instead of
    // terminal `tunnel_page` (or letting HTML 404 fall through to legacy
    // plain-text 404 -> `501 endpoint_feature_unsupported` / `endpoint_incompatible`).
    if (status === 404 || status >= 500) {
      return new EndpointOperationError(
        502,
        "endpoint_unreachable",
        "The Dev Tunnel could not reach Agent Maestro. The machine may be offline or its forwarded port stopped.",
      );
    }
    return new EndpointOperationError(
      502,
      "tunnel_page",
      "The Dev Tunnel returned a web page. Check that the forwarded port serves Agent Maestro and whether the tunnel requires sign-in.",
    );
  }
  return;
}

interface StoredSecretEnvelope {
  v: 1;
  baseUrl: string;
  apiKey: string;
}

interface EndpointRuntimeState {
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

export type EndpointManagerEvent =
  | { event: "endpoint_status"; data: EndpointStatusEvent }
  | { event: "endpoint_sessions_sync"; data: EndpointSessionsSyncEvent }
  | { event: "endpoint_removed"; data: EndpointRemovedEvent }
  | { event: "session_upsert"; data: SessionDelta }
  | { event: "session_removed"; data: SessionDelta }
  | { event: "tunnel_auth_ready"; data: { provider: TunnelAuthProvider } };

export type EndpointEventListener = (frame: EndpointManagerEvent) => void;

export interface EndpointManagerOptions {
  context: vscode.ExtensionContext;
  getAuthRequired: () => boolean;
  platform?: NodeJS.Platform;
  hostname?: string;
  version?: string;
  transportOptions?: PeerTransportOptions;
  tunnelProvider?: TunnelProvider;
  /** Idle grace before closing upstream peer SSE when last federated tab closes (default 5_000ms). */
  upstreamIdleGraceMs?: number;
  /** Minimum elapsed floor on collapsed pre-/health probe failures (default 250ms; 0 in tests). */
  probeErrorFloorMs?: number;
  /** Fast probe wait cap for unified GET /sessions (default 1_500ms). */
  fastProbeWaitMs?: number;
  /** Default JSON call timeout (default 15_000ms). */
  jsonTimeoutMs?: number;
  /** Mutation call timeout (default 75_000ms). */
  mutationTimeoutMs?: number;
  /** SSE connect/header deadline (default 30_000ms). */
  sseConnectTimeoutMs?: number;
  /** SSE heartbeat/data idle timeout (default 45_000ms). */
  sseIdleTimeoutMs?: number;
  /** Reconnect backoff base (default 1_000ms). */
  reconnectBackoffBaseMs?: number;
  /** Minimum cooldown per endpoint for `wakeOfflineEndpoints()` (default 5_000ms). */
  wakeCooldownMs?: number;
  /** Clock override for deterministic tests. */
  now?: () => number;
  /** Base retry backoff for peer responder PUT updates (default 500ms; override in tests). */
  responderRetryBaseMs?: number;
  /** Optional getter returning whether this host currently has a direct remote responder (interactive tab or verified approval push). */
  getDirectResponderActive?: () => boolean;
  /** Trailing debounce before probing & broadcasting `tunnel_auth_ready` after GitHub auth resets (default 300ms; override in tests). */
  tunnelAuthReadyDebounceMs?: number;
}

const HEALTH_BODY_SCHEMA = z.object({
  name: z.literal("Agent Maestro"),
  nodeIdHash: z
    .string()
    .regex(/^[0-9a-f]{16}$/)
    .optional(),
});

const REMOTE_ERROR_BODY_SCHEMA = z.object({
  message: z.string().optional(),
  code: z.string().optional(),
  sessionId: z.string().optional(),
});

const SECRET_ENVELOPE_SCHEMA = z.object({
  v: z.literal(1),
  baseUrl: z.string().min(1),
  apiKey: z.string().min(1),
});

function generateEndpointId(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = randomBytes(10);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += alphabet[bytes[i]! % alphabet.length];
  }
  return out;
}

function makeSecretKey(endpointId: string, secretRef: string): string {
  return `${ENDPOINT_API_KEY_SECRET_PREFIX}${endpointId}.${secretRef}`;
}

function parseJsonSafe(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function normalizeEndpointName(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function rewriteLocalSessionId(
  endpointId: string,
  rawSessionId: string | undefined,
): string | undefined {
  if (!rawSessionId || rawSessionId.startsWith("ep:")) {
    return undefined;
  }
  if (!parseSessionId(rawSessionId)) {
    return undefined;
  }
  return makeFederatedSessionId(endpointId, rawSessionId);
}

function rewriteInteractionOrigin(
  endpointId: string,
  origin: PendingInteractionOrigin | undefined,
): PendingInteractionOrigin | undefined {
  if (!origin) {
    return undefined;
  }
  const { childSessionId, ...rest } = origin;
  if (childSessionId === undefined) {
    return rest;
  }
  const rewrittenChildId = rewriteLocalSessionId(endpointId, childSessionId);
  return rewrittenChildId
    ? { ...rest, childSessionId: rewrittenChildId }
    : rest;
}

function rewriteToolTaskRef(
  endpointId: string,
  task: ToolTaskRef | undefined,
): ToolTaskRef | undefined {
  if (!task) {
    return undefined;
  }
  const { childSessionId, ...rest } = task;
  if (childSessionId === undefined) {
    return rest;
  }
  const rewrittenChildId = rewriteLocalSessionId(endpointId, childSessionId);
  return rewrittenChildId
    ? { ...rest, childSessionId: rewrittenChildId }
    : rest;
}

function rewriteUnifiedEventForFederation(
  endpointId: string,
  event: UnifiedEvent,
): UnifiedEvent {
  if (
    (event.type === "tool_call" || event.type === "tool_result") &&
    event.task
  ) {
    const rewrittenTask = rewriteToolTaskRef(endpointId, event.task);
    return rewrittenTask ? { ...event, task: rewrittenTask } : event;
  }
  return event;
}

function rewriteSessionTaskForFederation(
  endpointId: string,
  task: SessionTask,
): SessionTask {
  if (task.childSessionId === undefined) {
    return task;
  }
  const { childSessionId, ...rest } = task;
  const rewrittenChildId = rewriteLocalSessionId(endpointId, childSessionId);
  return rewrittenChildId
    ? { ...rest, childSessionId: rewrittenChildId }
    : rest;
}

function rewriteTaskSnapshotForFederation(
  endpointId: string,
  snapshot: SessionTaskSnapshot,
): SessionTaskSnapshot | undefined {
  const rewrittenSessionId = rewriteLocalSessionId(
    endpointId,
    snapshot.sessionId,
  );
  if (!rewrittenSessionId) {
    return undefined;
  }
  const rewritten: SessionTaskSnapshot = {
    ...snapshot,
    sessionId: rewrittenSessionId,
    tasks: snapshot.tasks.map((task) =>
      rewriteSessionTaskForFederation(endpointId, task),
    ),
  };
  return reboundTaskSnapshotToByteCeiling(rewritten);
}

function rewriteSessionLineageForFederation(
  endpointId: string,
  lineage: SessionLineage | undefined,
): SessionLineage | undefined {
  if (!lineage) {
    return undefined;
  }
  const { parentSessionId, ...rest } = lineage;
  if (parentSessionId === undefined) {
    return rest;
  }
  const rewrittenParentId = rewriteLocalSessionId(endpointId, parentSessionId);
  return rewrittenParentId
    ? { ...rest, parentSessionId: rewrittenParentId }
    : rest;
}

/**
 * Single normative session normalizer for all inbound remote `UnifiedSession`
 * payloads. Enforces 1-hop anti-loop (rejects `ep:` IDs), rewrites `id`,
 * `forkedFrom`, `lineage.parentSessionId`, and `pendingInteractions[*].sessionId`
 * (plus `pendingInteractions[*].origin.childSessionId`), and overwrites
 * `endpointId`/`endpointName` with the local hub's authoritative values.
 */
export function federateSession(
  endpoint: { id: string; name: string },
  raw: UnifiedSession,
  allowExternal = false,
): UnifiedSession | undefined {
  if (
    !allowExternal &&
    (raw.externalReplyBlockedReason !== undefined ||
      raw.externalReplyUpdateAge !== undefined ||
      raw.externalReplyContext !== undefined ||
      raw.externalReplyToken !== undefined ||
      raw.capabilities.replyToExternalSession !== undefined)
  ) {
    const {
      externalReplyBlockedReason: _blockedReason,
      externalReplyUpdateAge: _updateAge,
      externalReplyContext: _context,
      externalReplyToken: _token,
      ...session
    } = raw;
    const { replyToExternalSession: _reply, ...capabilities } =
      raw.capabilities;
    raw = { ...session, capabilities };
  }
  const federatedId = rewriteLocalSessionId(endpoint.id, raw.id);
  if (!federatedId) {
    return undefined;
  }

  const forkedFrom = raw.forkedFrom
    ? rewriteLocalSessionId(endpoint.id, raw.forkedFrom)
    : undefined;
  const lineage = rewriteSessionLineageForFederation(endpoint.id, raw.lineage);

  let pendingInteractions: PendingInteraction[] | undefined;
  if (raw.pendingInteractions !== undefined) {
    pendingInteractions = [];
    for (const interaction of raw.pendingInteractions) {
      const rewrittenSessionId = rewriteLocalSessionId(
        endpoint.id,
        interaction.sessionId,
      );
      if (!rewrittenSessionId) {
        continue;
      }
      const rewrittenOrigin = rewriteInteractionOrigin(
        endpoint.id,
        interaction.origin,
      );
      pendingInteractions.push({
        ...interaction,
        sessionId: rewrittenSessionId,
        ...(rewrittenOrigin !== undefined ? { origin: rewrittenOrigin } : {}),
      });
    }
  }

  return {
    ...raw,
    id: federatedId,
    ...(forkedFrom !== undefined ? { forkedFrom } : { forkedFrom: undefined }),
    ...(lineage !== undefined ? { lineage } : { lineage: undefined }),
    ...(pendingInteractions !== undefined ? { pendingInteractions } : {}),
    endpointId: endpoint.id,
    endpointName: endpoint.name,
  };
}

export class EndpointManager {
  private readonly context: vscode.ExtensionContext;
  private readonly getAuthRequired: () => boolean;
  private readonly platform: NodeJS.Platform;
  private readonly hostname: string;
  private readonly version: string;
  private readonly transportOptions: PeerTransportOptions;
  private readonly upstreamIdleGraceMs: number;
  private readonly probeErrorFloorMs: number;
  private readonly fastProbeWaitMs: number;
  private readonly jsonTimeoutMs: number;
  private readonly mutationTimeoutMs: number;
  private readonly sseConnectTimeoutMs: number;
  private readonly sseIdleTimeoutMs: number;
  private readonly reconnectBackoffBaseMs: number;
  private readonly wakeCooldownMs: number;
  private readonly responderRetryBaseMs: number;
  private readonly now: () => number;
  private readonly getDirectResponderActive: () => boolean;
  private readonly tunnelAuthReadyDebounceMs: number;

  private readonly tunnels: DevTunnelAccess;
  private nodeId: string;
  private readonly endpoints = new Map<string, EndpointRuntimeState>();
  private readonly federatedListeners = new Set<EndpointEventListener>();
  private readonly activeSessionStreamControllers = new Set<AbortController>();
  private readonly secretCache = new Map<string, string>();
  private readonly probeTimestamps: number[] = [];
  private mutationQueue: Promise<void> = Promise.resolve();
  private totalActiveSessionStreams = 0;
  private stopEpoch = 0;
  private idleGraceTimer?: NodeJS.Timeout;
  private responderIdleTimer?: NodeJS.Timeout;
  private authReadyTimer?: NodeJS.Timeout;
  private signInWanted = false;
  private desiredPeerResponder = false;
  private discovery = new AbortController();

  get stopped(): boolean {
    return this.discovery.signal.aborted;
  }

  constructor(options: EndpointManagerOptions) {
    this.context = options.context;
    this.getAuthRequired = options.getAuthRequired;
    this.platform = options.platform ?? process.platform;
    this.hostname = options.hostname ?? os.hostname();
    this.version =
      options.version ??
      (
        options.context.extension?.packageJSON as
          { version?: string } | undefined
      )?.version ??
      "0.0.0";
    this.transportOptions = options.transportOptions ?? {};
    this.upstreamIdleGraceMs =
      options.upstreamIdleGraceMs ?? DEFAULT_UPSTREAM_IDLE_GRACE_MS;
    this.probeErrorFloorMs =
      options.probeErrorFloorMs ?? DEFAULT_PROBE_ERROR_FLOOR_MS;
    this.fastProbeWaitMs =
      options.fastProbeWaitMs ?? DEFAULT_FAST_PROBE_WAIT_MS;
    this.jsonTimeoutMs = options.jsonTimeoutMs ?? DEFAULT_JSON_TIMEOUT_MS;
    this.mutationTimeoutMs = options.mutationTimeoutMs ?? MUTATION_TIMEOUT_MS;
    this.sseConnectTimeoutMs =
      options.sseConnectTimeoutMs ?? DEFAULT_SSE_CONNECT_TIMEOUT_MS;
    this.sseIdleTimeoutMs =
      options.sseIdleTimeoutMs ?? DEFAULT_SSE_IDLE_TIMEOUT_MS;
    this.reconnectBackoffBaseMs =
      options.reconnectBackoffBaseMs ?? RECONNECT_BACKOFF_BASE_MS;
    this.wakeCooldownMs = options.wakeCooldownMs ?? DEFAULT_WAKE_COOLDOWN_MS;
    this.responderRetryBaseMs =
      options.responderRetryBaseMs ?? PEER_RESPONDER_RETRY_BASE_MS;
    this.now = options.now ?? (() => Date.now());
    this.getDirectResponderActive =
      options.getDirectResponderActive ?? (() => false);
    this.tunnelAuthReadyDebounceMs =
      options.tunnelAuthReadyDebounceMs ?? TUNNEL_AUTH_READY_DEBOUNCE_MS;

    this.tunnels = new DevTunnelAccess(
      options.tunnelProvider ?? new VSCodeTunnelProvider(),
      this.now,
    );
    this.nodeId = this.loadOrCreateNodeId();
    // Start stopped until `resume()` runs on port ownership so a waiting
    // VS Code window never mutates pairings or opens upstream peer streams.
    this.discovery.abort();
  }

  /** Only the active port owner (between `resume()` and `stop()`) manages peers. */
  get multiEndpointEnabled(): boolean {
    return !this.stopped;
  }

  /** Shares the host's tunnel provider so commands and notifications coordinate auth epochs. */
  getTunnelProvider(): TunnelProvider {
    return this.tunnels.getProvider();
  }

  private loadOrCreateNodeId(): string {
    const existing = this.context.globalState
      ?.get<string>(PODIUM_NODE_ID_STATE_KEY)
      ?.trim();
    if (existing && existing.length >= 8 && existing.length <= 128) {
      return existing;
    }
    const fresh = randomUUID();
    void Promise.resolve(
      this.context.globalState?.update(PODIUM_NODE_ID_STATE_KEY, fresh),
    ).catch((err) => {
      logger.warn("Failed to persist Podium nodeId:", err);
    });
    return fresh;
  }

  async regenerateNodeId(): Promise<string> {
    const fresh = randomUUID();
    this.nodeId = fresh;
    await this.context.globalState?.update(PODIUM_NODE_ID_STATE_KEY, fresh);
    return fresh;
  }

  getLocalNodeInfo(): PodiumNodeInfo {
    return {
      nodeId: this.nodeId,
      hostname: this.hostname,
      version: this.version,
      platform: this.platform,
      pathSeparator: this.platform === "win32" ? "\\" : "/",
      protocolVersion: SUPPORTED_PODIUM_PROTOCOL_VERSION,
      authRequired: this.getAuthRequired(),
      features: [...LOCAL_PODIUM_NODE_FEATURES],
    };
  }

  getLocalNodeIdHash(): string {
    return computeNodeIdHash(this.nodeId);
  }

  private loadPersistedEndpoints(): void {
    const stored =
      this.context.globalState?.get<StoredEndpointRecord[]>(
        PODIUM_ENDPOINTS_STATE_KEY,
      ) ?? [];
    if (!Array.isArray(stored)) {
      return;
    }
    for (const raw of stored.slice(0, MAX_ENDPOINTS)) {
      if (
        !raw ||
        typeof raw !== "object" ||
        typeof raw.id !== "string" ||
        !isValidEndpointId(raw.id) ||
        typeof raw.name !== "string" ||
        typeof raw.baseUrl !== "string"
      ) {
        continue;
      }
      try {
        const normalized = normalizeAndValidateEndpointUrl(raw.baseUrl);
        const record: StoredEndpointRecord = {
          id: raw.id,
          name: normalizeEndpointName(raw.name) || normalized.host,
          baseUrl: normalized.baseUrl,
          enabled: raw.enabled !== false,
          hasApiKey: Boolean(raw.hasApiKey),
          ...(typeof raw.secretRef === "string" && raw.secretRef
            ? { secretRef: raw.secretRef }
            : {}),
          ...(raw.allowUnauthenticatedRemote === true &&
          raw.allowUnauthenticatedBaseUrl === normalized.baseUrl
            ? {
                allowUnauthenticatedRemote: true,
                allowUnauthenticatedBaseUrl: normalized.baseUrl,
              }
            : {}),
          ...(typeof raw.nodeId === "string" ? { nodeId: raw.nodeId } : {}),
          ...(typeof raw.hostname === "string"
            ? { hostname: raw.hostname }
            : {}),
          ...(typeof raw.version === "string" ? { version: raw.version } : {}),
          ...(typeof raw.platform === "string"
            ? { platform: raw.platform }
            : {}),
          ...(raw.pathSeparator === "/" || raw.pathSeparator === "\\"
            ? { pathSeparator: raw.pathSeparator }
            : {}),
          ...(Array.isArray(raw.features)
            ? {
                features: raw.features
                  .filter(
                    (f): f is string =>
                      typeof f === "string" && f.length > 0 && f.length <= 64,
                  )
                  .slice(0, 64),
              }
            : {}),
          ...(raw.pendingVerification === true
            ? { pendingVerification: true }
            : {}),
          createdAt:
            typeof raw.createdAt === "string"
              ? raw.createdAt
              : new Date(this.now()).toISOString(),
          updatedAt:
            typeof raw.updatedAt === "string"
              ? raw.updatedAt
              : new Date(this.now()).toISOString(),
        };
        if (typeof raw.privateTunnelId === "string" && raw.privateTunnelId) {
          const tunnelProvider: TunnelAuthProvider = "github";
          this.tunnels.bind(
            record.baseUrl,
            raw.privateTunnelId,
            false,
            tunnelProvider,
          );
          record.privateTunnelId = raw.privateTunnelId;
          record.privateTunnelProvider = tunnelProvider;
        }
        this.endpoints.set(record.id, {
          record,
          generation: 1,
          syncVersion: 0,
          sseOpenEpoch: 0,
          status: record.enabled ? "connecting" : "disabled",
          version: record.version,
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
        });
      } catch (err) {
        logger.warn(`Skipping invalid stored endpoint "${raw.id}":`, err);
      }
    }
  }

  private async persistEndpoints(): Promise<void> {
    const records = Array.from(this.endpoints.values()).map((s) => s.record);
    await this.context.globalState?.update(PODIUM_ENDPOINTS_STATE_KEY, records);
  }

  /**
   * Serializes endpoint CRUD & persistence mutations so concurrent requests
   * cannot interleave across async handshakes/storage writes, bypass
   * `MAX_ENDPOINTS` or uniqueness checks, or resurrect deleted endpoints.
   */
  private withMutationLock<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.multiEndpointEnabled) {
      return Promise.reject(
        new EndpointOperationError(
          503,
          "endpoints_unavailable",
          "Endpoint management is unavailable on this host.",
        ),
      );
    }
    const run = this.mutationQueue.then(fn, fn);
    this.mutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private allocateUniqueEndpointId(): string {
    let id = generateEndpointId();
    while (this.endpoints.has(id)) {
      id = generateEndpointId();
    }
    return id;
  }

  /** Called from `ProxyServer.watchApiKeySecrets()` when any endpoint secret key changes. */
  handleSecretChange(secretKey: string): void {
    if (!secretKey.startsWith(ENDPOINT_API_KEY_SECRET_PREFIX)) {
      return;
    }
    this.secretCache.delete(secretKey);
    const rest = secretKey.slice(ENDPOINT_API_KEY_SECRET_PREFIX.length);
    const dotIdx = rest.indexOf(".");
    const endpointId = dotIdx === -1 ? rest : rest.slice(0, dotIdx);
    const state = this.endpoints.get(endpointId);
    if (!state || !state.record.enabled) {
      return;
    }
    if (this.federatedListeners.size > 0 && !this.stopped) {
      this.restartUpstreamSse(state);
    }
  }

  /**
   * Immediately retries enabled endpoints currently in `unreachable` state
   * (e.g., sleeping laptops after wake or tab visibility return).
   * - If waiting in backoff (`!state.sseAbort`), cancels the timer, resets
   *   `reconnectAttempt = 0`, and starts upstream immediately.
   * - If global SSE stayed open during a transient HTTP read error
   *   (`state.sseConnected && !state.syncingSnapshot`), triggers a coalesced
   *   background refresh that restores `connected` on success without
   *   restarting the live stream.
   * Enforces a per-endpoint cooldown, merges with active connect attempts,
   * and never touches non-retryable / action-required or disabled endpoints.
   */
  wakeOfflineEndpoints(): string[] {
    if (this.stopped || this.federatedListeners.size === 0) {
      return [];
    }
    const now = this.now();
    const wokenIds: string[] = [];
    for (const state of this.endpoints.values()) {
      if (!state.record.enabled || state.status !== "unreachable") {
        continue;
      }
      if (this.isNonRetryableErrorCode(state.lastErrorCode)) {
        continue;
      }
      if (
        state.lastWakeAttemptAt !== undefined &&
        now - state.lastWakeAttemptAt < this.wakeCooldownMs
      ) {
        continue;
      }
      if (state.sseAbort) {
        // If global SSE stayed open across a transient HTTP read failure,
        // verify reachability via a coalesced list refresh without restarting SSE.
        if (state.sseConnected && !state.syncingSnapshot) {
          state.lastWakeAttemptAt = now;
          if (state.liveReadRecoveryTimer) {
            clearTimeout(state.liveReadRecoveryTimer);
            state.liveReadRecoveryTimer = undefined;
          }
          state.liveReadRecoveryAttempt = 0;
          void this.fetchUnfilteredPeerSessions(state, {
            forceVerify: true,
          }).catch(() => undefined);
          wokenIds.push(state.record.id);
        }
        continue;
      }
      state.lastWakeAttemptAt = now;
      state.reconnectAttempt = 0;
      this.startEndpointUpstream(state, true);
      wokenIds.push(state.record.id);
    }
    return wokenIds;
  }

  /** Number of active interactive federated browser `/api/v1/events` subscribers. */
  get federatedClientCount(): number {
    return this.federatedListeners.size;
  }

  /** Number of currently open upstream peer global SSE connections (useful for idle-release tests). */
  get activeUpstreamSseCount(): number {
    let count = 0;
    for (const state of this.endpoints.values()) {
      if (state.sseAbort) {
        count++;
      }
    }
    return count;
  }

  /**
   * Subscribes an authorized, non-peer-scoped browser client to federated SSE
   * updates. Synchronously emits current `endpoint_status` and cached
   * `endpoint_sessions_sync` snapshots BEFORE any subsequent live deltas, and
   * starts upstream peer SSE connections lazily.
   */
  subscribeFederatedEvents(
    listener: EndpointEventListener,
    options?: { immediateStopWhenIdle?: boolean },
  ): () => void {
    if (!this.multiEndpointEnabled) {
      return () => {};
    }
    if (this.idleGraceTimer) {
      clearTimeout(this.idleGraceTimer);
      this.idleGraceTimer = undefined;
    }

    // Deliver mandatory bootstrap status + cached snapshots BEFORE adding to
    // live broadcast set so live deltas can never overtake the initial state.
    for (const state of this.endpoints.values()) {
      this.safeEmitToListener(listener, {
        event: "endpoint_status",
        data: this.buildStatusEvent(state),
      });
      if (state.record.enabled && state.syncedAt !== undefined) {
        this.safeEmitToListener(listener, {
          event: "endpoint_sessions_sync",
          data: {
            endpointId: state.record.id,
            generation: state.generation,
            sessions: state.sessionsCache,
            isCachedReplay: true,
            upstreamActive: state.sseConnected && !state.syncingSnapshot,
          },
        });
      }
    }

    this.federatedListeners.add(listener);
    this.ensureAllUpstreamSseStarted();

    const immediateStopWhenIdle = Boolean(options?.immediateStopWhenIdle);
    return () => {
      this.federatedListeners.delete(listener);
      if (this.federatedListeners.size === 0) {
        if (immediateStopWhenIdle) {
          if (this.idleGraceTimer) {
            clearTimeout(this.idleGraceTimer);
            this.idleGraceTimer = undefined;
          }
          for (const state of this.endpoints.values()) {
            this.stopEndpointUpstream(state, { keepSessionStreams: true });
          }
        } else {
          this.scheduleUpstreamIdleStop();
        }
      }
    };
  }

  /**
   * Aborts all upstream SSE streams, reconnect timers, and active proxied
   * session streams without erasing persisted endpoints (safe for `ProxyServer.restart()`).
   */
  stop(): Promise<void> {
    this.discovery.abort();
    this.stopEpoch++;
    this.tunnels.stop();
    if (this.idleGraceTimer) {
      clearTimeout(this.idleGraceTimer);
      this.idleGraceTimer = undefined;
    }
    if (this.responderIdleTimer) {
      clearTimeout(this.responderIdleTimer);
      this.responderIdleTimer = undefined;
    }
    if (this.authReadyTimer) {
      clearTimeout(this.authReadyTimer);
      this.authReadyTimer = undefined;
    }
    this.signInWanted = false;
    for (const state of this.endpoints.values()) {
      this.stopEndpointUpstream(state);
      state.verifiedTicket = undefined;
      state.activeSessionStreams = 0;
    }
    for (const ctrl of Array.from(this.activeSessionStreamControllers)) {
      ctrl.abort();
    }
    this.activeSessionStreamControllers.clear();
    this.totalActiveSessionStreams = 0;
    this.federatedListeners.clear();
    // The queue settles even on failure. Each caller still gets its own result or error.
    return this.mutationQueue;
  }

  // A waiting window may have been open while another owner regenerated the node ID or changed peers.
  resume(): void {
    this.discovery = new AbortController();
    this.nodeId = this.loadOrCreateNodeId();
    this.desiredPeerResponder = Boolean(this.getDirectResponderActive());
    this.endpoints.clear();
    this.secretCache.clear();
    for (const origin of this.tunnels.origins()) {
      this.tunnels.remove(origin);
    }
    this.loadPersistedEndpoints();
  }

  matchesVerifiedOwner(id: string, nodeId?: string): boolean {
    const peer = this.endpoints.get(id);
    return (
      !!nodeId &&
      !!peer?.record.enabled &&
      peer.record.nodeId === nodeId &&
      peer.verifiedNodeId === nodeId
    );
  }

  resetPrivateAuthentication(provider?: TunnelAuthProvider): void {
    const affected = provider
      ? new Set(this.tunnels.resetByProvider(provider))
      : undefined;
    if (!provider) {
      this.tunnels.stop();
    }
    for (const state of this.endpoints.values()) {
      if (!state.record.privateTunnelId || !state.record.enabled) {
        continue;
      }
      if (affected && !affected.has(state.record.baseUrl)) {
        continue;
      }
      state.generation++;
      this.stopEndpointUpstream(state);
      this.setEndpointStatus(state, "connecting");
      if (!this.stopped && this.federatedListeners.size) {
        this.startEndpointUpstream(state);
      }
    }
    if (!provider || provider === "github") {
      this.scheduleTunnelAuthReady();
    }
  }

  private scheduleTunnelAuthReady(): void {
    if (!this.signInWanted || this.stopped) {
      return;
    }
    if (this.authReadyTimer) {
      clearTimeout(this.authReadyTimer);
      this.authReadyTimer = undefined;
    }
    const timer = setTimeout(() => {
      if (this.authReadyTimer === timer) {
        this.authReadyTimer = undefined;
      }
      if (!this.signInWanted || this.stopped) {
        return;
      }
      const generation = this.tunnels.generation;
      void this.tunnels
        .listActive(this.discovery.signal)
        .then(
          () => true,
          (err) => {
            if (
              err instanceof TunnelAccessError &&
              err.code === "tunnel_sign_in_required"
            ) {
              return false;
            }
            // Non-auth transient failure (e.g. offline management service) means
            // the VS Code session exists; let waiting tabs retry directly.
            return true;
          },
        )
        .then((ready) => {
          if (
            !ready ||
            !this.signInWanted ||
            this.stopped ||
            generation !== this.tunnels.generation
          ) {
            return;
          }
          this.signInWanted = false;
          this.broadcast({
            event: "tunnel_auth_ready",
            data: { provider: "github" },
          });
        })
        .catch(() => undefined);
    }, this.tunnelAuthReadyDebounceMs);
    timer.unref();
    this.authReadyTimer = timer;
  }

  privateTunnelOrigins(): string[] {
    return this.tunnels.origins();
  }

  async discoverDevTunnels(
    defaultPort = 23333,
    signal?: AbortSignal,
  ): Promise<DiscoveredDevTunnel[]> {
    if (!this.multiEndpointEnabled) {
      throw new EndpointOperationError(
        503,
        "endpoints_unavailable",
        "Endpoint management is unavailable on this host.",
      );
    }
    this.consumeProbeToken();
    const combinedSignal = signal
      ? AbortSignal.any([signal, this.discovery.signal])
      : this.discovery.signal;
    let active;
    try {
      active = await this.tunnels.listActive(combinedSignal);
    } catch (err) {
      if (err instanceof TunnelAccessError) {
        const reason = err.signInReason ?? "missing_session";
        if (err.code === "tunnel_sign_in_required") {
          this.signInWanted = true;
          this.tunnels.requestSignInPrompt({
            reason,
            canApply: () => !this.stopped,
            onSignedIn: () => this.resetPrivateAuthentication("github"),
          });
        }
        throw new EndpointOperationError(
          502,
          err.code === "tunnel_port_not_found"
            ? "tunnel_access_unavailable"
            : err.code,
          err.code === "tunnel_sign_in_required"
            ? signInRequiredMessage(true, reason)
            : err.message,
          err.code === "tunnel_sign_in_required"
            ? { awaitingSignIn: true }
            : undefined,
        );
      }
      throw this.mapTransportError(err, false);
    }
    const pairedByOrigin = new Map<string, string>();
    for (const state of this.endpoints.values()) {
      pairedByOrigin.set(state.record.baseUrl, state.record.name);
    }
    return active
      .map((entry): DiscoveredDevTunnel => {
        const paired = pairedByOrigin.get(entry.origin);
        return {
          origin: entry.origin,
          port: entry.port,
          cluster: entry.cluster,
          tunnelId: entry.tunnelId,
          provider: entry.provider,
          ...(paired ? { alreadyPairedName: paired } : {}),
          matchesDefaultPort: entry.port === defaultPort,
        };
      })
      .sort((a, b) => {
        if (a.matchesDefaultPort !== b.matchesDefaultPort) {
          return a.matchesDefaultPort ? -1 : 1;
        }
        const aPaired = a.alreadyPairedName ? 1 : 0;
        const bPaired = b.alreadyPairedName ? 1 : 0;
        if (aPaired !== bPaired) {
          return aPaired - bPaired;
        }
        return a.origin.localeCompare(b.origin);
      });
  }

  /** Local VS Code command grant (interactive confirmation) or explicit clear. */
  async setPrivateTunnel(
    origin: string,
    id?: string,
    provider: TunnelAuthProvider = "github",
  ): Promise<void> {
    const target = devTunnelAddress(origin);
    if (!target || target.origin !== origin) {
      throw new EndpointOperationError(
        400,
        "invalid_endpoint_url",
        "Use the HTTPS forwarded address of a Dev Tunnel.",
      );
    }
    await this.withMutationLock(async () => {
      const state = [...this.endpoints.values()].find(
        (s) => s.record.baseUrl === origin,
      );
      if (
        !state &&
        id &&
        this.tunnels.origins().length >= MAX_ENDPOINTS * 2 &&
        !this.tunnels.id(origin)
      ) {
        throw new EndpointOperationError(
          400,
          "max_endpoints_reached",
          "Remove an unused private tunnel authorization first.",
        );
      }
      const prior = this.tunnels.id(origin);
      const priorProvider = this.tunnels.authProvider(origin) ?? "github";
      if (id) {
        this.tunnels.bind(origin, id, !state, provider);
      } else {
        this.tunnels.remove(origin);
      }
      if (!state) {
        if (id && this.signInWanted && !this.stopped) {
          this.signInWanted = false;
          this.broadcast({
            event: "tunnel_auth_ready",
            data: { provider },
          });
        }
        return;
      }
      const previous = state.record;
      state.record = {
        ...previous,
        privateTunnelId: id,
        privateTunnelProvider: id ? provider : undefined,
      };
      try {
        await this.persistEndpoints();
      } catch (err) {
        state.record = previous;
        if (prior) {
          this.tunnels.bind(origin, prior, false, priorProvider);
        } else {
          this.tunnels.remove(origin);
        }
        throw err;
      }
      state.generation++;
      this.stopEndpointUpstream(state);
      this.setEndpointStatus(
        state,
        state.record.enabled ? "connecting" : "disabled",
      );
      if (
        state.record.enabled &&
        this.federatedListeners.size &&
        !this.stopped
      ) {
        this.startEndpointUpstream(state);
      }
      if (id && this.signInWanted && !this.stopped) {
        this.signInWanted = false;
        this.broadcast({
          event: "tunnel_auth_ready",
          data: { provider },
        });
      }
    });
  }

  listPublicEndpoints(): EndpointPublicView[] {
    return Array.from(this.endpoints.values()).map((s) => this.toPublicView(s));
  }

  private toPublicView(
    state: EndpointRuntimeState,
    replacedEndpointId?: string,
  ): EndpointPublicView {
    const r = state.record;
    return {
      id: r.id,
      name: r.name,
      baseUrl: r.baseUrl,
      enabled: r.enabled,
      hasApiKey: r.hasApiKey,
      ...(r.privateTunnelId ? { privateTunnel: true } : {}),
      status: r.enabled ? state.status : "disabled",
      ...(state.lastError ? { lastError: state.lastError } : {}),
      ...(state.lastErrorCode ? { lastErrorCode: state.lastErrorCode } : {}),
      ...(state.latencyMs !== undefined ? { latencyMs: state.latencyMs } : {}),
      ...(r.nodeId ? { nodeId: r.nodeId } : {}),
      ...(r.hostname ? { hostname: r.hostname } : {}),
      ...((state.version ?? r.version)
        ? { version: state.version ?? r.version }
        : {}),
      ...(r.platform ? { platform: r.platform } : {}),
      ...(r.pathSeparator ? { pathSeparator: r.pathSeparator } : {}),
      ...(r.features ? { features: r.features } : {}),
      ...(r.pendingVerification ? { pendingVerification: true } : {}),
      ...(replacedEndpointId ? { replacedEndpointId } : {}),
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  private buildStatusEvent(state: EndpointRuntimeState): EndpointStatusEvent {
    const r = state.record;
    return {
      endpointId: r.id,
      hasApiKey: r.hasApiKey,
      privateTunnel: !!r.privateTunnelId,
      pendingVerification: !!r.pendingVerification,
      status: r.enabled ? state.status : "disabled",
      ...(state.latencyMs !== undefined ? { latencyMs: state.latencyMs } : {}),
      ...(state.lastError ? { lastError: state.lastError } : {}),
      ...(state.lastErrorCode ? { lastErrorCode: state.lastErrorCode } : {}),
      ...(r.nodeId || r.hostname || r.platform || state.version
        ? {
            node: {
              ...(r.nodeId ? { nodeId: r.nodeId } : {}),
              ...(r.hostname ? { hostname: r.hostname } : {}),
              ...((state.version ?? r.version)
                ? { version: state.version ?? r.version }
                : {}),
              ...(r.platform
                ? { platform: r.platform as NodeJS.Platform }
                : {}),
              ...(r.pathSeparator ? { pathSeparator: r.pathSeparator } : {}),
              ...(r.features ? { features: r.features } : {}),
            },
          }
        : {}),
    };
  }

  private setEndpointStatus(
    state: EndpointRuntimeState,
    status: EndpointStatus,
    details?: {
      lastError?: string;
      lastErrorCode?: string;
      latencyMs?: number;
    },
  ): void {
    state.status = status;
    state.lastError = details?.lastError;
    state.lastErrorCode = details?.lastErrorCode;
    if (details?.latencyMs !== undefined) {
      state.latencyMs = details.latencyMs;
    }
    if (status === "disabled") {
      state.lastWakeAttemptAt = undefined;
    }
    if (status === "connected" || status === "disabled") {
      if (state.liveReadRecoveryTimer) {
        clearTimeout(state.liveReadRecoveryTimer);
        state.liveReadRecoveryTimer = undefined;
      }
      state.liveReadRecoveryAttempt = 0;
    }
    if (status !== "connected") {
      // Require a fresh §3.4 handshake before transmitting credentials again
      // after any degraded, offline, auth, or disabled transition.
      state.verifiedTicket = undefined;
      state.verifiedNodeId = undefined;
      state.verifiedBaseUrl = undefined;
    }
    this.broadcast({
      event: "endpoint_status",
      data: this.buildStatusEvent(state),
    });
  }

  private safeEmitToListener(
    listener: EndpointEventListener,
    frame: EndpointManagerEvent,
  ): void {
    try {
      listener(frame);
    } catch (err) {
      logger.debug("EndpointManager listener error:", err);
    }
  }

  private broadcast(frame: EndpointManagerEvent): void {
    for (const listener of Array.from(this.federatedListeners)) {
      this.safeEmitToListener(listener, frame);
    }
  }

  private consumeProbeToken(): void {
    const now = this.now();
    const cutoff = now - PROBE_RATE_LIMIT_WINDOW_MS;
    while (
      this.probeTimestamps.length > 0 &&
      this.probeTimestamps[0]! <= cutoff
    ) {
      this.probeTimestamps.shift();
    }
    if (this.probeTimestamps.length >= PROBE_RATE_LIMIT_CAPACITY) {
      throw new EndpointOperationError(
        429,
        "rate_limited",
        "Too many endpoint probe attempts; please wait a moment and try again",
      );
    }
    this.probeTimestamps.push(now);
  }

  private async readEndpointSecret(
    record: StoredEndpointRecord,
  ): Promise<string | undefined> {
    if (!record.hasApiKey) {
      return undefined;
    }
    if (!record.secretRef || !this.context.secrets) {
      throw new EndpointOperationError(
        503,
        "endpoint_secret_locked",
        "Local SecretStorage is locked or missing the saved API key for this endpoint. Re-save the endpoint key to restore access.",
      );
    }
    const key = makeSecretKey(record.id, record.secretRef);
    const cached = this.secretCache.get(key);
    if (cached !== undefined) {
      return cached;
    }

    let raw: string | undefined;
    try {
      raw = await this.context.secrets.get(key);
    } catch (err) {
      logger.error(
        `Failed to read SecretStorage key for endpoint "${record.id}":`,
        err,
      );
      throw new EndpointOperationError(
        503,
        "endpoint_secret_locked",
        "Local SecretStorage is locked. Unlock VS Code secret storage or re-save the endpoint API key.",
      );
    }

    if (!raw) {
      throw new EndpointOperationError(
        503,
        "endpoint_secret_locked",
        "Saved API key for this endpoint is missing from SecretStorage. Edit the endpoint and re-enter its Admin API Key.",
      );
    }

    const parsed = SECRET_ENVELOPE_SCHEMA.safeParse(parseJsonSafe(raw));
    if (!parsed.success || parsed.data.baseUrl !== record.baseUrl) {
      throw new EndpointOperationError(
        503,
        "endpoint_secret_locked",
        "Saved API key binding does not match this endpoint URL. Edit the endpoint and re-enter its Admin API Key.",
      );
    }

    this.secretCache.set(key, parsed.data.apiKey);
    return parsed.data.apiKey;
  }

  private async storeEndpointSecret(
    endpointId: string,
    secretRef: string,
    baseUrl: string,
    apiKey: string,
  ): Promise<void> {
    if (!this.context.secrets) {
      throw new EndpointOperationError(
        503,
        "endpoint_secret_locked",
        "VS Code SecretStorage is unavailable",
      );
    }
    const key = makeSecretKey(endpointId, secretRef);
    const envelope: StoredSecretEnvelope = { v: 1, baseUrl, apiKey };
    try {
      await this.context.secrets.store(key, JSON.stringify(envelope));
      this.secretCache.set(key, apiKey);
    } catch (err) {
      logger.error(
        `Failed to store SecretStorage key for endpoint "${endpointId}":`,
        err,
      );
      throw new EndpointOperationError(
        503,
        "endpoint_secret_locked",
        "Failed to save endpoint API key in VS Code SecretStorage",
      );
    }
  }

  private async deleteEndpointSecret(
    endpointId: string,
    secretRef: string | undefined,
  ): Promise<string | undefined> {
    if (!secretRef || !this.context.secrets) {
      return undefined;
    }
    const key = makeSecretKey(endpointId, secretRef);
    this.secretCache.delete(key);
    try {
      await this.context.secrets.delete(key);
      return undefined;
    } catch (err) {
      logger.warn(
        `Failed to delete SecretStorage key for endpoint "${endpointId}":`,
        err,
      );
      return "Endpoint was removed, but its previous key could not be deleted from SecretStorage";
    }
  }

  private async tunnelTicket(
    origin: string,
    rejected?: TunnelTicket,
    savedPrivateTunnel = false,
    allowInteractiveSignInPrompt = false,
  ) {
    try {
      return await this.tunnels.ticket(origin, rejected);
    } catch (err) {
      if (err instanceof TunnelAccessError) {
        if (err.code === "tunnel_port_not_found") {
          if (savedPrivateTunnel) {
            throw new EndpointOperationError(
              502,
              "tunnel_offline",
              SAVED_TUNNEL_OFFLINE_MESSAGE,
            );
          }
          throw new EndpointOperationError(
            502,
            "tunnel_address_mismatch",
            err.message,
          );
        }
        if (
          err.code === "tunnel_sign_in_required" &&
          allowInteractiveSignInPrompt
        ) {
          const reason = err.signInReason ?? "missing_session";
          this.signInWanted = true;
          this.tunnels.requestSignInPrompt({
            reason,
            canApply: () => !this.stopped,
            onSignedIn: () => this.resetPrivateAuthentication("github"),
          });
          throw new EndpointOperationError(
            502,
            "tunnel_sign_in_required",
            signInRequiredMessage(true, reason),
            { awaitingSignIn: true },
          );
        }
        throw new EndpointOperationError(502, err.code, err.message);
      }
      throw err;
    }
  }

  private tunnelHeaders(ticket?: TunnelTicket): Record<string, string> {
    return ticket ? { "X-Tunnel-Authorization": `tunnel ${ticket.token}` } : {};
  }

  private probeHealth(
    baseUrl: string,
    ticket?: TunnelTicket,
    signal?: AbortSignal,
  ) {
    return safePeerJsonRequest(
      {
        baseUrl,
        path: "/health",
        method: "GET",
        headers: {
          "X-AM-Peer-Hop": "1",
          ...this.tunnelHeaders(ticket),
        },
        timeoutMs: HEALTH_TIMEOUT_MS,
        maxBodyBytes: HEALTH_MAX_BYTES,
        signal,
      },
      this.transportOptions,
    );
  }

  private async classifyTunnelAuthResponse(
    response: PeerResponseHead,
    ticket: TunnelTicket | undefined,
    signal?: AbortSignal,
  ): Promise<"rejected" | "inconclusive" | "peer"> {
    if (!ticket || !response.target || signal?.aborted) {
      return "peer";
    }
    if (tunnelProblem(response)?.code === "tunnel_auth_required") {
      return "rejected";
    }
    if (response.status !== 401 && response.status !== 403) {
      return "peer";
    }
    const health = await this.probeHealth(
      response.target.baseUrl,
      ticket,
      signal,
    ).catch(() => undefined);
    if (!health) {
      return "inconclusive";
    }
    if (tunnelProblem(health, true)?.code === "tunnel_auth_required") {
      return "rejected";
    }
    // Only classify as a peer-level 401/403 once `/health` returns an
    // authoritative HTTP 200 Agent Maestro body; 429/5xx/gateway HTML/other
    // non-200 health responses are inconclusive and should retry with backoff.
    if (
      health.status !== 200 ||
      tunnelProblem(health, true) ||
      !HEALTH_BODY_SCHEMA.safeParse(parseJsonSafe(health.bodyText)).success
    ) {
      return "inconclusive";
    }
    return "peer";
  }

  /** A peer can return 401/403 for AM credentials or workspace policy as well. */
  private async rejectedTicket(
    response: PeerResponseHead,
    ticket: TunnelTicket | undefined,
    signal?: AbortSignal,
  ) {
    return (
      (await this.classifyTunnelAuthResponse(response, ticket, signal)) ===
      "rejected"
    );
  }

  private buildPeerHeaders(
    apiKey: string | undefined,
    ticket?: TunnelTicket,
    extra?: Record<string, string>,
  ): Record<string, string> {
    const headers: Record<string, string> = {
      "X-AM-Peer-Hop": "1",
      ...this.tunnelHeaders(ticket),
      ...(extra ?? {}),
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    return headers;
  }

  /**
   * Resolves a Dev Tunnel origin silently via the host's signed-in VS Code
   * account without mutating `this.tunnels`. Returns `undefined` if the origin
   * is not a Dev Tunnel URL, already has a grant (unless `forceResolve` is set
   * for explicit Reconnect), or the provider does not support silent OBO.
   */
  private async resolveEphemeralTunnelSilent(
    origin: string,
    signal?: AbortSignal,
    options?: { forceResolve?: boolean },
  ): Promise<
    | {
        id: string;
        provider: TunnelAuthProvider;
        ticket: TunnelTicket;
        authGeneration: number;
      }
    | undefined
  > {
    const existingGrantId = this.tunnels.id(origin);
    if (
      !devTunnelAddress(origin) ||
      (!options?.forceResolve && existingGrantId)
    ) {
      return undefined;
    }
    const authGeneration = this.tunnels.generation;
    const effectiveSignal = signal ?? this.discovery.signal;
    try {
      // Bypass the 5s listing cache only when explicitly re-resolving an
      // already-bound origin (e.g. tunnel recreated under the same alias).
      const resolved = await this.tunnels.resolveEphemeral(
        origin,
        effectiveSignal,
        options?.forceResolve && existingGrantId
          ? { bypassCache: true }
          : undefined,
      );
      if (!resolved) {
        return undefined;
      }
      if (this.tunnels.generation !== authGeneration) {
        throw new EndpointOperationError(
          409,
          "endpoint_modified",
          "Private tunnel sign-in changed during the operation. Please try again.",
        );
      }
      return { ...resolved, authGeneration };
    } catch (err) {
      if (err instanceof TunnelAccessError) {
        const reason = err.signInReason ?? "missing_session";
        if (err.code === "tunnel_sign_in_required") {
          this.signInWanted = true;
          this.tunnels.requestSignInPrompt({
            reason,
            canApply: () => !this.stopped,
            onSignedIn: () => this.resetPrivateAuthentication("github"),
          });
        }
        throw new EndpointOperationError(
          502,
          err.code === "tunnel_port_not_found"
            ? "tunnel_address_mismatch"
            : err.code,
          err.code === "tunnel_sign_in_required"
            ? signInRequiredMessage(true, reason)
            : err.message,
          err.code === "tunnel_sign_in_required"
            ? { awaitingSignIn: true }
            : undefined,
        );
      }
      throw err;
    }
  }

  /**
   * Runs the §3.4 handshake with probe-first silent OBO:
   * - If a durable/pending grant exists (and `forceSilentObo` is not set), uses it.
   * - If `forceSilentObo` is set (explicit Reconnect or saved-key URL rotation),
   *   resolves a fresh ephemeral `connect` ticket before probing `/health`.
   * - Otherwise probes `/health` without a tunnel ticket first so public Dev Tunnels
   *   owned by the same GitHub account stay public and keyless-compatible; only on
   *   `tunnel_auth_required` does it silently acquire an ephemeral OBO ticket and retry.
   */
  private async runHandshakeWithSilentObo(
    normalized: NormalizedEndpointUrl,
    apiKey: string | undefined,
    options?: {
      signal?: AbortSignal;
      allowSilentTunnelObo?: boolean;
      allowTunnelSignInPrompt?: boolean;
      forceSilentObo?: boolean;
      requireHealthNodeId?: string;
      missingNodeHashErrorCode?:
        "api_key_required_on_url_change" | "confirmation_required";
      savedPrivateTunnel?: boolean;
    },
  ): Promise<{
    node: PodiumNodeInfo;
    latencyMs: number;
    ticket?: TunnelTicket;
    ephemeral?: {
      id: string;
      provider: TunnelAuthProvider;
      ticket: TunnelTicket;
      authGeneration: number;
    };
  }> {
    const isTunnel = Boolean(devTunnelAddress(normalized.baseUrl));
    const canObo = Boolean(options?.allowSilentTunnelObo && isTunnel);
    const allowSignInPrompt = Boolean(
      (options?.allowTunnelSignInPrompt ?? options?.allowSilentTunnelObo) &&
      isTunnel,
    );

    if (canObo && options?.forceSilentObo) {
      const ephemeral = await this.resolveEphemeralTunnelSilent(
        normalized.baseUrl,
        options.signal,
        { forceResolve: true },
      );
      const res = await this.runHandshake(normalized, apiKey, {
        signal: options.signal,
        ...(ephemeral ? { ephemeralTicket: ephemeral.ticket } : {}),
        ...(allowSignInPrompt ? { allowTunnelSignInPrompt: true } : {}),
        ...(options.requireHealthNodeId
          ? { requireHealthNodeId: options.requireHealthNodeId }
          : {}),
        ...(options.missingNodeHashErrorCode
          ? { missingNodeHashErrorCode: options.missingNodeHashErrorCode }
          : {}),
      });
      return { ...res, ephemeral };
    }

    try {
      return await this.runHandshake(normalized, apiKey, {
        signal: options?.signal,
        ...(allowSignInPrompt ? { allowTunnelSignInPrompt: true } : {}),
        ...(options?.requireHealthNodeId
          ? { requireHealthNodeId: options.requireHealthNodeId }
          : {}),
        ...(options?.missingNodeHashErrorCode
          ? { missingNodeHashErrorCode: options.missingNodeHashErrorCode }
          : {}),
        ...(options?.savedPrivateTunnel ? { savedPrivateTunnel: true } : {}),
      });
    } catch (err) {
      if (
        canObo &&
        !this.tunnels.id(normalized.baseUrl) &&
        err instanceof EndpointOperationError &&
        err.code === "tunnel_auth_required"
      ) {
        const ephemeral = await this.resolveEphemeralTunnelSilent(
          normalized.baseUrl,
          options?.signal,
        );
        if (!ephemeral) {
          throw err;
        }
        const res = await this.runHandshake(normalized, apiKey, {
          signal: options?.signal,
          ephemeralTicket: ephemeral.ticket,
          ...(options?.requireHealthNodeId
            ? { requireHealthNodeId: options.requireHealthNodeId }
            : {}),
          ...(options?.missingNodeHashErrorCode
            ? { missingNodeHashErrorCode: options.missingNodeHashErrorCode }
            : {}),
        });
        return { ...res, ephemeral };
      }
      throw err;
    }
  }

  /**
   * Executes the mandatory §3.4 two-step handshake:
   * 1) No AM credentials on `GET /health` with collapsed pre-auth error oracle
   * 2) Authenticated `GET /api/v1/podium/node` with `X-AM-Peer-Hop: 1`
   */
  private async runHandshake(
    normalized: NormalizedEndpointUrl,
    apiKey: string | undefined,
    options?: {
      signal?: AbortSignal;
      rejected?: TunnelTicket;
      noRenew?: boolean;
      /** One-shot ticket resolved via silent OBO without holding a grant slot. */
      ephemeralTicket?: TunnelTicket;
      /**
       * When set, `/health` must return a matching `nodeIdHash` BEFORE Step 2
       * transmits `Authorization: Bearer <apiKey>`. Used for saved-key reuse
       * on Private Dev Tunnel URL rotation and imported Private Dev Tunnel
       * `pendingVerification` checks so credentials never leave the host for an
       * unverified machine.
       */
      requireHealthNodeId?: string;
      /**
       * Error code to emit when `requireHealthNodeId` is set and the peer's
       * `/health` response omits `nodeIdHash` (or has no Private Dev Tunnel
       * ticket). Defaults to `api_key_required_on_url_change`; imported
       * `pendingVerification` records use `confirmation_required`.
       */
      missingNodeHashErrorCode?:
        "api_key_required_on_url_change" | "confirmation_required";
      /**
       * When true (runtime verification or saved Test of a saved Private Dev
       * Tunnel), maps `tunnel_port_not_found` from the management API and
       * `404`/`5xx` gateway responses with a cached ticket to retryable
       * `tunnel_offline` instead of terminal `auth_error`.
       */
      savedPrivateTunnel?: boolean;
      /**
       * When true (Admin-authenticated browser Test/Save), `tunnelTicket()`
       * triggers the host-side GitHub sign-in notification and returns
       * `awaitingSignIn: true` if an existing grant's token is missing or
       * rejected. Background verification/renewal leaves this false so it
       * stays silent.
       */
      allowTunnelSignInPrompt?: boolean;
    },
  ): Promise<{
    node: PodiumNodeInfo;
    latencyMs: number;
    ticket?: TunnelTicket;
  }> {
    const startedAt = this.now();

    const failCollapsedPreAuth = async (
      code: "endpoint_unreachable" | "proxy_unsupported",
      message: string,
      status: PeerHttpStatus = 502,
    ): Promise<never> => {
      if (code === "endpoint_unreachable" && this.probeErrorFloorMs > 0) {
        const elapsed = this.now() - startedAt;
        if (elapsed < this.probeErrorFloorMs) {
          await sleepMs(this.probeErrorFloorMs - elapsed);
        }
      }
      throw new EndpointOperationError(status, code, message);
    };

    const origin = normalized.baseUrl;
    const isEphemeral = options?.ephemeralTicket !== undefined;
    if (!isEphemeral && options?.rejected && !this.tunnels.id(origin)) {
      throw new EndpointOperationError(
        409,
        "endpoint_modified",
        "Private access changed. Test the endpoint again.",
      );
    }
    const ticket = isEphemeral
      ? options.ephemeralTicket
      : this.tunnels.id(origin)
        ? await this.tunnelTicket(
            origin,
            options?.rejected,
            Boolean(options?.savedPrivateTunnel),
            Boolean(options?.allowTunnelSignInPrompt),
          )
        : undefined;
    const renew = () =>
      this.runHandshake(normalized, apiKey, {
        ...options,
        rejected: ticket,
        noRenew: true,
      });
    let healthRes;
    try {
      healthRes = await this.probeHealth(origin, ticket, options?.signal);
    } catch (err) {
      if (err instanceof PeerSsrfError) {
        throw new EndpointOperationError(
          400,
          "endpoint_ip_blocked",
          err.message,
        );
      }
      if (err instanceof PeerTransportError && err.code === "ssrf_blocked") {
        throw new EndpointOperationError(
          400,
          "endpoint_ip_blocked",
          err.message,
        );
      }
      if (err instanceof PeerTransportError && err.code === "aborted") {
        throw err;
      }
      if (hasApplicableEnvProxy(normalized, this.transportOptions.env)) {
        await failCollapsedPreAuth(
          "proxy_unsupported",
          "Could not reach endpoint directly. HTTP_PROXY/HTTPS_PROXY tunneling is not supported for remote endpoints in this version.",
        );
      }
      await failCollapsedPreAuth(
        "endpoint_unreachable",
        "Could not reach an Agent Maestro server at this URL",
      );
    }

    if (options?.signal?.aborted) {
      throw new EndpointOperationError(
        503,
        "endpoints_unavailable",
        "Endpoint discovery stopped.",
      );
    }
    const gatewayError = tunnelProblem(healthRes!, true);
    if (gatewayError) {
      if (
        ticket &&
        !isEphemeral &&
        !options?.noRenew &&
        gatewayError.code === "tunnel_auth_required"
      ) {
        return renew();
      }
      if (
        options?.savedPrivateTunnel &&
        ticket &&
        gatewayError.code === "endpoint_unreachable" &&
        (healthRes!.status === 404 || healthRes!.status >= 500)
      ) {
        throw new EndpointOperationError(
          502,
          "tunnel_offline",
          SAVED_TUNNEL_OFFLINE_MESSAGE,
        );
      }
      throw gatewayError;
    }
    const status = healthRes!.status;
    if (status !== 200) {
      if (
        options?.savedPrivateTunnel &&
        ticket &&
        (status === 404 || status >= 500)
      ) {
        throw new EndpointOperationError(
          502,
          "tunnel_offline",
          SAVED_TUNNEL_OFFLINE_MESSAGE,
        );
      }
      await failCollapsedPreAuth(
        "endpoint_unreachable",
        "Could not reach an Agent Maestro server at this URL",
      );
    }

    const parsedHealth = HEALTH_BODY_SCHEMA.safeParse(
      parseJsonSafe(healthRes!.bodyText),
    );
    if (!parsedHealth.success) {
      await failCollapsedPreAuth(
        "endpoint_unreachable",
        "Could not reach an Agent Maestro server at this URL",
      );
    }

    if (options?.requireHealthNodeId) {
      const isPendingImport =
        options.missingNodeHashErrorCode === "confirmation_required";
      if (!ticket) {
        throw new EndpointOperationError(
          isPendingImport ? 502 : 400,
          isPendingImport
            ? "confirmation_required"
            : "api_key_required_on_url_change",
          isPendingImport
            ? "Imported endpoint requires Private Dev Tunnel authorization or manual key confirmation in Endpoints before sending saved credentials."
            : "Changing the endpoint URL requires providing a new Admin API Key or explicitly clearing the saved key.",
        );
      }
      const receivedHash = parsedHealth.data!.nodeIdHash;
      if (!receivedHash) {
        throw new EndpointOperationError(
          isPendingImport ? 502 : 400,
          isPendingImport
            ? "confirmation_required"
            : "api_key_required_on_url_change",
          isPendingImport
            ? "Imported endpoint did not provide a pre-auth node fingerprint (older Agent Maestro). Verify the URL and re-enter its Admin API Key in Endpoints to confirm."
            : "Remote host did not provide a pre-auth node fingerprint. Enter the remote Admin API Key once or update Agent Maestro on that machine.",
        );
      }
      if (receivedHash !== computeNodeIdHash(options.requireHealthNodeId)) {
        throw new EndpointOperationError(
          isPendingImport ? 502 : 409,
          "node_mismatch",
          isPendingImport
            ? "Imported endpoint URL resolved to a different Agent Maestro machine. Update or remove this endpoint before sending credentials."
            : "This URL belongs to a different Agent Maestro machine. Enter its Admin API Key explicitly to replace the endpoint.",
        );
      }
    }

    if (
      ticket &&
      (!apiKey || (!isEphemeral && this.tunnels.current(origin) !== ticket))
    ) {
      if (!apiKey) {
        throw new EndpointOperationError(
          502,
          "endpoint_admin_key_required",
          "The tunnel is reachable. Enter the remote Agent Maestro Admin API Key.",
        );
      }
      throw new EndpointOperationError(
        409,
        "endpoint_modified",
        "Private access changed. Test the connection again.",
      );
    }
    // Step 2: Authenticated node identity probe.
    let nodeRes;
    try {
      nodeRes = await safePeerJsonRequest(
        {
          baseUrl: normalized.baseUrl,
          path: "/api/v1/podium/node",
          method: "GET",
          headers: this.buildPeerHeaders(apiKey, ticket),
          timeoutMs: this.jsonTimeoutMs,
          maxBodyBytes: DEFAULT_JSON_MAX_BYTES,
          signal: options?.signal,
        },
        this.transportOptions,
      );
    } catch (err) {
      throw this.mapTransportError(err, false, normalized);
    }

    if (await this.rejectedTicket(nodeRes, ticket, options?.signal)) {
      if (!isEphemeral && !options?.noRenew) {
        return renew();
      }
      throw new EndpointOperationError(
        502,
        "tunnel_auth_required",
        "Sign in or allow Dev Tunnels access in VS Code on the Podium host.",
      );
    }
    const nodeGate = tunnelProblem(nodeRes);
    if (nodeGate) {
      if (
        options?.savedPrivateTunnel &&
        ticket &&
        nodeGate.code === "endpoint_unreachable" &&
        (nodeRes.status === 404 || nodeRes.status >= 500)
      ) {
        throw new EndpointOperationError(
          502,
          "tunnel_offline",
          SAVED_TUNNEL_OFFLINE_MESSAGE,
        );
      }
      throw nodeGate;
    }
    if (nodeRes.status !== 200) {
      if (nodeRes.status === 404) {
        throw new EndpointOperationError(
          502,
          "endpoint_incompatible",
          "Remote Agent Maestro does not support multi-endpoint peering yet. Update the remote host to v3.",
        );
      }
      throw this.mapUpstreamHttpError(nodeRes, undefined);
    }

    const rawNodeBody = parseJsonSafe(nodeRes.bodyText);
    // Check protocolVersion BEFORE full schema validation so a future peer that
    // changes both protocolVersion and descriptor fields still surfaces clear
    // upgrade guidance instead of retrying `endpoint_invalid_response`.
    if (
      rawNodeBody &&
      typeof rawNodeBody === "object" &&
      !Array.isArray(rawNodeBody) &&
      "protocolVersion" in rawNodeBody
    ) {
      const rawProto = (rawNodeBody as { protocolVersion?: unknown })
        .protocolVersion;
      if (
        typeof rawProto === "number" &&
        Number.isInteger(rawProto) &&
        rawProto > 0 &&
        rawProto !== SUPPORTED_PODIUM_PROTOCOL_VERSION
      ) {
        const rawHostname = (rawNodeBody as { hostname?: unknown }).hostname;
        const peerName =
          typeof rawHostname === "string" && rawHostname.trim()
            ? rawHostname.trim()
            : normalized.host;
        const upgradeHint =
          rawProto > SUPPORTED_PODIUM_PROTOCOL_VERSION
            ? `Remote host "${peerName}" uses Podium protocol v${rawProto}. Update Agent Maestro on this Podium host, then run Test Connection.`
            : `Remote host "${peerName}" uses an unsupported Podium protocol v${rawProto}. Update Agent Maestro on "${peerName}", then run Test Connection.`;
        throw new EndpointOperationError(
          502,
          "endpoint_incompatible",
          upgradeHint,
        );
      }
    }

    const parsedNode = PodiumNodeInfoSchema.safeParse(rawNodeBody);
    if (!parsedNode.success) {
      throw new EndpointOperationError(
        502,
        "endpoint_invalid_response",
        "Remote endpoint returned an invalid Podium node descriptor",
      );
    }

    if (ticket && !parsedNode.data.authRequired) {
      throw new EndpointOperationError(
        502,
        "endpoint_admin_key_required",
        "Set an Admin API Key on the remote Agent Maestro before pairing through this private tunnel.",
      );
    }
    if (ticket && !isEphemeral && this.tunnels.current(origin) !== ticket) {
      throw new EndpointOperationError(
        409,
        "endpoint_modified",
        "Private access changed during the test. Try again.",
      );
    }
    const latencyMs = Math.max(0, this.now() - startedAt);
    return {
      node: parsedNode.data as PodiumNodeInfo,
      ticket,
      latencyMs,
    };
  }

  private mapTransportError(
    err: unknown,
    isMutation: boolean,
    target?: NormalizedEndpointUrl,
  ): EndpointOperationError {
    if (err instanceof EndpointOperationError) {
      return err;
    }
    if (err instanceof EndpointUrlValidationError) {
      return new EndpointOperationError(400, err.code, err.message);
    }
    if (err instanceof PeerSsrfError) {
      return new EndpointOperationError(
        400,
        "endpoint_ip_blocked",
        err.message,
      );
    }
    if (err instanceof PeerTransportError) {
      if (err.code === "ssrf_blocked") {
        return new EndpointOperationError(
          400,
          "endpoint_ip_blocked",
          err.message,
        );
      }
      if (
        isMutation &&
        err.afterDispatch &&
        (err.code === "timeout" || err.code === "network_error")
      ) {
        return new EndpointOperationError(
          504,
          "endpoint_outcome_unknown",
          "Remote endpoint timed out or disconnected after receiving the request. Check the session list before retrying.",
        );
      }
      if (err.code === "response_too_large") {
        return new EndpointOperationError(
          502,
          "endpoint_invalid_response",
          err.message,
        );
      }
      if (
        target &&
        err.code === "network_error" &&
        !err.afterDispatch &&
        hasApplicableEnvProxy(target, this.transportOptions.env)
      ) {
        return new EndpointOperationError(
          502,
          "proxy_unsupported",
          "Could not reach endpoint directly. HTTP_PROXY/HTTPS_PROXY tunneling is not supported in this version.",
        );
      }
      return new EndpointOperationError(
        502,
        "endpoint_unreachable",
        err.message || "Remote endpoint is unreachable",
      );
    }
    return new EndpointOperationError(
      502,
      "endpoint_unreachable",
      err instanceof Error ? err.message : "Remote endpoint is unreachable",
    );
  }

  private mapUpstreamHttpError(
    res: {
      status: number;
      headers: Record<string, string | string[] | undefined>;
      bodyText: string;
      target?: NormalizedEndpointUrl;
    },
    endpointId: string | undefined,
  ): EndpointOperationError {
    const status = res.status;
    const gatewayError = tunnelProblem(res);
    if (gatewayError) {
      const peer = endpointId ? this.endpoints.get(endpointId) : undefined;
      if (
        peer?.record.privateTunnelId &&
        gatewayError.code === "endpoint_unreachable" &&
        (status === 404 || status >= 500)
      ) {
        return new EndpointOperationError(
          502,
          "tunnel_offline",
          SAVED_TUNNEL_OFFLINE_MESSAGE,
        );
      }
      return gatewayError;
    }

    const parsedBody = REMOTE_ERROR_BODY_SCHEMA.safeParse(
      parseJsonSafe(res.bodyText),
    );
    const body = parsedBody.success ? parsedBody.data : undefined;
    const bodyMessage = body?.message?.trim();
    const message = bodyMessage || `Remote endpoint returned HTTP ${status}`;
    const code = body?.code?.trim();
    const rewrittenSessionId =
      endpointId && body?.sessionId
        ? rewriteLocalSessionId(endpointId, body.sessionId)
        : undefined;

    if (status === 404 && !bodyMessage && !code) {
      const peer = endpointId ? this.endpoints.get(endpointId) : undefined;
      const peerLabel = peer?.record.name ?? "remote host";
      const peerVersion = peer?.version ?? peer?.record.version;
      const versionSuffix = peerVersion ? ` (v${peerVersion})` : "";
      return new EndpointOperationError(
        501,
        "endpoint_feature_unsupported",
        `Remote host "${peerLabel}"${versionSuffix} does not support this feature. Update Agent Maestro on that machine.`,
      );
    }

    if (status === 401) {
      return new EndpointOperationError(
        502,
        "endpoint_auth_failed",
        "Remote endpoint rejected the Admin API Key. Check the key in Endpoints settings.",
      );
    }

    if (status === 403) {
      if (
        code === "workspace_forbidden" ||
        code === "preview_outside_workspace"
      ) {
        return new EndpointOperationError(403, code, message);
      }
      if (code === "host_not_allowed" || message === "Host not allowed") {
        return new EndpointOperationError(
          502,
          "endpoint_host_rejected",
          "Remote host rejected the Host header. Update the remote Agent Maestro or add this host to proxyServerCorsOrigins.",
        );
      }
      if (
        code === "forbidden" ||
        message.toLowerCase().includes("admin api key")
      ) {
        return new EndpointOperationError(
          502,
          "endpoint_admin_key_required",
          "Remote host requires an Admin API Key. Run 'Agent Maestro: Set Admin API Key' on the remote host.",
        );
      }
      return new EndpointOperationError(
        502,
        "endpoint_auth_failed",
        `Remote endpoint denied access: ${message}`,
      );
    }

    if (status === 503) {
      if (
        message.toLowerCase().includes("secret storage") ||
        code === "locked"
      ) {
        return new EndpointOperationError(
          502,
          "endpoint_secret_locked",
          "Remote host SecretStorage is locked. Unlock it on the remote VS Code window.",
        );
      }
      return new EndpointOperationError(
        503,
        code ?? "runtime_unavailable",
        message,
        rewrittenSessionId ? { sessionId: rewrittenSessionId } : undefined,
      );
    }

    if (status === 400 || status === 404 || status === 409) {
      return new EndpointOperationError(
        status,
        code ?? (status === 404 ? "session_not_found" : "remote_error"),
        message,
        rewrittenSessionId ? { sessionId: rewrittenSessionId } : undefined,
      );
    }

    if (status === 429) {
      return new EndpointOperationError(429, code ?? "rate_limited", message);
    }

    return new EndpointOperationError(
      502,
      "endpoint_unreachable",
      `Remote endpoint failed with HTTP ${status}`,
    );
  }

  private assertNoSelfOrDuplicateNode(
    remoteNodeId: string,
    excludeEndpointId?: string,
  ): void {
    if (remoteNodeId === this.nodeId) {
      throw new EndpointOperationError(
        400,
        "self_endpoint",
        "Cannot add this local Agent Maestro instance as a remote endpoint",
      );
    }
    for (const state of this.endpoints.values()) {
      if (state.record.id === excludeEndpointId) {
        continue;
      }
      if (state.record.nodeId && state.record.nodeId === remoteNodeId) {
        throw new EndpointOperationError(
          409,
          "duplicate_node",
          `This machine is already registered as "${state.record.name}"`,
        );
      }
    }
  }

  private assertNoDuplicateBaseUrl(
    normalizedBaseUrl: string,
    excludeEndpointId?: string,
  ): void {
    for (const state of this.endpoints.values()) {
      if (state.record.id === excludeEndpointId) {
        continue;
      }
      if (state.record.baseUrl === normalizedBaseUrl) {
        throw new EndpointOperationError(
          409,
          "duplicate_endpoint",
          `An endpoint with URL "${normalizedBaseUrl}" is already configured`,
        );
      }
    }
  }

  async testCandidateEndpoint(
    input: {
      baseUrl: string;
      apiKey?: string;
    },
    options?: { allowSilentTunnelObo?: boolean },
  ): Promise<EndpointTestResult> {
    this.consumeProbeToken();
    let normalized: NormalizedEndpointUrl;
    try {
      normalized = normalizeAndValidateEndpointUrl(
        devTunnelAddress(input.baseUrl)?.origin ?? input.baseUrl,
      );
    } catch (err) {
      if (err instanceof PeerSsrfError) {
        return { ok: false, code: "endpoint_ip_blocked", message: err.message };
      }
      return {
        ok: false,
        code:
          err instanceof EndpointUrlValidationError
            ? err.code
            : "invalid_endpoint_url",
        message: err instanceof Error ? err.message : "Invalid endpoint URL",
      };
    }

    try {
      const apiKey = input.apiKey?.trim() || undefined;
      const { node, latencyMs } = await this.runHandshakeWithSilentObo(
        normalized,
        apiKey,
        {
          signal: this.discovery.signal,
          allowSilentTunnelObo: options?.allowSilentTunnelObo,
        },
      );
      if (node.nodeId === this.nodeId) {
        return {
          ok: false,
          code: "self_endpoint",
          message:
            "Cannot add this local Agent Maestro instance as a remote endpoint",
          latencyMs,
        };
      }
      const unauthenticatedRemoteWarning =
        !node.authRequired && !normalized.isLoopback;
      return {
        ok: true,
        node,
        latencyMs,
        ...(unauthenticatedRemoteWarning
          ? { unauthenticatedRemoteWarning: true }
          : {}),
      };
    } catch (err) {
      if (err instanceof EndpointOperationError) {
        return {
          ok: false,
          code: err.code,
          message: err.message,
          ...(err.awaitingSignIn ? { awaitingSignIn: true } : {}),
        };
      }
      return {
        ok: false,
        code: "endpoint_unreachable",
        message: err instanceof Error ? err.message : "Failed to test endpoint",
      };
    }
  }

  async testSavedEndpoint(
    endpointId: string,
    options?: {
      baseUrl?: string;
      apiKey?: string;
      clearApiKey?: boolean;
      reconnectPrivateTunnel?: boolean;
      dryRun?: boolean;
      allowSilentTunnelObo?: boolean;
    },
  ): Promise<EndpointTestResult> {
    const state = this.endpoints.get(endpointId);
    if (!state) {
      throw new EndpointOperationError(
        404,
        "endpoint_not_found",
        "Endpoint not found",
      );
    }
    this.consumeProbeToken();

    // Snapshot record, URL, generation, and live SSE open epoch atomically
    // BEFORE any async await so a concurrent PATCH or upstream SSE recovery
    // cannot be clobbered by a stale probe failure.
    const snapshotRecord: StoredEndpointRecord = { ...state.record };
    const startGen = state.generation;
    const startSseOpenEpoch = state.sseOpenEpoch;
    const isStillCurrent = () =>
      this.endpoints.get(endpointId) === state &&
      state.generation === startGen &&
      state.record.baseUrl === snapshotRecord.baseUrl &&
      state.record.secretRef === snapshotRecord.secretRef;

    let candidateNormalized: NormalizedEndpointUrl | undefined;
    if (options?.baseUrl !== undefined) {
      try {
        candidateNormalized = normalizeAndValidateEndpointUrl(
          devTunnelAddress(options.baseUrl)?.origin ?? options.baseUrl,
        );
      } catch (err) {
        if (err instanceof PeerSsrfError) {
          return {
            ok: false,
            code: "endpoint_ip_blocked",
            message: err.message,
          };
        }
        return {
          ok: false,
          code:
            err instanceof EndpointUrlValidationError
              ? err.code
              : "invalid_endpoint_url",
          message: err instanceof Error ? err.message : "Invalid endpoint URL",
        };
      }
    }

    const isUrlRotation =
      candidateNormalized !== undefined &&
      candidateNormalized.baseUrl !== snapshotRecord.baseUrl;
    const overrideKeyProvided =
      options?.apiKey !== undefined && options.apiKey.trim().length > 0;
    const overrideClearKey = Boolean(options?.clearApiKey);
    const isNonMutatingCandidateProbe =
      Boolean(options?.dryRun) ||
      isUrlRotation ||
      overrideKeyProvided ||
      overrideClearKey;

    if (isUrlRotation) {
      try {
        this.assertNoDuplicateBaseUrl(candidateNormalized!.baseUrl, endpointId);
      } catch (err) {
        if (err instanceof EndpointOperationError) {
          return { ok: false, code: err.code, message: err.message };
        }
        throw err;
      }
    }

    let apiKey: string | undefined;
    if (overrideClearKey) {
      apiKey = undefined;
    } else if (overrideKeyProvided) {
      apiKey = options!.apiKey!.trim();
    } else {
      try {
        apiKey = await this.readEndpointSecret(snapshotRecord);
      } catch (err) {
        if (err instanceof EndpointOperationError) {
          if (
            !isNonMutatingCandidateProbe &&
            isStillCurrent() &&
            state.record.enabled
          ) {
            this.setEndpointStatus(state, "secret_locked", {
              lastError: err.message,
              lastErrorCode: err.code,
            });
          }
          throw err;
        }
        throw err;
      }
    }

    if (!isStillCurrent()) {
      throw new EndpointOperationError(
        409,
        "endpoint_modified",
        "Endpoint configuration changed while preparing connection test; please retry",
      );
    }

    // Non-mutating verification path for Edit-mode URL rotation or key edit
    // so Test matches Save's exact reconnect & identity policy without
    // persisting or altering the saved endpoint's live status.
    if (isNonMutatingCandidateProbe) {
      const targetNormalized =
        candidateNormalized ??
        normalizeAndValidateEndpointUrl(snapshotRecord.baseUrl);
      const reusingSavedKeyOnUrlChange =
        isUrlRotation &&
        snapshotRecord.hasApiKey &&
        !overrideKeyProvided &&
        !overrideClearKey;
      if (reusingSavedKeyOnUrlChange) {
        if (
          !snapshotRecord.nodeId ||
          !devTunnelAddress(targetNormalized.baseUrl)
        ) {
          return {
            ok: false,
            code: "api_key_required_on_url_change",
            message:
              "Changing the endpoint URL requires providing a new Admin API Key or explicitly clearing the saved key.",
          };
        }
      }
      const needsPendingHashGate = Boolean(
        snapshotRecord.pendingVerification &&
        snapshotRecord.hasApiKey &&
        !overrideKeyProvided &&
        !overrideClearKey,
      );
      if (needsPendingHashGate && !snapshotRecord.nodeId) {
        return {
          ok: false,
          code: "confirmation_required",
          message:
            "Imported endpoint is missing a pinned machine identity. Re-enter its Admin API Key in Endpoints to confirm.",
        };
      }
      const wantsReconnect = Boolean(
        options?.reconnectPrivateTunnel &&
        devTunnelAddress(targetNormalized.baseUrl),
      );
      const allowObo = Boolean(
        options?.allowSilentTunnelObo && (isUrlRotation || wantsReconnect),
      );
      const forceObo = Boolean(
        allowObo && (wantsReconnect || reusingSavedKeyOnUrlChange),
      );
      try {
        const { node, latencyMs } = await this.runHandshakeWithSilentObo(
          targetNormalized,
          apiKey,
          {
            signal: this.discovery.signal,
            allowSilentTunnelObo: allowObo,
            allowTunnelSignInPrompt: Boolean(options?.allowSilentTunnelObo),
            forceSilentObo: forceObo,
            ...((reusingSavedKeyOnUrlChange || needsPendingHashGate) &&
            snapshotRecord.nodeId
              ? {
                  requireHealthNodeId: snapshotRecord.nodeId,
                  ...(needsPendingHashGate && !reusingSavedKeyOnUrlChange
                    ? { missingNodeHashErrorCode: "confirmation_required" }
                    : {}),
                }
              : {}),
          },
        );
        if (!isStillCurrent()) {
          return {
            ok: false,
            code: "endpoint_modified",
            message:
              "Endpoint configuration changed while testing; please retry.",
            latencyMs,
          };
        }
        if (node.nodeId === this.nodeId) {
          return {
            ok: false,
            code: "self_endpoint",
            message:
              "Cannot connect to this local Agent Maestro instance as a remote endpoint",
            latencyMs,
          };
        }
        try {
          this.assertNoSelfOrDuplicateNode(node.nodeId, endpointId);
        } catch (err) {
          if (err instanceof EndpointOperationError) {
            return {
              ok: false,
              code: err.code,
              message: err.message,
              latencyMs,
            };
          }
          throw err;
        }
        if (
          (!isUrlRotation || reusingSavedKeyOnUrlChange) &&
          snapshotRecord.nodeId &&
          node.nodeId !== snapshotRecord.nodeId
        ) {
          return {
            ok: false,
            code: "node_mismatch",
            message: reusingSavedKeyOnUrlChange
              ? "This URL belongs to a different Agent Maestro machine. Enter its Admin API Key explicitly to replace the endpoint."
              : "Remote endpoint identity changed at this URL. Remove and re-add the endpoint or update its URL to pair the new machine.",
            latencyMs,
          };
        }
        return {
          ok: true,
          node,
          latencyMs,
          ...(!node.authRequired && !targetNormalized.isLoopback
            ? { unauthenticatedRemoteWarning: true }
            : {}),
        };
      } catch (err) {
        if (err instanceof EndpointOperationError) {
          return {
            ok: false,
            code: err.code,
            message: err.message,
            ...(err.awaitingSignIn ? { awaitingSignIn: true } : {}),
          };
        }
        return {
          ok: false,
          code: "endpoint_unreachable",
          message:
            err instanceof Error ? err.message : "Failed to test endpoint",
        };
      }
    }

    const normalized = normalizeAndValidateEndpointUrl(snapshotRecord.baseUrl);
    try {
      if (snapshotRecord.pendingVerification && snapshotRecord.hasApiKey) {
        if (!snapshotRecord.nodeId) {
          throw new EndpointOperationError(
            502,
            "confirmation_required",
            "Imported endpoint is missing a pinned machine identity. Re-enter its Admin API Key in Endpoints to confirm.",
          );
        }
      }
      // Explicit Reconnect Private Tunnel rebinds via silent OBO (including
      // re-resolving a recreated tunnelId at the same alias) without silently
      // undoing an intentional Disconnect on ordinary Test.
      const forceReconnect = Boolean(
        options?.reconnectPrivateTunnel &&
        options?.allowSilentTunnelObo &&
        devTunnelAddress(normalized.baseUrl),
      );
      const { node, latencyMs, ephemeral } =
        await this.runHandshakeWithSilentObo(normalized, apiKey, {
          signal: this.discovery.signal,
          allowSilentTunnelObo: forceReconnect,
          allowTunnelSignInPrompt: Boolean(options?.allowSilentTunnelObo),
          forceSilentObo: forceReconnect,
          savedPrivateTunnel:
            Boolean(snapshotRecord.privateTunnelId) && !forceReconnect,
          ...(snapshotRecord.pendingVerification &&
          snapshotRecord.hasApiKey &&
          snapshotRecord.nodeId
            ? {
                requireHealthNodeId: snapshotRecord.nodeId,
                missingNodeHashErrorCode: "confirmation_required" as const,
              }
            : {}),
        });
      if (node.nodeId === this.nodeId) {
        if (isStillCurrent() && state.record.enabled) {
          this.setEndpointStatus(state, "node_mismatch", {
            lastError: "Endpoint resolved to this local Agent Maestro instance",
            lastErrorCode: "self_endpoint",
            latencyMs,
          });
        }
        return {
          ok: false,
          code: "self_endpoint",
          message:
            "Cannot connect to this local Agent Maestro instance as a remote endpoint",
          latencyMs,
        };
      }
      if (snapshotRecord.nodeId && node.nodeId !== snapshotRecord.nodeId) {
        if (isStillCurrent() && state.record.enabled) {
          this.setEndpointStatus(state, "node_mismatch", {
            lastError:
              "Remote endpoint identity changed. Edit or re-pair this endpoint.",
            lastErrorCode: "node_mismatch",
            latencyMs,
          });
        }
        return {
          ok: false,
          code: "node_mismatch",
          message:
            "Remote endpoint identity changed. Edit or re-pair this endpoint.",
          latencyMs,
        };
      }
      if (
        !node.authRequired &&
        !normalized.isLoopback &&
        !(
          snapshotRecord.allowUnauthenticatedRemote &&
          snapshotRecord.allowUnauthenticatedBaseUrl === snapshotRecord.baseUrl
        )
      ) {
        if (isStillCurrent() && state.record.enabled) {
          this.setEndpointStatus(state, "auth_required_unconfirmed", {
            lastError:
              "Remote non-loopback endpoint has no Admin API Key configured.",
            lastErrorCode: "remote_auth_recommended",
            latencyMs,
          });
        }
        return {
          ok: false,
          code: "remote_auth_recommended",
          message:
            "Remote non-loopback endpoint does not require an Admin API Key. Configure an Admin API Key on the remote host or explicitly allow unauthenticated access.",
          latencyMs,
        };
      }

      await this.withMutationLock(async () => {
        if (!isStillCurrent()) {
          if (ephemeral) {
            throw new EndpointOperationError(
              409,
              "endpoint_modified",
              "Endpoint changed while reconnecting private tunnel access; please retry.",
            );
          }
          return;
        }
        if (ephemeral && this.tunnels.generation !== ephemeral.authGeneration) {
          throw new EndpointOperationError(
            409,
            "endpoint_modified",
            "Private tunnel sign-in changed while reconnecting; please try again.",
          );
        }
        if (state.record.nodeId && state.record.nodeId !== node.nodeId) {
          throw new EndpointOperationError(
            502,
            "node_mismatch",
            "Remote endpoint identity changed. Edit or re-pair this endpoint.",
          );
        }
        if (!state.record.nodeId) {
          this.assertNoSelfOrDuplicateNode(node.nodeId, endpointId);
        }
        const prevRecord = { ...state.record };
        if (ephemeral) {
          state.record.privateTunnelId = ephemeral.id;
          state.record.privateTunnelProvider = ephemeral.provider;
        }
        state.record.hostname = node.hostname;
        state.record.version = node.version;
        state.record.platform = node.platform;
        state.record.pathSeparator = node.pathSeparator;
        state.record.features = node.features;
        const clearedPendingVerification = Boolean(
          state.record.pendingVerification,
        );
        if (clearedPendingVerification) {
          state.record.pendingVerification = undefined;
        }
        if (!state.record.nodeId) {
          state.record.nodeId = node.nodeId;
        }
        try {
          await this.persistEndpoints();
        } catch (err) {
          state.record = prevRecord;
          throw err;
        }
        if (ephemeral) {
          const ticketStillValid =
            state.record.enabled &&
            this.tunnels.generation === ephemeral.authGeneration;
          this.tunnels.bind(
            normalized.baseUrl,
            ephemeral.id,
            false,
            ephemeral.provider,
            ticketStillValid ? ephemeral.ticket : undefined,
          );
          // Replacing the active grant/ticket via bind() invalidates any
          // concurrent in-flight probe or verification holding the previous
          // ticket reference so its stale `endpoint_modified` failure cannot
          // overwrite this newly reconnected endpoint's status. Always stop the
          // prior upstream SSE stream whenever generation advances so frames
          // are never dropped as stale and the recovery branch starts a fresh
          // stream under the new generation.
          state.generation++;
          this.stopEndpointUpstream(state);
          state.verifiedTicket = ticketStillValid
            ? ephemeral.ticket
            : undefined;
        }
        state.verifiedNodeId = node.nodeId;
        state.verifiedBaseUrl = state.record.baseUrl;
        state.version = node.version;
        if (state.record.enabled) {
          // Test verifies HTTP reachability. If a live subscription is due,
          // skip its backoff but let SSE headers confirm the recovery.
          if (this.federatedListeners.size && !state.sseConnected) {
            state.latencyMs = latencyMs;
            if (ephemeral || clearedPendingVerification) {
              this.broadcast({
                event: "endpoint_status",
                data: this.buildStatusEvent(state),
              });
            }
            if (!state.sseAbort) {
              this.startEndpointUpstream(state);
            }
          } else {
            this.setEndpointStatus(state, "connected", { latencyMs });
          }
        } else if (ephemeral || clearedPendingVerification) {
          this.broadcast({
            event: "endpoint_status",
            data: this.buildStatusEvent(state),
          });
        }
      });
      return {
        ok: true,
        node,
        latencyMs,
        ...(!node.authRequired && !normalized.isLoopback
          ? { unauthenticatedRemoteWarning: true }
          : {}),
      };
    } catch (err) {
      if (err instanceof EndpointOperationError) {
        const mappedStatus = this.errorCodeToStatus(err.code);
        const recoveredDuringProbe =
          state.sseConnected && state.sseOpenEpoch > startSseOpenEpoch;
        if (
          isStillCurrent() &&
          state.record.enabled &&
          !(mappedStatus === "unreachable" && recoveredDuringProbe)
        ) {
          this.setEndpointStatus(state, mappedStatus, {
            lastError: err.message,
            lastErrorCode: err.code,
          });
          if (
            mappedStatus === "unreachable" &&
            !this.isNonRetryableErrorCode(err.code) &&
            this.federatedListeners.size > 0
          ) {
            if (!state.sseAbort && !state.reconnectTimer) {
              this.scheduleReconnect(state, state.generation);
            } else if (state.sseConnected && !state.syncingSnapshot) {
              this.scheduleLiveReadRecovery(state, state.generation);
            }
          }
        }
        return {
          ok: false,
          code: err.code,
          message: err.message,
          ...(err.awaitingSignIn ? { awaitingSignIn: true } : {}),
        };
      }
      return {
        ok: false,
        code: "endpoint_unreachable",
        message: err instanceof Error ? err.message : "Failed to test endpoint",
      };
    }
  }

  async createEndpoint(
    input: {
      name: string;
      baseUrl: string;
      apiKey?: string;
      enabled?: boolean;
      allowUnauthenticatedRemote?: boolean;
    },
    options?: { allowSilentTunnelObo?: boolean },
  ): Promise<EndpointPublicView> {
    return this.withMutationLock(async () => {
      if (this.endpoints.size >= MAX_ENDPOINTS) {
        throw new EndpointOperationError(
          400,
          "max_endpoints_reached",
          `Maximum of ${MAX_ENDPOINTS} remote endpoints reached`,
        );
      }

      let normalized: NormalizedEndpointUrl;
      try {
        normalized = normalizeAndValidateEndpointUrl(
          devTunnelAddress(input.baseUrl)?.origin ?? input.baseUrl,
        );
      } catch (err) {
        throw this.mapTransportError(err, false);
      }

      this.assertNoDuplicateBaseUrl(normalized.baseUrl);
      this.consumeProbeToken();

      const trimmedApiKey = input.apiKey?.trim() || undefined;
      const { node, latencyMs, ephemeral } =
        await this.runHandshakeWithSilentObo(normalized, trimmedApiKey, {
          allowSilentTunnelObo: options?.allowSilentTunnelObo,
        });

      // Re-validate capacity, uniqueness, and tunnel auth generation immediately before commit.
      if (ephemeral && this.tunnels.generation !== ephemeral.authGeneration) {
        throw new EndpointOperationError(
          409,
          "endpoint_modified",
          "Private tunnel sign-in changed during pairing; please try again.",
        );
      }
      if (this.endpoints.size >= MAX_ENDPOINTS) {
        throw new EndpointOperationError(
          400,
          "max_endpoints_reached",
          `Maximum of ${MAX_ENDPOINTS} remote endpoints reached`,
        );
      }
      this.assertNoDuplicateBaseUrl(normalized.baseUrl);
      this.assertNoSelfOrDuplicateNode(node.nodeId);

      if (
        !node.authRequired &&
        !normalized.isLoopback &&
        !input.allowUnauthenticatedRemote
      ) {
        throw new EndpointOperationError(
          400,
          "remote_auth_recommended",
          "Remote non-loopback endpoint does not require an Admin API Key. Configure an Admin API Key on the remote host or explicitly allow unauthenticated access.",
        );
      }

      const id = this.allocateUniqueEndpointId();
      const nowIso = new Date(this.now()).toISOString();
      const enabled = input.enabled !== false;
      const hasApiKey = Boolean(trimmedApiKey);
      const secretRef = hasApiKey ? randomUUID() : undefined;

      if (hasApiKey && trimmedApiKey && secretRef) {
        await this.storeEndpointSecret(
          id,
          secretRef,
          normalized.baseUrl,
          trimmedApiKey,
        );
      }

      const privateTunnelId =
        ephemeral?.id ?? this.tunnels.id(normalized.baseUrl);
      const privateTunnelProvider = privateTunnelId
        ? (ephemeral?.provider ??
          this.tunnels.authProvider(normalized.baseUrl) ??
          "github")
        : undefined;

      const record: StoredEndpointRecord = {
        id,
        name: normalizeEndpointName(input.name),
        baseUrl: normalized.baseUrl,
        ...(privateTunnelId ? { privateTunnelId, privateTunnelProvider } : {}),
        enabled,
        hasApiKey,
        ...(secretRef ? { secretRef } : {}),
        ...(input.allowUnauthenticatedRemote && !normalized.isLoopback
          ? {
              allowUnauthenticatedRemote: true,
              allowUnauthenticatedBaseUrl: normalized.baseUrl,
            }
          : {}),
        nodeId: node.nodeId,
        hostname: node.hostname,
        version: node.version,
        platform: node.platform,
        pathSeparator: node.pathSeparator,
        ...(node.features ? { features: node.features } : {}),
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const state: EndpointRuntimeState = {
        record,
        generation: 1,
        syncVersion: 0,
        sseOpenEpoch: 0,
        status: enabled ? "connected" : "disabled",
        latencyMs,
        verifiedNodeId: enabled ? node.nodeId : undefined,
        verifiedBaseUrl: enabled ? record.baseUrl : undefined,
        verifiedTicket: enabled ? ephemeral?.ticket : undefined,
        version: node.version,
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

      this.endpoints.set(id, state);
      try {
        await this.persistEndpoints();
      } catch (err) {
        this.stopEndpointUpstream(state);
        this.endpoints.delete(id);
        if (secretRef) {
          await this.deleteEndpointSecret(id, secretRef);
        }
        throw err;
      }

      if (ephemeral) {
        const ticketStillValid =
          enabled && this.tunnels.generation === ephemeral.authGeneration;
        this.tunnels.bind(
          record.baseUrl,
          ephemeral.id,
          false,
          ephemeral.provider,
          ticketStillValid ? ephemeral.ticket : undefined,
        );
        if (!ticketStillValid) {
          state.verifiedTicket = undefined;
        }
      } else {
        this.tunnels.save(record.baseUrl);
      }
      if (!enabled) {
        this.tunnels.reset(record.baseUrl);
      }
      this.broadcast({
        event: "endpoint_status",
        data: this.buildStatusEvent(state),
      });

      if (enabled && this.federatedListeners.size > 0 && !this.stopped) {
        this.startEndpointUpstream(state);
      }

      return this.toPublicView(state);
    });
  }

  async updateEndpoint(
    endpointId: string,
    patch: {
      name?: string;
      baseUrl?: string;
      apiKey?: string;
      clearApiKey?: boolean;
      enabled?: boolean;
      allowUnauthenticatedRemote?: boolean;
      reconnectPrivateTunnel?: boolean;
    },
    options?: { allowSilentTunnelObo?: boolean },
  ): Promise<EndpointPublicView> {
    return this.withMutationLock(async () => {
      const existing = this.endpoints.get(endpointId);
      if (!existing) {
        throw new EndpointOperationError(
          404,
          "endpoint_not_found",
          "Endpoint not found",
        );
      }

      const oldRecord = existing.record;
      const nextName =
        patch.name !== undefined
          ? normalizeEndpointName(patch.name)
          : oldRecord.name;
      const nextEnabled =
        patch.enabled !== undefined ? patch.enabled : oldRecord.enabled;

      let nextNormalized: NormalizedEndpointUrl;
      try {
        nextNormalized = normalizeAndValidateEndpointUrl(
          patch.baseUrl !== undefined
            ? (devTunnelAddress(patch.baseUrl)?.origin ?? patch.baseUrl)
            : oldRecord.baseUrl,
        );
      } catch (err) {
        throw this.mapTransportError(err, false);
      }

      const urlChanged = nextNormalized.baseUrl !== oldRecord.baseUrl;
      if (urlChanged) {
        this.assertNoDuplicateBaseUrl(nextNormalized.baseUrl, endpointId);
      }

      const providedApiKey = patch.apiKey?.trim() || undefined;
      const clearApiKey = Boolean(patch.clearApiKey);
      const reusingSavedKeyOnUrlChange =
        urlChanged && oldRecord.hasApiKey && !providedApiKey && !clearApiKey;

      if (
        reusingSavedKeyOnUrlChange &&
        (!oldRecord.nodeId || !devTunnelAddress(nextNormalized.baseUrl))
      ) {
        throw new EndpointOperationError(
          400,
          "api_key_required_on_url_change",
          "Changing the endpoint URL requires providing a new Admin API Key or explicitly clearing the saved key.",
        );
      }

      let effectiveApiKey: string | undefined;
      let nextHasApiKey = oldRecord.hasApiKey;
      if (clearApiKey) {
        effectiveApiKey = undefined;
        nextHasApiKey = false;
      } else if (providedApiKey !== undefined) {
        effectiveApiKey = providedApiKey;
        nextHasApiKey = true;
      } else if (oldRecord.hasApiKey) {
        effectiveApiKey = await this.readEndpointSecret(oldRecord);
        nextHasApiKey = true;
      }

      const keyChanged = clearApiKey || providedApiKey !== undefined;
      const wantsReconnectTunnel = Boolean(
        patch.reconnectPrivateTunnel &&
        devTunnelAddress(nextNormalized.baseUrl),
      );
      const needsHandshake =
        urlChanged ||
        keyChanged ||
        wantsReconnectTunnel ||
        (patch.allowUnauthenticatedRemote !== undefined &&
          patch.allowUnauthenticatedRemote !==
            Boolean(oldRecord.allowUnauthenticatedRemote));

      let verifiedNode: PodiumNodeInfo | undefined;
      let latencyMs: number | undefined = existing.latencyMs;
      let ephemeral:
        | {
            id: string;
            provider: TunnelAuthProvider;
            ticket: TunnelTicket;
            authGeneration: number;
          }
        | undefined;

      if (needsHandshake) {
        this.consumeProbeToken();
        const allowObo = Boolean(
          options?.allowSilentTunnelObo && (urlChanged || wantsReconnectTunnel),
        );
        const forceObo = Boolean(
          allowObo && (wantsReconnectTunnel || reusingSavedKeyOnUrlChange),
        );
        const needsPendingHashGate = Boolean(
          oldRecord.pendingVerification &&
          oldRecord.hasApiKey &&
          !providedApiKey &&
          !clearApiKey,
        );
        if (needsPendingHashGate && !oldRecord.nodeId) {
          throw new EndpointOperationError(
            502,
            "confirmation_required",
            "Imported endpoint is missing a pinned machine identity. Re-enter its Admin API Key in Endpoints to confirm.",
          );
        }
        const handshake = await this.runHandshakeWithSilentObo(
          nextNormalized,
          effectiveApiKey,
          {
            allowSilentTunnelObo: allowObo,
            allowTunnelSignInPrompt: Boolean(options?.allowSilentTunnelObo),
            forceSilentObo: forceObo,
            ...((reusingSavedKeyOnUrlChange || needsPendingHashGate) &&
            oldRecord.nodeId
              ? {
                  requireHealthNodeId: oldRecord.nodeId,
                  ...(needsPendingHashGate && !reusingSavedKeyOnUrlChange
                    ? { missingNodeHashErrorCode: "confirmation_required" }
                    : {}),
                }
              : {}),
          },
        );
        verifiedNode = handshake.node;
        latencyMs = handshake.latencyMs;
        ephemeral = handshake.ephemeral;
        if (ephemeral && this.tunnels.generation !== ephemeral.authGeneration) {
          throw new EndpointOperationError(
            409,
            "endpoint_modified",
            "Private tunnel sign-in changed during update; please try again.",
          );
        }
        this.assertNoSelfOrDuplicateNode(verifiedNode.nodeId, endpointId);

        // Same-URL key/consent rotation AND saved-key reuse across a rotated
        // Dev Tunnel URL must NEVER silently rebind or store the old key for a
        // different machine identity.
        if (
          (!urlChanged || reusingSavedKeyOnUrlChange) &&
          oldRecord.nodeId &&
          verifiedNode.nodeId !== oldRecord.nodeId
        ) {
          throw new EndpointOperationError(
            409,
            "node_mismatch",
            reusingSavedKeyOnUrlChange
              ? "This URL belongs to a different Agent Maestro machine. Enter its Admin API Key explicitly to replace the endpoint."
              : "Remote endpoint identity changed at this URL. Remove and re-add the endpoint or update its URL to pair the new machine.",
          );
        }

        // URL change clears prior allowUnauthenticatedRemote consent unless explicitly re-confirmed.
        const effectiveAllowUnauth = urlChanged
          ? Boolean(patch.allowUnauthenticatedRemote)
          : patch.allowUnauthenticatedRemote !== undefined
            ? patch.allowUnauthenticatedRemote
            : Boolean(
                oldRecord.allowUnauthenticatedRemote &&
                oldRecord.allowUnauthenticatedBaseUrl ===
                  nextNormalized.baseUrl,
              );

        if (
          !verifiedNode.authRequired &&
          !nextNormalized.isLoopback &&
          !effectiveAllowUnauth
        ) {
          throw new EndpointOperationError(
            400,
            "remote_auth_recommended",
            "Remote non-loopback endpoint does not require an Admin API Key. Configure an Admin API Key on the remote host or explicitly allow unauthenticated access.",
          );
        }
      }

      const nowIso = new Date(this.now()).toISOString();
      const allowUnauth = urlChanged
        ? Boolean(patch.allowUnauthenticatedRemote) &&
          !nextNormalized.isLoopback
        : patch.allowUnauthenticatedRemote !== undefined
          ? patch.allowUnauthenticatedRemote && !nextNormalized.isLoopback
          : Boolean(
              oldRecord.allowUnauthenticatedRemote &&
              oldRecord.allowUnauthenticatedBaseUrl === nextNormalized.baseUrl,
            );

      const resolvedTunnelId =
        ephemeral?.id ?? this.tunnels.id(nextNormalized.baseUrl);
      const resolvedTunnelProvider = resolvedTunnelId
        ? (ephemeral?.provider ??
          this.tunnels.authProvider(nextNormalized.baseUrl) ??
          "github")
        : undefined;

      // If URL changed and the verified remote nodeId differs from the pinned
      // nodeId (or no nodeId was pinned yet), treat as endpoint replacement
      // with a fresh endpoint ID so stale deep links or delayed mutations for
      // machine A can never resolve to machine B.
      const identityChanged = Boolean(
        urlChanged &&
        verifiedNode &&
        (!oldRecord.nodeId || verifiedNode.nodeId !== oldRecord.nodeId),
      );

      if (identityChanged && verifiedNode) {
        const freshId = this.allocateUniqueEndpointId();
        const freshSecretRef =
          nextHasApiKey && effectiveApiKey ? randomUUID() : undefined;
        if (freshSecretRef && effectiveApiKey) {
          await this.storeEndpointSecret(
            freshId,
            freshSecretRef,
            nextNormalized.baseUrl,
            effectiveApiKey,
          );
        }

        const freshRecord: StoredEndpointRecord = {
          id: freshId,
          name: nextName,
          baseUrl: nextNormalized.baseUrl,
          ...(resolvedTunnelId
            ? {
                privateTunnelId: resolvedTunnelId,
                privateTunnelProvider: resolvedTunnelProvider,
              }
            : {}),
          enabled: nextEnabled,
          hasApiKey: nextHasApiKey,
          ...(freshSecretRef ? { secretRef: freshSecretRef } : {}),
          ...(allowUnauth
            ? {
                allowUnauthenticatedRemote: true,
                allowUnauthenticatedBaseUrl: nextNormalized.baseUrl,
              }
            : {}),
          nodeId: verifiedNode.nodeId,
          hostname: verifiedNode.hostname,
          version: verifiedNode.version,
          platform: verifiedNode.platform,
          pathSeparator: verifiedNode.pathSeparator,
          ...(verifiedNode.features ? { features: verifiedNode.features } : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
        };

        const freshState: EndpointRuntimeState = {
          record: freshRecord,
          generation: 1,
          syncVersion: 0,
          sseOpenEpoch: 0,
          status: nextEnabled ? "connected" : "disabled",
          latencyMs,
          verifiedNodeId: nextEnabled ? verifiedNode.nodeId : undefined,
          verifiedBaseUrl: nextEnabled ? freshRecord.baseUrl : undefined,
          verifiedTicket: nextEnabled ? ephemeral?.ticket : undefined,
          version: verifiedNode.version,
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

        // Commit globalState BEFORE retiring old streams/secrets so persistence
        // failures leave the existing endpoint completely intact.
        this.endpoints.delete(endpointId);
        this.endpoints.set(freshId, freshState);

        try {
          await this.persistEndpoints();
        } catch (err) {
          this.stopEndpointUpstream(freshState);
          this.endpoints.delete(freshId);
          this.endpoints.set(endpointId, existing);
          if (freshSecretRef) {
            await this.deleteEndpointSecret(freshId, freshSecretRef);
          }
          throw err;
        }

        this.tunnels.remove(oldRecord.baseUrl);
        if (ephemeral) {
          const ticketStillValid =
            nextEnabled && this.tunnels.generation === ephemeral.authGeneration;
          this.tunnels.bind(
            nextNormalized.baseUrl,
            ephemeral.id,
            false,
            ephemeral.provider,
            ticketStillValid ? ephemeral.ticket : undefined,
          );
          if (!ticketStillValid) {
            freshState.verifiedTicket = undefined;
          }
        } else {
          this.tunnels.save(nextNormalized.baseUrl);
        }
        if (!nextEnabled) {
          this.tunnels.reset(nextNormalized.baseUrl);
        }
        existing.generation++;
        this.stopEndpointUpstream(existing);
        await this.deleteEndpointSecret(oldRecord.id, oldRecord.secretRef);

        this.broadcast({
          event: "endpoint_removed",
          data: { endpointId: oldRecord.id },
        });
        this.broadcast({
          event: "endpoint_status",
          data: this.buildStatusEvent(freshState),
        });

        if (nextEnabled && this.federatedListeners.size > 0 && !this.stopped) {
          this.startEndpointUpstream(freshState);
        }
        return this.toPublicView(freshState, oldRecord.id);
      }

      // In-place update (same node or metadata/key/enabled change).
      const oldSecretRef = oldRecord.secretRef;
      let nextSecretRef = oldRecord.secretRef;
      let wroteNewSecret = false;

      if (clearApiKey) {
        nextSecretRef = undefined;
      } else if (
        (providedApiKey !== undefined || urlChanged) &&
        nextHasApiKey &&
        effectiveApiKey
      ) {
        nextSecretRef = randomUUID();
        await this.storeEndpointSecret(
          endpointId,
          nextSecretRef,
          nextNormalized.baseUrl,
          effectiveApiKey,
        );
        wroteNewSecret = true;
      }

      const nextRecord: StoredEndpointRecord = {
        ...oldRecord,
        name: nextName,
        baseUrl: nextNormalized.baseUrl,
        privateTunnelId: resolvedTunnelId,
        privateTunnelProvider: resolvedTunnelProvider,
        enabled: nextEnabled,
        hasApiKey: nextHasApiKey,
        ...(nextSecretRef
          ? { secretRef: nextSecretRef }
          : { secretRef: undefined }),
        allowUnauthenticatedRemote: allowUnauth ? true : undefined,
        allowUnauthenticatedBaseUrl: allowUnauth
          ? nextNormalized.baseUrl
          : undefined,
        nodeId: verifiedNode?.nodeId ?? oldRecord.nodeId,
        hostname: verifiedNode?.hostname ?? oldRecord.hostname,
        version: verifiedNode?.version ?? oldRecord.version,
        platform: verifiedNode?.platform ?? oldRecord.platform,
        pathSeparator: verifiedNode?.pathSeparator ?? oldRecord.pathSeparator,
        features: verifiedNode ? verifiedNode.features : oldRecord.features,
        pendingVerification: verifiedNode
          ? undefined
          : clearApiKey
            ? undefined
            : oldRecord.pendingVerification,
        updatedAt: nowIso,
      };

      const prevRecord = existing.record;
      existing.record = nextRecord;

      try {
        await this.persistEndpoints();
      } catch (err) {
        existing.record = prevRecord;
        if (wroteNewSecret && nextSecretRef) {
          await this.deleteEndpointSecret(endpointId, nextSecretRef);
        }
        throw err;
      }

      if (urlChanged) {
        this.tunnels.remove(oldRecord.baseUrl);
      }
      const ephemeralTicketValid = Boolean(
        ephemeral &&
        nextEnabled &&
        this.tunnels.generation === ephemeral.authGeneration,
      );
      if (ephemeral) {
        this.tunnels.bind(
          nextNormalized.baseUrl,
          ephemeral.id,
          false,
          ephemeral.provider,
          ephemeralTicketValid ? ephemeral.ticket : undefined,
        );
      } else if (urlChanged) {
        this.tunnels.save(nextNormalized.baseUrl);
      }
      if (!nextEnabled) {
        this.tunnels.reset(nextNormalized.baseUrl);
      }
      if (verifiedNode) {
        existing.verifiedTicket = ephemeralTicketValid
          ? ephemeral?.ticket
          : undefined;
        existing.verifiedNodeId = nextEnabled ? verifiedNode.nodeId : undefined;
        existing.verifiedBaseUrl = nextEnabled ? nextRecord.baseUrl : undefined;
        existing.version = verifiedNode.version;
        existing.latencyMs = latencyMs;
        existing.lastError = undefined;
        existing.lastErrorCode = undefined;
      }

      // Retire superseded secretRef AFTER globalState commit.
      if (oldSecretRef && oldSecretRef !== nextSecretRef) {
        await this.deleteEndpointSecret(endpointId, oldSecretRef);
      }

      // If renamed, refresh cached session labels so UI updates immediately.
      if (nextName !== prevRecord.name && existing.sessionsCache.length > 0) {
        existing.sessionsCache = existing.sessionsCache.map((s) => ({
          ...s,
          endpointName: nextName,
        }));
        if (existing.subagentSessionsCache) {
          existing.subagentSessionsCache = {
            ...existing.subagentSessionsCache,
            sessions: existing.subagentSessionsCache.sessions.map((s) => ({
              ...s,
              endpointName: nextName,
            })),
          };
        }
        this.broadcast({
          event: "endpoint_sessions_sync",
          data: {
            endpointId,
            generation: existing.generation,
            sessions: existing.sessionsCache,
          },
        });
      }

      if (!nextEnabled) {
        existing.generation++;
        this.stopEndpointUpstream(existing);
        existing.sessionsCache = [];
        existing.subagentSessionsCache = undefined;
        existing.inFlightSubagentSessionsRefresh = undefined;
        existing.syncedAt = undefined;
        this.setEndpointStatus(existing, "disabled");
        this.broadcast({
          event: "endpoint_sessions_sync",
          data: {
            endpointId,
            generation: existing.generation,
            sessions: [],
          },
        });
      } else if (
        !prevRecord.enabled ||
        urlChanged ||
        keyChanged ||
        needsHandshake
      ) {
        existing.generation++;
        if (verifiedNode) {
          this.setEndpointStatus(existing, "connected", { latencyMs });
        } else if (keyChanged) {
          this.broadcast({
            event: "endpoint_status",
            data: this.buildStatusEvent(existing),
          });
        }
        if (this.federatedListeners.size > 0 && !this.stopped) {
          this.restartUpstreamSse(existing);
        } else if (urlChanged || keyChanged) {
          this.abortEndpointSessionStreams(existing);
        }
      }

      return this.toPublicView(existing);
    });
  }

  async deleteEndpoint(
    endpointId: string,
  ): Promise<{ deleted: true; warning?: string }> {
    return this.withMutationLock(async () => {
      const state = this.endpoints.get(endpointId);
      if (!state) {
        throw new EndpointOperationError(
          404,
          "endpoint_not_found",
          "Endpoint not found",
        );
      }

      // Persist removal BEFORE stopping streams or deleting SecretStorage so
      // persistence failures roll back cleanly without orphaned/broken state.
      this.endpoints.delete(endpointId);
      try {
        await this.persistEndpoints();
      } catch (err) {
        this.endpoints.set(endpointId, state);
        throw err;
      }

      state.generation++;
      this.tunnels.remove(state.record.baseUrl);
      this.stopEndpointUpstream(state);
      const warning = await this.deleteEndpointSecret(
        endpointId,
        state.record.secretRef,
      );

      this.broadcast({
        event: "endpoint_removed",
        data: { endpointId },
      });

      return {
        deleted: true,
        ...(warning ? { warning } : {}),
      };
    });
  }

  // ==========================================================================
  // Runtime Verification & Peer Dispatch
  // ==========================================================================

  private requireEnabledEndpoint(endpointId: string): EndpointRuntimeState {
    const state = this.endpoints.get(endpointId);
    if (!state) {
      throw new EndpointOperationError(
        404,
        "endpoint_not_found",
        "This remote endpoint was removed",
      );
    }
    if (!state.record.enabled) {
      throw new EndpointOperationError(
        503,
        "endpoint_disabled",
        `Remote endpoint "${state.record.name}" is disabled`,
      );
    }
    return state;
  }

  private isNonRetryableErrorCode(code: string | undefined): boolean {
    if (!code) {
      return false;
    }
    return (
      needsTunnelAttention(code) ||
      code === "secret_locked" ||
      code === "endpoint_secret_locked" ||
      code === "node_mismatch" ||
      code === "self_endpoint" ||
      code === "remote_auth_recommended" ||
      code === "endpoint_incompatible" ||
      code === "confirmation_required" ||
      code === "endpoint_feature_unsupported" ||
      code === "endpoint_ip_blocked"
    );
  }

  private errorCodeToStatus(code: string): EndpointStatus {
    switch (code) {
      case "endpoint_auth_failed":
      case "endpoint_admin_key_required":
      case "endpoint_host_rejected":
      case "endpoint_incompatible":
      case "confirmation_required":
      case "tunnel_auth_required":
      case "tunnel_sign_in_required":
      case "tunnel_address_mismatch":
      case "tunnel_page":
        return "auth_error";
      case "endpoint_secret_locked":
        return "secret_locked";
      case "node_mismatch":
      case "self_endpoint":
        return "node_mismatch";
      case "remote_auth_recommended":
        return "auth_required_unconfirmed";
      default:
        return "unreachable";
    }
  }

  /**
   * Ensures the endpoint has passed the full §3.4 handshake (including nodeId
   * pinning and `allowUnauthenticatedRemote` check) for its current `baseUrl`
   * before any read, write, or SSE request is dispatched.
   */
  private async ensureVerifiedPeer(
    state: EndpointRuntimeState,
    options?: {
      forceReverify?: boolean;
      signal?: AbortSignal;
      rejected?: TunnelTicket;
      noRenew?: boolean;
    },
  ): Promise<{
    ticket?: TunnelTicket;
    normalized: NormalizedEndpointUrl;
    apiKey: string | undefined;
    authRequired?: boolean;
    features?: string[];
  }> {
    const snapshotRecord: StoredEndpointRecord = { ...state.record };
    const startGen = state.generation;
    const startSseOpenEpoch = state.sseOpenEpoch;
    const isStillCurrent = () =>
      this.endpoints.get(snapshotRecord.id) === state &&
      state.generation === startGen &&
      state.record.baseUrl === snapshotRecord.baseUrl &&
      state.record.secretRef === snapshotRecord.secretRef;

    const normalized = normalizeAndValidateEndpointUrl(snapshotRecord.baseUrl);
    let apiKey: string | undefined;
    try {
      apiKey = await this.readEndpointSecret(snapshotRecord);
    } catch (err) {
      if (err instanceof EndpointOperationError) {
        if (isStillCurrent()) {
          this.setEndpointStatus(state, "secret_locked", {
            lastError: err.message,
            lastErrorCode: err.code,
          });
        }
      }
      throw err;
    }

    if (!isStillCurrent()) {
      throw new EndpointOperationError(
        503,
        "endpoint_disabled",
        `Remote endpoint "${snapshotRecord.name}" configuration changed`,
      );
    }

    if (
      !options?.forceReverify &&
      !snapshotRecord.pendingVerification &&
      (!snapshotRecord.privateTunnelId ||
        (state.verifiedTicket &&
          state.verifiedTicket === this.tunnels.current(normalized.baseUrl))) &&
      state.verifiedNodeId &&
      state.verifiedBaseUrl === snapshotRecord.baseUrl &&
      (!snapshotRecord.nodeId || state.verifiedNodeId === snapshotRecord.nodeId)
    ) {
      return {
        normalized,
        apiKey,
        ticket: snapshotRecord.privateTunnelId
          ? state.verifiedTicket
          : undefined,
        features: snapshotRecord.features,
      };
    }

    try {
      if (snapshotRecord.pendingVerification && snapshotRecord.hasApiKey) {
        if (!snapshotRecord.nodeId) {
          throw new EndpointOperationError(
            502,
            "confirmation_required",
            "Imported endpoint is missing a pinned machine identity. Re-enter its Admin API Key in Endpoints to confirm.",
          );
        }
      }
      if (
        snapshotRecord.privateTunnelId &&
        this.tunnels.id(normalized.baseUrl) !== snapshotRecord.privateTunnelId
      ) {
        throw new EndpointOperationError(
          502,
          "tunnel_sign_in_required",
          "Reconnect this private tunnel on the Podium host.",
        );
      }
      const { node, latencyMs, ticket } = await this.runHandshake(
        normalized,
        apiKey,
        {
          signal: options?.signal,
          rejected: options?.rejected,
          noRenew: options?.noRenew,
          savedPrivateTunnel: Boolean(snapshotRecord.privateTunnelId),
          ...(snapshotRecord.pendingVerification &&
          snapshotRecord.hasApiKey &&
          snapshotRecord.nodeId
            ? {
                requireHealthNodeId: snapshotRecord.nodeId,
                missingNodeHashErrorCode: "confirmation_required" as const,
              }
            : {}),
        },
      );
      if (!isStillCurrent()) {
        throw new EndpointOperationError(
          503,
          "endpoint_disabled",
          `Remote endpoint "${snapshotRecord.name}" configuration changed`,
        );
      }
      if (node.nodeId === this.nodeId) {
        throw new EndpointOperationError(
          400,
          "self_endpoint",
          "Endpoint resolved to this local Agent Maestro instance",
        );
      }
      if (snapshotRecord.nodeId && node.nodeId !== snapshotRecord.nodeId) {
        throw new EndpointOperationError(
          502,
          "node_mismatch",
          "Remote endpoint identity changed — edit or re-pair this endpoint",
        );
      }
      if (!snapshotRecord.nodeId) {
        this.assertNoSelfOrDuplicateNode(node.nodeId, snapshotRecord.id);
      }
      if (
        !node.authRequired &&
        !normalized.isLoopback &&
        !(
          snapshotRecord.allowUnauthenticatedRemote &&
          snapshotRecord.allowUnauthenticatedBaseUrl === snapshotRecord.baseUrl
        )
      ) {
        throw new EndpointOperationError(
          502,
          "remote_auth_recommended",
          "Remote non-loopback endpoint no longer requires an Admin API Key — configure an Admin key on the remote host or confirm unauthenticated access",
        );
      }

      const needsFirstPin =
        !snapshotRecord.nodeId || Boolean(snapshotRecord.pendingVerification);
      const featuresChanged =
        JSON.stringify(state.record.features ?? null) !==
        JSON.stringify(node.features ?? null);
      const needsMetadataUpdate =
        needsFirstPin ||
        state.record.hostname !== node.hostname ||
        state.record.version !== node.version ||
        state.record.platform !== node.platform ||
        state.record.pathSeparator !== node.pathSeparator ||
        featuresChanged;

      const persistMetadata = async () => {
        await this.withMutationLock(async () => {
          if (!isStillCurrent()) {
            throw new EndpointOperationError(
              503,
              "endpoint_disabled",
              `Remote endpoint "${snapshotRecord.name}" configuration changed`,
            );
          }
          if (state.record.nodeId && state.record.nodeId !== node.nodeId) {
            throw new EndpointOperationError(
              502,
              "node_mismatch",
              "Remote endpoint identity changed — edit or re-pair this endpoint",
            );
          }
          if (!state.record.nodeId) {
            this.assertNoSelfOrDuplicateNode(node.nodeId, snapshotRecord.id);
          }
          const prevRecord = { ...state.record };
          state.record.nodeId = state.record.nodeId ?? node.nodeId;
          state.record.hostname = node.hostname;
          state.record.version = node.version;
          state.record.platform = node.platform;
          state.record.pathSeparator = node.pathSeparator;
          state.record.features = node.features;
          const clearedPendingVerification = Boolean(
            state.record.pendingVerification,
          );
          if (clearedPendingVerification) {
            state.record.pendingVerification = undefined;
          }
          try {
            await this.persistEndpoints();
          } catch (err) {
            state.record = prevRecord;
            throw err;
          }
          if (clearedPendingVerification) {
            this.broadcast({
              event: "endpoint_status",
              data: this.buildStatusEvent(state),
            });
          }
        });
      };

      if (needsFirstPin) {
        // First-time nodeId pin MUST serialize and commit before publishing
        // `verifiedNodeId` so two unpinned endpoints can never race onto the
        // same remote node.
        await persistMetadata();
      } else if (needsMetadataUpdate) {
        void persistMetadata().catch((err) => {
          logger.debug("Failed to persist refreshed endpoint metadata:", err);
        });
      }

      state.verifiedNodeId = node.nodeId;
      state.verifiedBaseUrl = snapshotRecord.baseUrl;
      state.version = node.version;
      state.latencyMs = latencyMs;
      state.verifiedTicket = ticket;
      // Reflect freshly verified features in memory immediately so callers
      // inspecting `listPublicEndpoints()` right after a forced handshake
      // (e.g. Fleet Away Mode) never observe stale capabilities while async
      // globalState persistence is still running.
      state.record.features = node.features;
      return {
        normalized,
        apiKey,
        ticket,
        authRequired: node.authRequired,
        features: node.features,
      };
    } catch (err) {
      if (
        err instanceof EndpointOperationError &&
        !options?.signal?.aborted &&
        isStillCurrent()
      ) {
        const mappedStatus = this.errorCodeToStatus(err.code);
        const recoveredDuringVerify =
          state.sseConnected && state.sseOpenEpoch > startSseOpenEpoch;
        if (!(mappedStatus === "unreachable" && recoveredDuringVerify)) {
          this.setEndpointStatus(state, mappedStatus, {
            lastError: err.message,
            lastErrorCode: err.code,
          });
          // A detail probe or recovery check can fail while global SSE is still
          // open; no disconnect event will wake paused tabs.
          if (state.sseConnected) {
            if (
              err.code === "tunnel_access_unavailable" ||
              err.code === "tunnel_offline"
            ) {
              this.scheduleReconnect(state, state.generation);
            } else if (
              mappedStatus === "unreachable" &&
              !this.isNonRetryableErrorCode(err.code) &&
              !state.syncingSnapshot
            ) {
              this.scheduleLiveReadRecovery(state, state.generation);
            }
          }
        }
      }
      throw err;
    }
  }

  private async requestPeerJsonWithStatus<T>(
    state: EndpointRuntimeState,
    input: {
      path: string | ((features: readonly string[] | undefined) => string);
      method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
      body?: unknown;
      schema: z.ZodType<T>;
      timeoutMs?: number;
      maxBodyBytes?: number;
      historyPage?: boolean;
      isMutation?: boolean;
      signal?: AbortSignal;
      forceVerify?: boolean;
      requireAdmin?: boolean;
      requiredFeature?: { feature: string; message: string };
      rejected?: TunnelTicket;
    },
  ): Promise<{ data: T; status: number }> {
    // Background reads have no browser abort signal. Tie them to this server lifetime.
    const signal =
      input.signal ?? (input.isMutation ? undefined : this.discovery.signal);
    const gen = state.generation;
    const startSseOpenEpoch = state.sseOpenEpoch;
    const { normalized, apiKey, authRequired, ticket, features } =
      await this.ensureVerifiedPeer(state, {
        forceReverify:
          input.forceVerify || input.requireAdmin || !!input.rejected,
        rejected: input.rejected,
        noRenew: !!input.rejected,
        signal,
      });
    if (input.requireAdmin && (!apiKey || !authRequired)) {
      throw new EndpointOperationError(
        403,
        "federation_admin_key_required",
        "This operation requires an authenticated destination",
      );
    }
    if (
      input.requiredFeature &&
      !features?.includes(input.requiredFeature.feature)
    ) {
      throw new EndpointOperationError(
        501,
        "endpoint_feature_unsupported",
        input.requiredFeature.message,
      );
    }

    const resolvedPath =
      typeof input.path === "function" ? input.path(features) : input.path;

    let res;
    try {
      res = await safePeerJsonRequest(
        {
          baseUrl: normalized.baseUrl,
          path: resolvedPath,
          method: input.method ?? "GET",
          headers: this.buildPeerHeaders(apiKey, ticket),
          body: input.body,
          timeoutMs:
            input.timeoutMs ??
            (input.isMutation ? this.mutationTimeoutMs : this.jsonTimeoutMs),
          maxBodyBytes: input.maxBodyBytes ?? DEFAULT_JSON_MAX_BYTES,
          signal,
        },
        this.transportOptions,
      );
    } catch (err) {
      if (
        input.historyPage &&
        err instanceof PeerTransportError &&
        err.code === "response_too_large"
      ) {
        throw new EndpointOperationError(
          502,
          "history_page_too_large",
          "History page exceeds the remote transfer limit",
        );
      }
      const mapped = this.mapTransportError(
        err,
        Boolean(input.isMutation),
        normalized,
      );
      const mappedStatus = this.errorCodeToStatus(mapped.code);
      const recoveredDuringRead =
        state.sseConnected && state.sseOpenEpoch > startSseOpenEpoch;
      if (
        mapped.status === 502 &&
        !signal?.aborted &&
        gen === state.generation &&
        this.endpoints.get(state.record.id) === state &&
        !(mappedStatus === "unreachable" && recoveredDuringRead)
      ) {
        this.setEndpointStatus(state, mappedStatus, {
          lastError: mapped.message,
          lastErrorCode: mapped.code,
        });
        if (
          mappedStatus === "unreachable" &&
          !this.isNonRetryableErrorCode(mapped.code) &&
          state.sseConnected &&
          !state.syncingSnapshot
        ) {
          this.scheduleLiveReadRecovery(state, gen);
        }
      }
      throw mapped;
    }

    if (res.status < 200 || res.status >= 300 || tunnelProblem(res)) {
      const rejected = await this.rejectedTicket(res, ticket, signal);
      if (
        gen !== state.generation ||
        this.endpoints.get(state.record.id) !== state ||
        this.stopped ||
        signal?.aborted
      ) {
        throw new EndpointOperationError(
          409,
          "endpoint_modified",
          "Endpoint changed during the request.",
        );
      }
      // Renew once for reads. A replayed write could submit the same user action twice.
      if (
        rejected &&
        !input.rejected &&
        !input.isMutation &&
        (!input.method || input.method === "GET")
      ) {
        return this.requestPeerJsonWithStatus(state, {
          ...input,
          rejected: ticket,
        });
      }
      // A gateway may time out after the owner has already applied the write.
      if (input.isMutation && res.status === 504 && !rejected) {
        throw new EndpointOperationError(
          504,
          "endpoint_outcome_unknown",
          "The remote operation timed out. Check the destination before retrying.",
        );
      }
      const mapped = rejected
        ? new EndpointOperationError(
            502,
            "tunnel_auth_required",
            "The tunnel needs authorization. Test the saved endpoint to reconnect.",
          )
        : this.mapUpstreamHttpError(res, state.record.id);
      const mappedStatus = this.errorCodeToStatus(mapped.code);
      const recoveredDuringRead =
        state.sseConnected && state.sseOpenEpoch > startSseOpenEpoch;
      if (
        mapped.status === 502 &&
        !(mappedStatus === "unreachable" && recoveredDuringRead)
      ) {
        this.setEndpointStatus(state, mappedStatus, {
          lastError: mapped.message,
          lastErrorCode: mapped.code,
        });
        if (
          mappedStatus === "unreachable" &&
          !this.isNonRetryableErrorCode(mapped.code) &&
          state.sseConnected &&
          !state.syncingSnapshot
        ) {
          this.scheduleLiveReadRecovery(state, gen);
        }
      }
      throw mapped;
    }

    const parsed = input.schema.safeParse(parseJsonSafe(res.bodyText));
    if (!parsed.success) {
      throw new EndpointOperationError(
        502,
        "endpoint_invalid_response",
        `Remote endpoint "${state.record.name}" returned an unexpected response shape`,
      );
    }

    return { data: parsed.data, status: res.status };
  }

  private async requestPeerJson<T>(
    state: EndpointRuntimeState,
    input: {
      path: string | ((features: readonly string[] | undefined) => string);
      method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
      body?: unknown;
      schema: z.ZodType<T>;
      timeoutMs?: number;
      maxBodyBytes?: number;
      historyPage?: boolean;
      isMutation?: boolean;
      signal?: AbortSignal;
      forceVerify?: boolean;
      requireAdmin?: boolean;
      requiredFeature?: { feature: string; message: string };
      rejected?: TunnelTicket;
    },
  ): Promise<T> {
    const { data } = await this.requestPeerJsonWithStatus(state, input);
    return data;
  }

  // ==========================================================================
  // Sessions Cache & Unified Fan-Out
  // ==========================================================================

  private async fetchUnfilteredPeerSessions(
    state: EndpointRuntimeState,
    options?: { forceVerify?: boolean; signal?: AbortSignal },
  ): Promise<UnifiedSession[]> {
    // Dedicated signaled refreshes (used by upstream SSE snapshot sync) do not
    // share `inFlightSessionsRefresh` so aborting an SSE reconnect cancels the
    // stalled snapshot socket immediately without cancelling unrelated callers.
    // Force-verified outage recovery checks also run a fresh verified request
    // rather than joining an earlier unverified refresh started while connected.
    if (
      !options?.signal &&
      !options?.forceVerify &&
      state.inFlightSessionsRefresh
    ) {
      return state.inFlightSessionsRefresh;
    }
    const gen = state.generation;
    const startSyncVersion = state.syncVersion;
    const isDedicatedSync = Boolean(options?.signal);
    const checkingOutage = state.status === "unreachable";
    const promise = (async () => {
      const rawSessions = await this.requestPeerJson(state, {
        path: (features) =>
          features?.includes(BACKGROUND_TASKS_V1_FEATURE)
            ? "/api/v1/sessions?scope=local&limit=100&includeSubagentInteractions=1"
            : "/api/v1/sessions?scope=local&limit=100",
        method: "GET",
        schema: z.array(UnifiedSessionSchema),
        maxBodyBytes: SESSIONS_LIST_MAX_BYTES,
        forceVerify: options?.forceVerify,
        signal: options?.signal,
      });

      const federated: UnifiedSession[] = [];
      for (const raw of rawSessions) {
        const normalized = federateSession(state.record, raw);
        if (normalized) {
          federated.push(normalized);
        }
      }

      // Non-SSE HTTP refreshes must NOT overwrite a newer SSE snapshot/delta
      // (which could otherwise resurrect a session deleted in the meantime).
      const canOverwriteCache =
        !isDedicatedSync &&
        state.generation === gen &&
        state.syncVersion === startSyncVersion &&
        !state.sseConnected &&
        !state.syncingSnapshot &&
        this.endpoints.get(state.record.id) === state;
      if (canOverwriteCache) {
        state.sessionsCache = federated;
        state.syncedAt = this.now();
        if (state.status !== "connected" && !this.federatedListeners.size) {
          this.setEndpointStatus(state, "connected");
        }
      } else if (
        checkingOutage &&
        !isDedicatedSync &&
        state.status === "unreachable" &&
        state.sseConnected &&
        !state.syncingSnapshot &&
        state.verifiedNodeId &&
        state.generation === gen &&
        this.endpoints.get(state.record.id) === state
      ) {
        // A separate read can fail while SSE survives. The verified refresh
        // restores reachability without replacing newer streamed sessions.
        this.setEndpointStatus(state, "connected");
      }
      return canOverwriteCache || isDedicatedSync
        ? federated
        : state.sessionsCache;
    })();

    if (options?.signal || options?.forceVerify) {
      return await promise;
    }
    state.inFlightSessionsRefresh = promise;
    try {
      return await promise;
    } finally {
      if (state.inFlightSessionsRefresh === promise) {
        state.inFlightSessionsRefresh = undefined;
      }
    }
  }

  private filterCachedSessions(
    sessions: UnifiedSession[],
    filter?: { agentId?: AgentId; limit?: number; includeSubagents?: boolean },
  ): UnifiedSession[] {
    const byAgent = filter?.agentId
      ? sessions.filter((s) => s.agentId === filter.agentId)
      : sessions;
    const rawParents = byAgent.filter((s) => !isConfirmedSubagentSession(s));
    const parents =
      filter?.limit !== undefined && filter.limit > 0
        ? rawParents.slice(0, filter.limit)
        : rawParents;
    if (!filter?.includeSubagents) {
      return parents;
    }
    const parentIds = new Set(parents.map((p) => p.id));
    const seen = new Set(parentIds);
    const children: UnifiedSession[] = [];
    for (const row of byAgent) {
      if (children.length >= SUBAGENT_LIST_LIMIT) {
        break;
      }
      if (
        !isConfirmedSubagentSession(row) ||
        !row.lineage?.parentSessionId ||
        !parentIds.has(row.lineage.parentSessionId) ||
        seen.has(row.id)
      ) {
        continue;
      }
      seen.add(row.id);
      children.push(row);
    }
    return [...parents, ...children];
  }

  /**
   * On-demand peer list fetch including opt-in subagent rows. Never writes
   * child rows into `state.sessionsCache` so default parent-only listings and
   * SSE snapshots stay free of subagent rows; retains the latest completed
   * snapshot in the separate bounded `state.subagentSessionsCache` so peers
   * slower than `fastProbeWaitMs` still surface their children on refresh.
   * Peers that do not advertise `subagent_transcripts_v1` degrade cleanly to
   * parent-only rows.
   */
  private async fetchPeerSessionsWithSubagents(
    state: EndpointRuntimeState,
    filter?: { agentId?: AgentId; limit?: number },
  ): Promise<UnifiedSession[]> {
    const requestedLimit = Math.max(
      1,
      Math.min(filter?.limit ?? 100, MAX_UNIFIED_SESSIONS),
    );
    const key = `${filter?.agentId ?? "*"}:${requestedLimit}`;
    if (state.inFlightSubagentSessionsRefresh?.key === key) {
      return state.inFlightSubagentSessionsRefresh.promise;
    }
    const gen = state.generation;
    const promise = (async () => {
      const rawSessions = await this.requestPeerJson(state, {
        path: (features) => {
          const params = new URLSearchParams({
            scope: "local",
            limit: String(requestedLimit),
          });
          if (filter?.agentId) {
            params.set("agentId", filter.agentId);
          }
          if (features?.includes(SUBAGENT_TRANSCRIPTS_V1_FEATURE)) {
            params.set("includeSubagents", "1");
          }
          if (features?.includes(BACKGROUND_TASKS_V1_FEATURE)) {
            params.set("includeSubagentInteractions", "1");
          }
          return `/api/v1/sessions?${params.toString()}`;
        },
        method: "GET",
        schema: z.array(UnifiedSessionSchema),
        maxBodyBytes: SESSIONS_LIST_MAX_BYTES,
      });
      const federated: UnifiedSession[] = [];
      for (const raw of rawSessions) {
        const normalized = federateSession(state.record, raw);
        if (normalized) {
          federated.push(normalized);
        }
      }
      if (
        state.generation === gen &&
        state.record.enabled &&
        this.endpoints.get(state.record.id) === state
      ) {
        state.subagentSessionsCache = {
          sessions: this.filterCachedSessions(federated, {
            agentId: filter?.agentId,
            limit: requestedLimit,
            includeSubagents: true,
          }),
          fetchedAt: this.now(),
          agentId: filter?.agentId,
          limit: requestedLimit,
        };
      }
      return federated;
    })();
    const entry = { key, promise };
    state.inFlightSubagentSessionsRefresh = entry;
    try {
      return await promise;
    } finally {
      if (state.inFlightSubagentSessionsRefresh === entry) {
        state.inFlightSubagentSessionsRefresh = undefined;
      }
    }
  }

  private getUsableSubagentSessionsCache(
    state: EndpointRuntimeState,
    filter?: { agentId?: AgentId; limit?: number; includeSubagents?: boolean },
  ): UnifiedSession[] | undefined {
    const cached = state.subagentSessionsCache;
    if (!cached) {
      return undefined;
    }
    const requestedLimit = Math.max(
      1,
      Math.min(filter?.limit ?? 100, MAX_UNIFIED_SESSIONS),
    );
    if (cached.agentId !== undefined && cached.agentId !== filter?.agentId) {
      return undefined;
    }
    if (cached.limit < requestedLimit) {
      return undefined;
    }
    return cached.sessions;
  }

  /** Direct coalesced refresh for a single remote endpoint (`?endpointId=<id>`). */
  async listRemoteEndpointSessions(
    endpointId: string,
    filter?: { agentId?: AgentId; limit?: number; includeSubagents?: boolean },
  ): Promise<UnifiedSession[]> {
    const state = this.requireEnabledEndpoint(endpointId);
    if (filter?.includeSubagents) {
      const all = await this.fetchPeerSessionsWithSubagents(state, filter);
      return this.filterCachedSessions(all, filter);
    }
    const all = await this.fetchUnfilteredPeerSessions(state);
    return this.filterCachedSessions(all, filter);
  }

  /**
   * Non-blocking fan-out across all enabled remote endpoints for unified
   * `GET /api/v1/sessions`. Fresh caches return in 0ms; cold/stale peers get a
   * bounded fast probe (`1_500ms`) so sleeping peers never block Local rendering.
   * When `includeSubagents` is requested, peers advertising `subagent_transcripts_v1`
   * perform an on-demand fetch backed by a separate bounded peer cache without
   * mutating the parent-only `sessionsCache`.
   */
  async listAllRemoteSessionsNonBlocking(filter?: {
    agentId?: AgentId;
    limit?: number;
    includeSubagents?: boolean;
  }): Promise<UnifiedSession[]> {
    const enabledStates = Array.from(this.endpoints.values()).filter(
      (s) => s.record.enabled,
    );
    if (enabledStates.length === 0) {
      return [];
    }

    const now = this.now();
    const perPeerResults = await Promise.all(
      enabledStates.map(async (state): Promise<UnifiedSession[]> => {
        if (filter?.includeSubagents) {
          // Older peers known not to advertise `subagent_transcripts_v1` can reuse
          // their fresh parent-only cache without an extra round-trip.
          const knowsFeatures = state.record.features !== undefined;
          const peerSupportsSubagents = this.hasPeerFeature(
            state,
            SUBAGENT_TRANSCRIPTS_V1_FEATURE,
          );
          if (!knowsFeatures || peerSupportsSubagents) {
            const cachedSubagents = this.getUsableSubagentSessionsCache(
              state,
              filter,
            );
            const subagentCacheFresh =
              cachedSubagents !== undefined &&
              state.subagentSessionsCache !== undefined &&
              now - state.subagentSessionsCache.fetchedAt <
                DEFAULT_CACHE_FRESH_MS;
            if (subagentCacheFresh) {
              return this.filterCachedSessions(cachedSubagents, filter);
            }
            const subagentPromise = this.fetchPeerSessionsWithSubagents(
              state,
              filter,
            ).catch((err) => {
              logger.debug(
                `Subagent session fetch failed for endpoint "${state.record.id}":`,
                err,
              );
              return cachedSubagents ?? state.sessionsCache;
            });
            if (this.fastProbeWaitMs <= 0) {
              const rows = await subagentPromise;
              return this.filterCachedSessions(rows, filter);
            }
            const timed = await Promise.race([
              subagentPromise.then((sessions) => ({
                ready: true as const,
                sessions,
              })),
              sleepMs(this.fastProbeWaitMs).then(() => ({
                ready: false as const,
              })),
            ]);
            if (timed.ready) {
              return this.filterCachedSessions(timed.sessions, filter);
            }
            return this.filterCachedSessions(
              cachedSubagents ?? state.sessionsCache,
              filter,
            );
          }
        }

        const isFresh =
          state.syncedAt !== undefined &&
          !(state.sseConnected && state.status === "unreachable") &&
          (state.sseConnected || now - state.syncedAt < DEFAULT_CACHE_FRESH_MS);
        if (isFresh) {
          return this.filterCachedSessions(state.sessionsCache, filter);
        }

        const refreshStartSyncVersion = state.syncVersion;
        const refreshStartGen = state.generation;
        const refreshPromise = this.fetchUnfilteredPeerSessions(state)
          .then((sessions) => {
            if (
              this.federatedListeners.size > 0 &&
              state.record.enabled &&
              state.generation === refreshStartGen &&
              state.syncVersion === refreshStartSyncVersion &&
              !state.sseConnected &&
              !state.syncingSnapshot
            ) {
              this.broadcast({
                event: "endpoint_sessions_sync",
                data: {
                  endpointId: state.record.id,
                  generation: state.generation,
                  sessions,
                },
              });
            }
            return sessions;
          })
          .catch((err) => {
            logger.debug(
              `Fast probe failed for endpoint "${state.record.id}":`,
              err,
            );
            return state.sessionsCache;
          });

        if (this.fastProbeWaitMs <= 0) {
          return this.filterCachedSessions(state.sessionsCache, filter);
        }

        const timed = await Promise.race([
          refreshPromise.then((sessions) => ({
            ready: true as const,
            sessions,
          })),
          sleepMs(this.fastProbeWaitMs).then(() => ({ ready: false as const })),
        ]);
        if (timed.ready) {
          return this.filterCachedSessions(timed.sessions, filter);
        }
        return this.filterCachedSessions(state.sessionsCache, filter);
      }),
    );

    return perPeerResults.flat();
  }

  // ==========================================================================
  // Proxied Remote Operations
  // ==========================================================================

  async proxyListAgents(
    endpointId: string,
    refresh?: boolean,
  ): Promise<AgentInfo[]> {
    const state = this.requireEnabledEndpoint(endpointId);
    const query = refresh ? "?refresh=1" : "";
    return this.requestPeerJson(state, {
      path: `/api/v1/agents${query}`,
      method: "GET",
      schema: z.array(AgentInfoSchema),
    });
  }

  private hasPeerFeature(
    state: EndpointRuntimeState,
    feature: string,
  ): boolean {
    return Boolean(state.record.features?.includes(feature));
  }

  /**
   * Notifies peer hubs whenever this Primary's direct remote responder
   * availability changes (`interactiveGlobalClientCount > 0 || pushResponder`).
   * - `false -> true`: propagates immediately.
   * - `true -> false`: debounced by `upstreamIdleGraceMs` so browser reloads or
   *   brief background transitions produce zero PUT churn.
   */
  setDirectResponderActive(active: boolean): void {
    const next = Boolean(active);
    if (this.stopped) {
      this.desiredPeerResponder = false;
      return;
    }
    if (next) {
      if (this.responderIdleTimer) {
        clearTimeout(this.responderIdleTimer);
        this.responderIdleTimer = undefined;
      }
      if (this.desiredPeerResponder) {
        return;
      }
      this.desiredPeerResponder = true;
      for (const state of this.endpoints.values()) {
        state.responderRetryAttempt = 0;
        this.schedulePeerResponderSync(state);
      }
      return;
    }
    if (!this.desiredPeerResponder) {
      return;
    }
    const commitInactive = () => {
      this.responderIdleTimer = undefined;
      if (this.stopped || this.getDirectResponderActive()) {
        return;
      }
      if (!this.desiredPeerResponder) {
        return;
      }
      this.desiredPeerResponder = false;
      for (const state of this.endpoints.values()) {
        state.responderRetryAttempt = 0;
        this.schedulePeerResponderSync(state);
      }
    };
    if (this.upstreamIdleGraceMs <= 0) {
      commitInactive();
      return;
    }
    if (!this.responderIdleTimer) {
      this.responderIdleTimer = setTimeout(
        commitInactive,
        this.upstreamIdleGraceMs,
      );
      this.responderIdleTimer.unref?.();
    }
  }

  private clearPeerResponderState(state: EndpointRuntimeState): void {
    if (state.responderRetryTimer) {
      clearTimeout(state.responderRetryTimer);
      state.responderRetryTimer = undefined;
    }
    state.responderRetryAttempt = 0;
    state.sseConnectionId = undefined;
    state.sentResponder = undefined;
    state.responderPutUnsupported = undefined;
    state.responderSyncInFlight = undefined;
  }

  private schedulePeerResponderSync(state: EndpointRuntimeState): void {
    if (
      this.stopped ||
      !state.record.enabled ||
      !state.sseConnected ||
      !state.sseConnectionId ||
      state.responderPutUnsupported
    ) {
      return;
    }
    if (!this.hasPeerFeature(state, PEER_RESPONDER_FEATURE)) {
      return;
    }
    if (state.sentResponder === this.desiredPeerResponder) {
      if (state.responderRetryTimer) {
        clearTimeout(state.responderRetryTimer);
        state.responderRetryTimer = undefined;
      }
      state.responderRetryAttempt = 0;
      return;
    }
    if (state.responderSyncInFlight) {
      return;
    }
    if (state.responderRetryTimer) {
      clearTimeout(state.responderRetryTimer);
      state.responderRetryTimer = undefined;
    }
    const gen = state.generation;
    const connectionId = state.sseConnectionId;
    const sseAbort = state.sseAbort;
    const run = this.flushPeerResponderUpdates(
      state,
      gen,
      connectionId,
      sseAbort,
    );
    state.responderSyncInFlight = run;
    void run.then(
      (outcome) => {
        if (state.responderSyncInFlight === run) {
          state.responderSyncInFlight = undefined;
        }
        // Only dispatch an immediate follow-up flush when `desiredPeerResponder`
        // changed while the previous run was in flight. Retryable failures
        // always schedule a backed-off timer inside `flushPeerResponderUpdates`,
        // preventing any 0ms spin loop.
        if (
          !this.stopped &&
          state.generation === gen &&
          state.sseAbort === sseAbort &&
          state.sseConnected &&
          state.sseConnectionId === connectionId &&
          !state.responderPutUnsupported &&
          state.sentResponder !== this.desiredPeerResponder &&
          outcome.lastAttempted !== undefined &&
          outcome.lastAttempted !== this.desiredPeerResponder
        ) {
          state.responderRetryAttempt = 0;
          this.schedulePeerResponderSync(state);
        }
      },
      () => {
        if (state.responderSyncInFlight === run) {
          state.responderSyncInFlight = undefined;
        }
      },
    );
  }

  private async flushPeerResponderUpdates(
    state: EndpointRuntimeState,
    gen: number,
    connectionId: string,
    sseAbort: AbortController | undefined,
  ): Promise<{ lastAttempted?: boolean }> {
    const isStillLive = () =>
      !this.stopped &&
      state.generation === gen &&
      state.record.enabled &&
      this.endpoints.get(state.record.id) === state &&
      state.sseAbort === sseAbort &&
      state.sseConnected &&
      state.sseConnectionId === connectionId &&
      !state.responderPutUnsupported;

    const scheduleRetry = () => {
      if (!isStillLive()) {
        return;
      }
      if (state.responderRetryTimer) {
        clearTimeout(state.responderRetryTimer);
      }
      const exponent = Math.min(state.responderRetryAttempt, 6);
      state.responderRetryAttempt = Math.min(
        state.responderRetryAttempt + 1,
        6,
      );
      const delay = Math.min(
        PEER_RESPONDER_RETRY_MAX_MS,
        this.responderRetryBaseMs * Math.pow(2, exponent),
      );
      state.responderRetryTimer = setTimeout(() => {
        state.responderRetryTimer = undefined;
        if (isStillLive()) {
          this.schedulePeerResponderSync(state);
        }
      }, delay);
      state.responderRetryTimer.unref?.();
    };

    let lastAttempted: boolean | undefined;
    while (isStillLive() && state.sentResponder !== this.desiredPeerResponder) {
      const targetActive = this.desiredPeerResponder;
      lastAttempted = targetActive;
      const baseUrl = state.verifiedBaseUrl ?? state.record.baseUrl;
      let normalizedTarget: NormalizedEndpointUrl | undefined;
      try {
        normalizedTarget = normalizeAndValidateEndpointUrl(baseUrl);
      } catch {
        state.responderPutUnsupported = true;
        return { lastAttempted };
      }

      let apiKey: string | undefined;
      try {
        apiKey = await this.readEndpointSecret(state.record);
      } catch {
        scheduleRetry();
        return { lastAttempted };
      }
      if (!isStillLive()) {
        return { lastAttempted };
      }
      if (!apiKey) {
        state.responderPutUnsupported = true;
        return { lastAttempted };
      }

      let ticket: TunnelTicket | undefined;
      if (state.record.privateTunnelId) {
        const currentTicket = this.tunnels.current(baseUrl);
        if (currentTicket) {
          ticket = currentTicket;
        } else {
          try {
            ticket = await this.tunnelTicket(baseUrl, undefined, true);
            if (!isStillLive()) {
              return { lastAttempted };
            }
          } catch {
            // Transient tunnel ticket renewal failure: back off without
            // mutating EndpointStatus or permanently disabling PUT sync.
            state.sentResponder = undefined;
            scheduleRetry();
            return { lastAttempted };
          }
        }
      }

      const sendPut = (activeTicket: TunnelTicket | undefined) =>
        safePeerJsonRequest(
          {
            baseUrl,
            path: "/api/v1/podium/peer-responder",
            method: "PUT",
            headers: this.buildPeerHeaders(apiKey, activeTicket),
            body: { connectionId, active: targetActive },
            timeoutMs: this.jsonTimeoutMs,
            maxBodyBytes: DEFAULT_JSON_MAX_BYTES,
            signal: sseAbort?.signal,
          },
          this.transportOptions,
        );

      try {
        let res = await sendPut(ticket);
        if (!isStillLive()) {
          return { lastAttempted };
        }
        // If a long-lived SSE outlives its Dev Tunnel ticket, renew the ticket
        // once and retry the idempotent PUT instead of treating a gateway
        // 401/403 or auth redirect as a permanent peer rejection. If the health
        // probe to disambiguate a 401/403 fails transiently ("inconclusive"),
        // retry with backoff instead of permanently disabling PUT sync.
        if (state.record.privateTunnelId && ticket) {
          const authClass = await this.classifyTunnelAuthResponse(
            {
              status: res.status,
              headers: res.headers,
              target: normalizedTarget,
            },
            ticket,
            sseAbort?.signal,
          );
          if (!isStillLive()) {
            return { lastAttempted };
          }
          if (authClass === "inconclusive") {
            state.sentResponder = undefined;
            scheduleRetry();
            return { lastAttempted };
          }
          if (authClass === "rejected") {
            const freshTicket = await this.tunnelTicket(baseUrl, ticket, true);
            if (!isStillLive()) {
              return { lastAttempted };
            }
            if (freshTicket) {
              ticket = freshTicket;
              res = await sendPut(freshTicket);
              if (!isStillLive()) {
                return { lastAttempted };
              }
            }
          }
        }

        if (res.status >= 200 && res.status < 300) {
          const parsed = UpdatePeerResponderResponseSchema.safeParse(
            parseJsonSafe(res.bodyText),
          );
          if (parsed.success) {
            state.sentResponder = targetActive;
            state.responderRetryAttempt = 0;
            continue;
          }
        }

        // If a renewed ticket is still rejected (or disambiguation probe fails
        // transiently), treat it as a transient tunnel failure rather than
        // permanently disabling PUT sync for this SSE connection.
        if (state.record.privateTunnelId && ticket) {
          const postClass = await this.classifyTunnelAuthResponse(
            {
              status: res.status,
              headers: res.headers,
              target: normalizedTarget,
            },
            ticket,
            sseAbort?.signal,
          );
          if (!isStillLive()) {
            return { lastAttempted };
          }
          if (postClass === "rejected" || postClass === "inconclusive") {
            state.sentResponder = undefined;
            scheduleRetry();
            return { lastAttempted };
          }
        }

        // Gateway HTML / auth redirect responses are transient tunnel issues,
        // not peer-level 401/403/404/501 rejections.
        const gatewayErr = tunnelProblem({
          status: res.status,
          headers: res.headers,
          target: normalizedTarget,
        });
        if (gatewayErr) {
          state.sentResponder = undefined;
          scheduleRetry();
          return { lastAttempted };
        }

        // 501 (older peer), 404 (connection not registered / already closed),
        // or peer-level 401/403: stop PUT updates for this connection without
        // degrading EndpointStatus.
        if (
          res.status === 404 ||
          res.status === 501 ||
          res.status === 401 ||
          res.status === 403
        ) {
          state.responderPutUnsupported = true;
          return { lastAttempted };
        }

        // Ambiguous non-2xx (e.g. 5xx/429) or malformed 2xx: mark acknowledged
        // state unknown so reverting desired state still forces reconciliation.
        state.sentResponder = undefined;
      } catch {
        if (!isStillLive()) {
          return { lastAttempted };
        }
        // Network/timeout failure may have been applied by the peer before the
        // response dropped; mark acknowledged state unknown so subsequent flips
        // back to the prior value still resend.
        state.sentResponder = undefined;
      }

      // Transient failure while SSE remains open: continue retrying at bounded
      // capped backoff without mutating EndpointStatus.
      scheduleRetry();
      return { lastAttempted };
    }
    return { lastAttempted };
  }

  async proxyGetPodiumSettings(endpointId: string): Promise<PodiumSettings> {
    const state = this.requireEnabledEndpoint(endpointId);
    return this.requestPeerJson(state, {
      path: "/api/v1/podium/settings",
      method: "GET",
      schema: PodiumSettingsSchema,
    });
  }

  async proxySetAwayMode(
    endpointId: string,
    input: { awayMode: boolean; ownerNodeId: string },
  ): Promise<PodiumSettings> {
    const state = this.requireEnabledEndpoint(endpointId);
    const generation = state.generation;
    if (!this.matchesVerifiedOwner(endpointId, input.ownerNodeId)) {
      throw new EndpointOperationError(
        409,
        "endpoint_modified",
        "The target computer changed. Refresh and try again.",
      );
    }
    const result = await this.requestPeerJson(state, {
      path: "/api/v1/podium/settings",
      method: "PUT",
      body: { awayMode: input.awayMode, ownerNodeId: input.ownerNodeId },
      schema: PodiumSettingsSchema,
      requireAdmin: true,
      isMutation: true,
    });
    if (
      this.endpoints.get(endpointId) !== state ||
      generation !== state.generation
    ) {
      throw new EndpointOperationError(
        409,
        "endpoint_modified",
        "The target computer changed during the update.",
      );
    }
    return result;
  }

  async proxyInstallClaudeHook(
    endpointId: string,
    input: { ownerNodeId: string; allowPortRepair?: boolean },
  ): Promise<PodiumSettings> {
    const state = this.requireEnabledEndpoint(endpointId);
    const generation = state.generation;
    if (!this.matchesVerifiedOwner(endpointId, input.ownerNodeId)) {
      throw new EndpointOperationError(
        409,
        "endpoint_modified",
        "The target computer changed. Refresh and try again.",
      );
    }
    if (!this.hasPeerFeature(state, PEER_RESPONDER_FEATURE)) {
      throw new EndpointOperationError(
        501,
        "endpoint_feature_unsupported",
        `Update Agent Maestro on "${state.record.name}" to install or repair its Claude hook remotely.`,
      );
    }
    const result = await this.requestPeerJson(state, {
      path: "/api/v1/podium/hooks/claude/install",
      method: "POST",
      body: {
        ownerNodeId: input.ownerNodeId,
        ...(input.allowPortRepair !== undefined
          ? { allowPortRepair: input.allowPortRepair }
          : {}),
      },
      schema: PodiumSettingsSchema,
      requireAdmin: true,
      isMutation: true,
      requiredFeature: {
        feature: PEER_RESPONDER_FEATURE,
        message: `Update Agent Maestro on "${state.record.name}" to install or repair its Claude hook remotely.`,
      },
    });
    if (
      this.endpoints.get(endpointId) !== state ||
      generation !== state.generation
    ) {
      throw new EndpointOperationError(
        409,
        "endpoint_modified",
        "The target computer changed during the update.",
      );
    }
    return result;
  }

  async proxyUninstallClaudeHook(
    endpointId: string,
    input: { ownerNodeId: string },
  ): Promise<PodiumSettings> {
    const state = this.requireEnabledEndpoint(endpointId);
    const generation = state.generation;
    if (!this.matchesVerifiedOwner(endpointId, input.ownerNodeId)) {
      throw new EndpointOperationError(
        409,
        "endpoint_modified",
        "The target computer changed. Refresh and try again.",
      );
    }
    const result = await this.requestPeerJson(state, {
      path: `/api/v1/podium/hooks/claude?ownerNodeId=${encodeURIComponent(input.ownerNodeId)}`,
      method: "DELETE",
      schema: PodiumSettingsSchema,
      requireAdmin: true,
      isMutation: true,
    });
    if (
      this.endpoints.get(endpointId) !== state ||
      generation !== state.generation
    ) {
      throw new EndpointOperationError(
        409,
        "endpoint_modified",
        "The target computer changed during the update.",
      );
    }
    return result;
  }

  async proxyConfigureCopilotConnector(
    endpointId: string,
    action: "install" | "repair" | "uninstall",
    input: { ownerNodeId: string },
  ): Promise<z.infer<typeof CopilotConnectorStatusSchema>> {
    const state = this.requireEnabledEndpoint(endpointId);
    const generation = state.generation;
    if (!this.matchesVerifiedOwner(endpointId, input.ownerNodeId)) {
      throw new EndpointOperationError(
        409,
        "endpoint_modified",
        "The target computer changed. Refresh and try again.",
      );
    }
    if (!this.hasPeerFeature(state, REMOTE_COPILOT_CONNECTOR_FEATURE)) {
      throw new EndpointOperationError(
        501,
        "endpoint_feature_unsupported",
        `Update Agent Maestro on "${state.record.name}" to manage the Copilot connector remotely.`,
      );
    }
    const result = await this.requestPeerJson(state, {
      path: `/api/v1/podium/copilot-extension/${encodeURIComponent(action)}`,
      method: "POST",
      body: { ownerNodeId: input.ownerNodeId },
      schema: CopilotConnectorStatusSchema,
      requireAdmin: true,
      isMutation: true,
      requiredFeature: {
        feature: REMOTE_COPILOT_CONNECTOR_FEATURE,
        message: `Update Agent Maestro on "${state.record.name}" to manage the Copilot connector remotely.`,
      },
    });
    if (
      this.endpoints.get(endpointId) !== state ||
      generation !== state.generation
    ) {
      throw new EndpointOperationError(
        409,
        "endpoint_modified",
        "The target computer changed during the update.",
      );
    }
    return result;
  }

  async exportFleetManifest(options?: {
    includeSourceNode?: boolean;
    sourceBaseUrl?: string;
    sourceName?: string;
    signal?: AbortSignal;
  }): Promise<z.infer<typeof FleetManifestSchema>> {
    if (!this.multiEndpointEnabled) {
      throw new EndpointOperationError(
        503,
        "endpoints_unavailable",
        "Endpoint management is unavailable on this host.",
      );
    }
    let sourceNode: z.infer<typeof FleetManifestSchema>["sourceNode"];
    if (options?.includeSourceNode) {
      let normalizedBaseUrl: string | undefined;
      let privateTunnelId: string | undefined;
      let privateTunnelProvider: TunnelAuthProvider | undefined;
      if (options.sourceBaseUrl) {
        const parsed = devTunnelAddress(options.sourceBaseUrl);
        const candidateUrl = parsed?.origin ?? options.sourceBaseUrl;
        const normalized = normalizeAndValidateEndpointUrl(candidateUrl);
        normalizedBaseUrl = normalized.baseUrl;
        if (parsed) {
          const active = await this.tunnels
            .listActive(options.signal ?? this.discovery.signal)
            .catch(() => []);
          const matched = active.find((t) => t.origin === parsed.origin);
          if (matched) {
            privateTunnelId = matched.id;
            privateTunnelProvider = matched.provider;
          }
        }
      }
      sourceNode = {
        nodeId: this.nodeId,
        name:
          (
            normalizeEndpointName(options.sourceName ?? "") ||
            normalizeEndpointName(this.hostname) ||
            "Previous Primary"
          ).slice(0, 60) || "Previous Primary",
        ...(normalizedBaseUrl ? { baseUrl: normalizedBaseUrl } : {}),
        ...(privateTunnelId
          ? {
              privateTunnelId,
              privateTunnelProvider: privateTunnelProvider ?? "github",
            }
          : {}),
      };
    }
    return {
      format: "agent-maestro-fleet-manifest",
      version: 1,
      exportedAt: new Date(this.now()).toISOString(),
      ...(sourceNode ? { sourceNode } : {}),
      endpoints: Array.from(this.endpoints.values()).map(({ record }) => ({
        name: record.name,
        baseUrl: record.baseUrl,
        ...(record.nodeId ? { nodeId: record.nodeId } : {}),
        enabled: record.enabled,
        ...(record.privateTunnelId
          ? {
              privateTunnelId: record.privateTunnelId,
              privateTunnelProvider: record.privateTunnelProvider ?? "github",
            }
          : {}),
      })),
    };
  }

  /**
   * Builds a plaintext fleet bundle payload (including decrypted remote Admin
   * API keys for Private Dev Tunnel records, and optionally the local Primary
   * host's Admin key) strictly for local VS Code encrypted file export.
   * Never expose this method over HTTP.
   */
  async buildFleetBundlePayload(options?: {
    sourceNode?: {
      name: string;
      baseUrl: string;
      apiKey?: string;
    };
    signal?: AbortSignal;
  }): Promise<FleetBundlePayload> {
    if (!this.multiEndpointEnabled) {
      throw new EndpointOperationError(
        503,
        "endpoints_unavailable",
        "Endpoint management is unavailable on this host.",
      );
    }
    let sourceNode: FleetBundlePayload["sourceNode"];
    if (options?.sourceNode) {
      const parsed = devTunnelAddress(options.sourceNode.baseUrl);
      const normalized = normalizeAndValidateEndpointUrl(
        parsed?.origin ?? options.sourceNode.baseUrl,
      );
      let privateTunnelId: string | undefined;
      let privateTunnelProvider: TunnelAuthProvider | undefined;
      if (parsed) {
        const active = await this.tunnels
          .listActive(options.signal ?? this.discovery.signal)
          .catch(() => []);
        const matched = active.find((t) => t.origin === parsed.origin);
        if (matched) {
          privateTunnelId = matched.id;
          privateTunnelProvider = matched.provider;
        }
      }
      sourceNode = {
        nodeId: this.nodeId,
        name:
          (
            normalizeEndpointName(options.sourceNode.name) ||
            normalizeEndpointName(this.hostname) ||
            "Previous Primary"
          ).slice(0, 60) || "Previous Primary",
        baseUrl: normalized.baseUrl,
        ...(privateTunnelId
          ? {
              privateTunnelId,
              privateTunnelProvider: privateTunnelProvider ?? "github",
            }
          : {}),
        // Only export keys for Private Dev Tunnel origins (non-tunnel peers
        // never auto-import keys per M5.1 security boundary).
        ...(parsed && options.sourceNode.apiKey?.trim()
          ? { apiKey: options.sourceNode.apiKey.trim() }
          : {}),
      };
    }

    const endpoints: FleetBundlePayload["endpoints"] = [];
    for (const { record } of this.endpoints.values()) {
      const isPrivateTunnel = Boolean(
        record.privateTunnelId && devTunnelAddress(record.baseUrl),
      );
      let apiKey: string | undefined;
      if (isPrivateTunnel && record.hasApiKey && record.nodeId) {
        try {
          apiKey = await this.readEndpointSecret(record);
        } catch (err) {
          logger.warn(
            `Skipping locked secret while exporting endpoint "${record.name}":`,
            err,
          );
        }
      }
      endpoints.push({
        name: record.name,
        baseUrl: record.baseUrl,
        ...(record.nodeId ? { nodeId: record.nodeId } : {}),
        enabled: record.enabled,
        ...(record.privateTunnelId
          ? {
              privateTunnelId: record.privateTunnelId,
              privateTunnelProvider: record.privateTunnelProvider ?? "github",
            }
          : {}),
        ...(apiKey ? { apiKey } : {}),
      });
    }

    return {
      exportedAt: new Date(this.now()).toISOString(),
      ...(sourceNode ? { sourceNode } : {}),
      endpoints,
    };
  }

  /**
   * Atomically imports fleet entries (metadata-only manifest from Podium UI, or
   * decrypted VS Code fleet bundle with `allowSecrets: true`).
   * - Skips self (`nodeId === this.nodeId`) and existing duplicates (same
   *   `nodeId` or `baseUrl`, `skip`-only policy).
   * - Never imports `allowUnauthenticatedRemote`.
   * - Enforces `existing + toImport <= MAX_ENDPOINTS` before writing.
   * - Only stores imported `apiKey` for Private Dev Tunnel entries with a
   *   pinned `nodeId` (persisting `pendingVerification: true` until pre-auth
   *   `/health` `nodeIdHash` + `/podium/node` verify machine identity).
   * - Rolls back every newly written SecretStorage entry and runtime record if
   *   any persistence step fails.
   */
  async importFleetEntries(
    entries: FleetImportEntryInput[],
    options: { allowSecrets: boolean; signal?: AbortSignal },
  ): Promise<z.infer<typeof ImportFleetResultSchema>> {
    return this.withMutationLock(async () => {
      const items: z.infer<typeof ImportFleetResultSchema>["items"] = [];
      const existingNodeIds = new Set<string>();
      const existingBaseUrls = new Set<string>();
      for (const state of this.endpoints.values()) {
        if (state.record.nodeId) {
          existingNodeIds.add(state.record.nodeId);
        }
        existingBaseUrls.add(state.record.baseUrl);
      }

      // Resolve any missing Private Dev Tunnel IDs via silent OBO listing once
      // (best-effort) so entries like sourceNode can bind immediately.
      const needsTunnelLookup = entries.some(
        (e) => !e.privateTunnelId && Boolean(devTunnelAddress(e.baseUrl)),
      );
      const activeByOrigin = new Map<
        string,
        { id: string; provider: TunnelAuthProvider }
      >();
      if (needsTunnelLookup) {
        const active = await this.tunnels
          .listActive(options.signal ?? this.discovery.signal)
          .catch(() => []);
        for (const t of active) {
          activeByOrigin.set(t.origin, { id: t.id, provider: t.provider });
        }
      }

      interface PlannedImport {
        entry: FleetImportEntryInput;
        normalizedUrl: string;
        name: string;
        nodeId?: string;
        enabled: boolean;
        privateTunnelId?: string;
        privateTunnelProvider?: TunnelAuthProvider;
        apiKeyToStore?: string;
        pendingVerification: boolean;
        itemIndex: number;
      }

      const planned: PlannedImport[] = [];
      const batchNodeIds = new Set<string>();
      const batchBaseUrls = new Set<string>();

      for (const entry of entries) {
        const rawName = normalizeEndpointName(entry.name);
        if (!rawName || rawName.length > 60) {
          items.push({
            name: rawName || entry.baseUrl,
            baseUrl: entry.baseUrl,
            ...(entry.nodeId ? { nodeId: entry.nodeId } : {}),
            outcome: "failed",
            message: "Endpoint name must be between 1 and 60 characters.",
          });
          continue;
        }

        let normalized: NormalizedEndpointUrl;
        try {
          const parsedTunnel = devTunnelAddress(entry.baseUrl);
          normalized = normalizeAndValidateEndpointUrl(
            parsedTunnel?.origin ?? entry.baseUrl,
          );
        } catch (err) {
          items.push({
            name: rawName,
            baseUrl: entry.baseUrl,
            ...(entry.nodeId ? { nodeId: entry.nodeId } : {}),
            outcome: "failed",
            message:
              err instanceof Error ? err.message : "Invalid endpoint URL.",
          });
          continue;
        }

        const nodeId = entry.nodeId?.trim() || undefined;
        if (nodeId && nodeId === this.nodeId) {
          items.push({
            name: rawName,
            baseUrl: normalized.baseUrl,
            nodeId,
            outcome: "skipped_self",
            message: "Skipped because this entry is the current Primary host.",
          });
          continue;
        }

        if (
          (nodeId &&
            (existingNodeIds.has(nodeId) || batchNodeIds.has(nodeId))) ||
          existingBaseUrls.has(normalized.baseUrl) ||
          batchBaseUrls.has(normalized.baseUrl)
        ) {
          items.push({
            name: rawName,
            baseUrl: normalized.baseUrl,
            ...(nodeId ? { nodeId } : {}),
            outcome: "skipped_duplicate",
            message: "Already paired on this host.",
          });
          continue;
        }

        const parsedTunnel = devTunnelAddress(normalized.baseUrl);
        const isDevTunnel = Boolean(parsedTunnel);
        if (entry.privateTunnelId && isDevTunnel && parsedTunnel) {
          if (
            !TUNNEL_ID_PATTERN.test(entry.privateTunnelId) ||
            !entry.privateTunnelId.endsWith(`.${parsedTunnel.cluster}`)
          ) {
            items.push({
              name: rawName,
              baseUrl: normalized.baseUrl,
              ...(nodeId ? { nodeId } : {}),
              outcome: "failed",
              message:
                "Private Dev Tunnel ID does not match the endpoint URL cluster.",
            });
            continue;
          }
        }
        let privateTunnelId = isDevTunnel ? entry.privateTunnelId : undefined;
        let privateTunnelProvider: TunnelAuthProvider | undefined =
          privateTunnelId
            ? (entry.privateTunnelProvider ?? "github")
            : undefined;
        if (isDevTunnel && !privateTunnelId) {
          const matched = activeByOrigin.get(normalized.baseUrl);
          if (matched) {
            privateTunnelId = matched.id;
            privateTunnelProvider = matched.provider;
          }
        }

        // Strict M5.1 credential boundary: only store imported API keys for
        // Private Dev Tunnel entries with a pinned nodeId, and always mark them
        // `pendingVerification: true` until `/health` `nodeIdHash` matches.
        const rawKey = options.allowSecrets
          ? entry.apiKey?.trim() || undefined
          : undefined;
        const canStoreKey = Boolean(
          rawKey && isDevTunnel && privateTunnelId && nodeId,
        );
        const apiKeyToStore = canStoreKey ? rawKey : undefined;
        const pendingVerification = Boolean(apiKeyToStore);

        if (nodeId) {
          batchNodeIds.add(nodeId);
        }
        batchBaseUrls.add(normalized.baseUrl);

        const itemIndex = items.length;
        const needsKeyMessage = !options.allowSecrets
          ? "Imported metadata only — enter its Admin API Key in Endpoints."
          : rawKey && !canStoreKey
            ? isDevTunnel && !privateTunnelId
              ? "Imported without storing key — reconnect Private Dev Tunnel and enter its Admin API Key in Endpoints."
              : "Imported without storing key — non-tunnel or unpinned endpoints require entering the Admin API Key in Endpoints."
            : !rawKey
              ? "Imported without an Admin API Key — enter it in Endpoints if required."
              : "Imported with encrypted key; verifying machine identity before connecting.";

        items.push({
          name: rawName,
          baseUrl: normalized.baseUrl,
          ...(nodeId ? { nodeId } : {}),
          outcome: apiKeyToStore ? "imported" : "imported_needs_key",
          ...(pendingVerification ? { pendingVerification: true } : {}),
          message: needsKeyMessage,
        });

        planned.push({
          entry,
          normalizedUrl: normalized.baseUrl,
          name: rawName,
          nodeId,
          enabled: entry.enabled !== false,
          privateTunnelId,
          privateTunnelProvider,
          apiKeyToStore,
          pendingVerification,
          itemIndex,
        });
      }

      if (this.endpoints.size + planned.length > MAX_ENDPOINTS) {
        throw new EndpointOperationError(
          400,
          "max_endpoints_reached",
          `Importing ${planned.length} endpoint(s) would exceed the maximum of ${MAX_ENDPOINTS} endpoints (${this.endpoints.size} already saved).`,
        );
      }

      const nowIso = new Date(this.now()).toISOString();
      const createdStates: EndpointRuntimeState[] = [];
      const createdSecrets: Array<{ endpointId: string; secretRef: string }> =
        [];

      try {
        for (const plan of planned) {
          const id = this.allocateUniqueEndpointId();
          const secretRef = plan.apiKeyToStore ? randomUUID() : undefined;
          if (secretRef && plan.apiKeyToStore) {
            await this.storeEndpointSecret(
              id,
              secretRef,
              plan.normalizedUrl,
              plan.apiKeyToStore,
            );
            createdSecrets.push({ endpointId: id, secretRef });
          }

          const record: StoredEndpointRecord = {
            id,
            name: plan.name,
            baseUrl: plan.normalizedUrl,
            ...(plan.privateTunnelId
              ? {
                  privateTunnelId: plan.privateTunnelId,
                  privateTunnelProvider: plan.privateTunnelProvider ?? "github",
                }
              : {}),
            enabled: plan.enabled,
            hasApiKey: Boolean(secretRef),
            ...(secretRef ? { secretRef } : {}),
            ...(plan.nodeId ? { nodeId: plan.nodeId } : {}),
            ...(plan.pendingVerification ? { pendingVerification: true } : {}),
            createdAt: nowIso,
            updatedAt: nowIso,
          };

          const state: EndpointRuntimeState = {
            record,
            generation: 1,
            syncVersion: 0,
            sseOpenEpoch: 0,
            status: record.enabled ? "connecting" : "disabled",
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

          this.endpoints.set(id, state);
          createdStates.push(state);
          items[plan.itemIndex]!.endpointId = id;
        }

        await this.persistEndpoints();
      } catch (err) {
        for (const state of createdStates) {
          this.endpoints.delete(state.record.id);
        }
        for (const secret of createdSecrets) {
          await this.deleteEndpointSecret(
            secret.endpointId,
            secret.secretRef,
          ).catch(() => undefined);
        }
        throw err;
      }

      for (const state of createdStates) {
        if (state.record.privateTunnelId) {
          this.tunnels.bind(
            state.record.baseUrl,
            state.record.privateTunnelId,
            false,
            state.record.privateTunnelProvider ?? "github",
          );
        }
        this.broadcast({
          event: "endpoint_status",
          data: this.buildStatusEvent(state),
        });
        if (
          state.record.enabled &&
          this.federatedListeners.size > 0 &&
          !this.stopped
        ) {
          this.startEndpointUpstream(state);
        }
      }

      let importedCount = 0;
      let needsKeyCount = 0;
      let skippedSelfCount = 0;
      let skippedDuplicateCount = 0;
      let failedCount = 0;
      for (const item of items) {
        switch (item.outcome) {
          case "imported":
            importedCount++;
            break;
          case "imported_needs_key":
            needsKeyCount++;
            break;
          case "skipped_self":
            skippedSelfCount++;
            break;
          case "skipped_duplicate":
            skippedDuplicateCount++;
            break;
          case "failed":
            failedCount++;
            break;
        }
      }

      return {
        importedCount,
        needsKeyCount,
        skippedSelfCount,
        skippedDuplicateCount,
        failedCount,
        items,
      };
    });
  }

  async proxyGetAgentConfigOptions(
    endpointId: string,
    agentId: AgentId,
  ): Promise<SessionConfigOptions> {
    const state = this.requireEnabledEndpoint(endpointId);
    return this.requestPeerJson(state, {
      path: `/api/v1/agents/${encodeURIComponent(agentId)}/config-options`,
      method: "GET",
      schema: SessionConfigOptionsSchema,
    });
  }

  async proxySessionProjects(endpointId: string, ids: string[]) {
    return this.requestPeerJson(this.requireEnabledEndpoint(endpointId), {
      path: "/api/v1/podium/projects",
      method: "POST",
      body: { ids },
      schema: SessionProjectsSchema,
    });
  }

  async proxyGetWorkspaces(endpointId: string) {
    const state = this.requireEnabledEndpoint(endpointId);
    return this.requestPeerJson(state, {
      path: "/api/v1/podium/workspaces",
      method: "GET",
      schema: PodiumWorkspacesResponseSchema,
    });
  }

  async proxyGetDirectories(
    endpointId: string,
    query: { path?: string; showHidden?: boolean },
  ) {
    const state = this.requireEnabledEndpoint(endpointId);
    const params = new URLSearchParams();
    if (query.path !== undefined) {
      params.set("path", query.path);
    }
    if (query.showHidden) {
      params.set("showHidden", "1");
    }
    const qs = params.toString();
    return this.requestPeerJson(state, {
      path: `/api/v1/podium/directories${qs ? `?${qs}` : ""}`,
      method: "GET",
      schema: PodiumDirectoriesResponseSchema,
    });
  }

  async proxyCreateSession(
    endpointId: string,
    body: {
      agentId: AgentId;
      cwd: string;
      text: string;
      clientRequestId?: string;
      config?: UpdateSessionConfigInput;
    },
  ): Promise<CreateSessionResult> {
    const state = this.requireEnabledEndpoint(endpointId);
    const raw = await this.requestPeerJson(state, {
      path: "/api/v1/sessions",
      method: "POST",
      body,
      schema: CreateSessionResponseSchema,
      isMutation: true,
    });
    const session = federateSession(state.record, raw.session);
    if (!session) {
      throw new EndpointOperationError(
        502,
        "endpoint_invalid_response",
        "Remote endpoint returned an invalid session identifier",
      );
    }
    return {
      session,
      ...(raw.turnId ? { turnId: raw.turnId } : {}),
    };
  }

  async proxyUpdateWorkspaceAccess(
    endpointId: string,
    input: WorkspaceAccess,
  ): Promise<WorkspaceAccess> {
    const state = this.requireEnabledEndpoint(endpointId);
    const generation = state.generation;
    if (!this.matchesVerifiedOwner(endpointId, input.ownerNodeId)) {
      throw new EndpointOperationError(
        409,
        "endpoint_modified",
        "The target computer changed. Refresh the preview.",
      );
    }
    const result = await this.requestPeerJson(state, {
      path: "/api/v1/podium/settings/workspace-access",
      method: "PATCH",
      body: input,
      schema: WorkspaceAccessSchema,
      requireAdmin: true,
      isMutation: true,
    });
    if (
      this.endpoints.get(endpointId) !== state ||
      generation !== state.generation ||
      result.ownerNodeId !== input.ownerNodeId ||
      result.allowOutsideWorkspaceAccess !== input.allowOutsideWorkspaceAccess
    ) {
      throw new EndpointOperationError(
        409,
        "endpoint_modified",
        "Could not verify the change. Check workspace access on the session computer.",
      );
    }
    return result;
  }

  async proxySessionPreview(
    endpointId: string,
    remoteSessionId: string,
    input: SessionPreviewRequest,
    signal: AbortSignal,
  ) {
    const state = this.requireEnabledEndpoint(endpointId);
    if (!this.matchesVerifiedOwner(endpointId, input.ownerNodeId)) {
      throw new EndpointOperationError(
        409,
        "endpoint_modified",
        "The session owner changed. Refresh the session list.",
      );
    }
    const result = await this.requestPeerJson(state, {
      path: `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}/preview`,
      method: "POST",
      body: input,
      schema: SessionPreviewSchema,
      signal,
      requireAdmin: true,
      // Allow JSON escaping of quotes, backslashes and line breaks, plus the path and envelope.
      maxBodyBytes: 2 * MAX_PREVIEW_HTML_BYTES + 64 * 1024,
    });
    if (!this.matchesVerifiedOwner(endpointId, input.ownerNodeId)) {
      throw new EndpointOperationError(
        409,
        "endpoint_modified",
        "The session owner changed. Refresh the session list.",
      );
    }
    const interactive = "kind" in input;
    if (interactive !== (result.kind === "visualization")) {
      throw new EndpointOperationError(
        502,
        "preview_unsupported",
        "Unexpected preview type from the session computer.",
      );
    }
    return result;
  }

  async proxyReadTaskOutput(
    endpointId: string,
    remoteSessionId: string,
    taskId: string,
    input: ReadTaskOutputRequest,
    signal: AbortSignal,
  ) {
    const state = this.requireEnabledEndpoint(endpointId);
    const peerLabel = state.record.name;
    if (!this.matchesVerifiedOwner(endpointId, input.ownerNodeId)) {
      throw new EndpointOperationError(
        409,
        "endpoint_modified",
        "The session owner changed. Refresh the session list.",
      );
    }
    const result = await this.requestPeerJson(state, {
      path: `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}/tasks/${encodeURIComponent(taskId)}/output`,
      method: "POST",
      body: input,
      schema: ReadTaskOutputResponseSchema,
      signal,
      requireAdmin: true,
      requiredFeature: {
        feature: TASK_CONTROLS_V1_FEATURE,
        message: `Remote host "${peerLabel}" does not support task log viewing. Update Agent Maestro on that machine.`,
      },
      // Control characters (e.g. ANSI escape sequences) expand up to 6x in JSON (`\u001b`).
      maxBodyBytes: 6 * MAX_TASK_OUTPUT_BYTES + 64 * 1024,
    });
    if (!this.matchesVerifiedOwner(endpointId, input.ownerNodeId)) {
      throw new EndpointOperationError(
        409,
        "endpoint_modified",
        "The session owner changed. Refresh the session list.",
      );
    }
    return result;
  }

  async proxyStopTask(
    endpointId: string,
    remoteSessionId: string,
    taskId: string,
    input: StopTaskRequest,
  ) {
    const state = this.requireEnabledEndpoint(endpointId);
    const peerLabel = state.record.name;
    if (!this.matchesVerifiedOwner(endpointId, input.ownerNodeId)) {
      throw new EndpointOperationError(
        409,
        "endpoint_modified",
        "The session owner changed. Refresh the session list.",
      );
    }
    return this.requestPeerJson(state, {
      path: `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}/tasks/${encodeURIComponent(taskId)}/stop`,
      method: "POST",
      body: input,
      schema: StopTaskResponseSchema,
      requireAdmin: true,
      isMutation: true,
      requiredFeature: {
        feature: TASK_CONTROLS_V1_FEATURE,
        message: `Remote host "${peerLabel}" does not support stopping background tasks. Update Agent Maestro on that machine.`,
      },
    });
  }

  async proxyGetSession(
    endpointId: string,
    remoteSessionId: string,
    requestExternal = false,
    options?: { includeSubagentInteractions?: boolean },
  ): Promise<UnifiedSession> {
    const state = this.requireEnabledEndpoint(endpointId);
    const external = requestExternal && state.record.hasApiKey;
    const includeSubagentInteractions = Boolean(
      options?.includeSubagentInteractions,
    );
    let raw: UnifiedSession;
    try {
      raw = await this.requestPeerJson(state, {
        requireAdmin: external,
        path: (features) => {
          const params = new URLSearchParams();
          if (external) {
            params.set("externalReply", "1");
          }
          if (
            includeSubagentInteractions &&
            features?.includes(BACKGROUND_TASKS_V1_FEATURE)
          ) {
            params.set("includeSubagentInteractions", "1");
          }
          const query = params.size ? `?${params.toString()}` : "";
          return `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}${query}`;
        },
        method: "GET",
        schema: UnifiedSessionSchema,
      });
    } catch (e) {
      if (
        external &&
        e instanceof EndpointOperationError &&
        e.code === "federation_admin_key_required"
      ) {
        return this.proxyGetSession(
          endpointId,
          remoteSessionId,
          false,
          options,
        );
      }
      throw e;
    }
    const session =
      raw.id === remoteSessionId
        ? federateSession(state.record, raw, external)
        : undefined;
    if (!session) {
      throw new EndpointOperationError(
        502,
        "endpoint_invalid_response",
        "Remote endpoint returned an invalid session identifier",
      );
    }
    if (
      !includeSubagentInteractions &&
      session.pendingInteractions?.some((p) => Boolean(p.origin))
    ) {
      return {
        ...session,
        pendingInteractions: session.pendingInteractions.filter(
          (p) => !p.origin,
        ),
      };
    }
    return session;
  }

  async proxyGetSessionEventsSnapshot(
    endpointId: string,
    remoteSessionId: string,
    afterSeq: number,
    page?: TranscriptWindow,
    options?: { includeNotices?: boolean },
  ): Promise<UnifiedEvent[] | z.infer<typeof TranscriptPageSchema>> {
    return this.proxyGetEventsSnapshotInternal(
      endpointId,
      `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}/events`,
      afterSeq,
      page,
      options,
    );
  }

  async proxyGetTaskEventsSnapshot(
    endpointId: string,
    remoteSessionId: string,
    taskId: string,
    afterSeq: number,
    page?: TranscriptWindow,
    options?: { includeNotices?: boolean },
  ): Promise<UnifiedEvent[] | z.infer<typeof TranscriptPageSchema>> {
    const state = this.requireEnabledEndpoint(endpointId);
    const peerLabel = state.record.name;
    return this.proxyGetEventsSnapshotInternal(
      endpointId,
      `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}/tasks/${encodeURIComponent(taskId)}/events`,
      afterSeq,
      page,
      {
        ...options,
        requiredFeature: {
          feature: SUBAGENT_TRANSCRIPTS_V1_FEATURE,
          message: `Remote host "${peerLabel}" does not support subagent transcript drill-down. Update Agent Maestro on that machine.`,
        },
      },
    );
  }

  private async proxyGetEventsSnapshotInternal(
    endpointId: string,
    basePath: string,
    afterSeq: number,
    page?: TranscriptWindow,
    options?: {
      includeNotices?: boolean;
      requiredFeature?: { feature: string; message: string };
    },
  ): Promise<UnifiedEvent[] | z.infer<typeof TranscriptPageSchema>> {
    const state = this.requireEnabledEndpoint(endpointId);
    const includeNotices = Boolean(options?.includeNotices);
    const params = new URLSearchParams();
    if (afterSeq > 0) {
      params.set("afterSeq", String(afterSeq));
    } else {
      appendTranscriptWindow(params, page);
    }
    let limit = page?.turnLimit ?? 0;
    const schema = z
      .union([z.array(UnifiedEventSchema), TranscriptPageSchema])
      .refine((result) => {
        const events = Array.isArray(result) ? result : result.events;
        return events.every((event, i) => !i || event.seq > events[i - 1].seq);
      });
    for (;;) {
      try {
        const events = await this.requestPeerJson(state, {
          path: (features) => {
            const reqParams = new URLSearchParams(params);
            if (
              includeNotices &&
              features?.includes(BACKGROUND_TASKS_V1_FEATURE)
            ) {
              reqParams.set("includeNotices", "1");
            }
            const query = reqParams.size ? "?" + reqParams.toString() : "";
            return `${basePath}${query}`;
          },
          method: "GET",
          schema,
          historyPage: !!page,
          maxBodyBytes: SESSION_SNAPSHOT_MAX_BYTES,
          requiredFeature: options?.requiredFeature,
        });
        if (
          page?.generation &&
          (Array.isArray(events) || events.generation !== page.generation)
        ) {
          throw new EndpointOperationError(
            409,
            "transcript_reset",
            "Transcript changed",
          );
        }
        // Older peers may ignore the window and return the entire transcript.
        // Compute window boundaries BEFORE stripping `agent_notice` so repeated
        // autonomous wake-ups still bound `turnLimit` for legacy callers, while
        // skipping trailing suppressed notices before `beforeSeq`.
        const windowOptions = includeNotices
          ? undefined
          : { excludeNotices: true };
        if (Array.isArray(events)) {
          const windowed = transcriptWindow(events, page, windowOptions);
          const filtered = includeNotices
            ? windowed
            : windowed.filter((e) => e.type !== "agent_notice");
          return filtered.map((e) =>
            rewriteUnifiedEventForFederation(endpointId, e),
          );
        }
        const windowed = transcriptWindow(events.events, page, windowOptions);
        const rows = (
          includeNotices
            ? windowed
            : windowed.filter((e) => e.type !== "agent_notice")
        ).map((e) => rewriteUnifiedEventForFederation(endpointId, e));
        if (!page?.generation) {
          return rows;
        }
        const openers = new Map(
          rows.filter(isTurnOpener).map((e) => [e.seq, e.id]),
        );
        return {
          ...events,
          events: rows,
          outcomes: events.outcomes.filter(
            (o) =>
              o.generation === events.generation &&
              openers.get(o.opener.seq) === o.opener.id,
          ),
        };
      } catch (err) {
        if (
          !page?.beforeSeq ||
          limit <= 1 ||
          !(err instanceof EndpointOperationError) ||
          err.code !== "history_page_too_large"
        ) {
          throw err;
        }
        // Retry the read at the same exclusive cursor with fewer whole turns.
        limit = Math.floor(limit / 2);
        params.set("turnLimit", String(limit));
      }
    }
  }

  async proxyDeleteSession(
    endpointId: string,
    remoteSessionId: string,
    ownerNodeId: string,
    options?: DeleteSessionOptions,
  ): Promise<{ deleted: true; sessionId: string; ownerNodeId: string }> {
    const state = this.requireEnabledEndpoint(endpointId);
    const generation = state.generation;
    if (!ownerNodeId || !this.matchesVerifiedOwner(endpointId, ownerNodeId)) {
      throw new EndpointOperationError(
        409,
        "endpoint_modified",
        "The session owner changed. Refresh the session list.",
      );
    }
    const queryParams = new URLSearchParams({ ownerNodeId });
    await this.requestPeerJson(state, {
      path: (features) => {
        const reqParams = new URLSearchParams(queryParams);
        if (
          options?.confirmBackgroundStop &&
          features?.includes(BACKGROUND_TASKS_V1_FEATURE)
        ) {
          reqParams.set("confirmBackgroundStop", "1");
        }
        return `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}?${reqParams.toString()}`;
      },
      method: "DELETE",
      schema: DeleteSessionResponseSchema,
      requireAdmin: true,
      isMutation: true,
    });
    const federatedId = makeFederatedSessionId(endpointId, remoteSessionId);
    if (
      this.endpoints.get(endpointId) === state &&
      state.generation === generation
    ) {
      state.sessionsCache = state.sessionsCache.filter(
        (s) => s.id !== federatedId,
      );
      if (state.subagentSessionsCache) {
        state.subagentSessionsCache = {
          ...state.subagentSessionsCache,
          sessions: state.subagentSessionsCache.sessions.filter(
            (s) =>
              s.id !== federatedId &&
              s.lineage?.parentSessionId !== federatedId,
          ),
        };
      }
      state.syncVersion++;
      const delta: SessionDelta = {
        type: "session_removed",
        sessionId: federatedId,
        deleted: true,
      };
      if (state.syncingSnapshot) {
        // Retain for snapshot reconciliation even if the sync buffer is full or
        // the snapshot retries, AND broadcast immediately so connected tabs
        // never wait on (or lose to) an in-flight snapshot sync.
        const alreadyRecorded = state.syncDeletedIds.has(federatedId);
        state.syncDeletedIds.add(federatedId);
        if (state.syncBuffer.length > 0) {
          let removedBytes = 0;
          state.syncBuffer = state.syncBuffer.filter((item) => {
            if (item.delta.sessionId === federatedId) {
              removedBytes += item.bytes;
              return false;
            }
            return true;
          });
          state.syncBufferBytes = Math.max(
            0,
            state.syncBufferBytes - removedBytes,
          );
        }
        const approxBytes = Buffer.byteLength(JSON.stringify(delta), "utf8");
        if (
          state.syncBuffer.length < MAX_SYNC_BUFFER_FRAMES &&
          state.syncBufferBytes + approxBytes <= MAX_SYNC_BUFFER_BYTES
        ) {
          state.syncBuffer.push({ delta, bytes: approxBytes });
          state.syncBufferBytes += approxBytes;
        }
        if (!alreadyRecorded) {
          this.broadcast({
            event: "session_removed",
            data: delta,
          });
        }
      } else {
        this.broadcast({
          event: "session_removed",
          data: delta,
        });
      }
    }
    return {
      deleted: true,
      sessionId: federatedId,
      ownerNodeId,
    };
  }

  async proxyRenameSession(
    endpointId: string,
    remoteSessionId: string,
    title: string,
  ): Promise<UnifiedSession> {
    const state = this.requireEnabledEndpoint(endpointId);
    const raw = await this.requestPeerJson(state, {
      path: `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}`,
      method: "PATCH",
      body: { title },
      schema: UnifiedSessionSchema,
      isMutation: true,
    });
    const session = federateSession(state.record, raw);
    if (!session) {
      throw new EndpointOperationError(
        502,
        "endpoint_invalid_response",
        "Remote endpoint returned an invalid session identifier",
      );
    }
    return session;
  }

  async proxyGetSessionConfigOptions(
    endpointId: string,
    remoteSessionId: string,
  ): Promise<SessionConfigOptions> {
    const state = this.requireEnabledEndpoint(endpointId);
    return this.requestPeerJson(state, {
      path: `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}/config-options`,
      method: "GET",
      schema: SessionConfigOptionsSchema,
    });
  }

  async proxyUpdateSessionConfig(
    endpointId: string,
    remoteSessionId: string,
    patch: UpdateSessionConfigInput,
  ): Promise<UnifiedSession> {
    const state = this.requireEnabledEndpoint(endpointId);
    const raw = await this.requestPeerJson(state, {
      path: `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}/config`,
      method: "PATCH",
      body: patch,
      schema: UnifiedSessionSchema,
      isMutation: true,
    });
    const session = federateSession(state.record, raw);
    if (!session) {
      throw new EndpointOperationError(
        502,
        "endpoint_invalid_response",
        "Remote endpoint returned an invalid session identifier",
      );
    }
    return session;
  }

  async proxyGetExternalReplyStatus(
    endpointId: string,
    remoteSessionId: string,
    input: ReplyLookup,
  ) {
    return this.requestPeerJson(this.requireEnabledEndpoint(endpointId), {
      path: `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}/reply-status`,
      method: "POST",
      body: input,
      schema: ReplyStatusSchema,
      requireAdmin: true,
    });
  }

  async proxySendMessage(
    endpointId: string,
    remoteSessionId: string,
    input: SendMessageInput,
  ): Promise<SendMessageResult> {
    const state = this.requireEnabledEndpoint(endpointId);
    return this.requestPeerJson(state, {
      path: `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}/messages`,
      method: "POST",
      body: input,
      schema: SendMessageResponseSchema,
      requireAdmin: input.mode === "externalReply",
      isMutation: true,
    });
  }

  async proxyInterruptTurn(
    endpointId: string,
    remoteSessionId: string,
  ): Promise<{ interrupted: boolean }> {
    const state = this.requireEnabledEndpoint(endpointId);
    return this.requestPeerJson(state, {
      path: `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}/interrupt`,
      method: "POST",
      schema: InterruptTurnResponseSchema,
      isMutation: true,
    });
  }

  async proxyForkSession(
    endpointId: string,
    remoteSessionId: string,
    body?: { title?: string; clientRequestId?: string },
  ): Promise<ForkSessionResult> {
    const state = this.requireEnabledEndpoint(endpointId);
    const raw = await this.requestPeerJson(state, {
      path: `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}/fork`,
      method: "POST",
      body: body ?? {},
      schema: ForkSessionResponseSchema,
      isMutation: true,
    });
    const session = federateSession(state.record, raw.session);
    const forkedFrom = rewriteLocalSessionId(endpointId, raw.forkedFrom);
    if (!session || !forkedFrom) {
      throw new EndpointOperationError(
        502,
        "endpoint_invalid_response",
        "Remote endpoint returned an invalid forked session identifier",
      );
    }
    return { session, forkedFrom };
  }

  async proxyReplyInteraction(
    endpointId: string,
    remoteSessionId: string,
    requestId: string,
    reply: InteractionReply,
  ): Promise<{ resolved: boolean }> {
    const state = this.requireEnabledEndpoint(endpointId);
    return this.requestPeerJson(state, {
      path: `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}/interactions/${encodeURIComponent(requestId)}`,
      method: "POST",
      body: reply,
      schema: InteractionReplyResponseSchema,
      isMutation: true,
    });
  }

  private rewriteQueueSnapshot(
    endpointId: string,
    snapshot: SessionQueueSnapshot,
  ): SessionQueueSnapshot {
    const rewrittenSessionId = rewriteLocalSessionId(
      endpointId,
      snapshot.sessionId,
    );
    if (!rewrittenSessionId) {
      throw new EndpointOperationError(
        502,
        "endpoint_invalid_response",
        "Remote endpoint returned an invalid queue session identifier",
      );
    }
    return {
      ...snapshot,
      sessionId: rewrittenSessionId,
    };
  }

  async proxyGetSessionQueue(
    endpointId: string,
    remoteSessionId: string,
  ): Promise<SessionQueueSnapshot> {
    const state = this.requireEnabledEndpoint(endpointId);
    const raw = await this.requestPeerJson(state, {
      path: `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}/queue`,
      method: "GET",
      schema: SessionQueueSnapshotSchema,
      maxBodyBytes: QUEUE_JSON_MAX_BYTES,
    });
    return this.rewriteQueueSnapshot(endpointId, raw);
  }

  async proxyEnqueueSessionMessage(
    endpointId: string,
    remoteSessionId: string,
    input: EnqueueSessionMessageInput,
  ): Promise<EnqueueSessionMessageResult> {
    const state = this.requireEnabledEndpoint(endpointId);
    const { data: raw, status } = await this.requestPeerJsonWithStatus(state, {
      path: `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}/queue`,
      method: "POST",
      body: input,
      schema: EnqueueSessionMessageResponseSchema,
      maxBodyBytes: QUEUE_JSON_MAX_BYTES,
      isMutation: true,
    });
    const deduplicated = raw.deduplicated ?? status === 200;
    return {
      ...raw,
      queue: this.rewriteQueueSnapshot(endpointId, raw.queue),
      ...(deduplicated ? { deduplicated: true } : { deduplicated: false }),
    };
  }

  async proxyUpdateSessionQueueItem(
    endpointId: string,
    remoteSessionId: string,
    itemId: string,
    text: string,
  ): Promise<UpdateSessionQueueItemResult> {
    const state = this.requireEnabledEndpoint(endpointId);
    const raw = await this.requestPeerJson(state, {
      path: `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}/queue/${encodeURIComponent(itemId)}`,
      method: "PATCH",
      body: { text },
      schema: UpdateSessionQueueItemResponseSchema,
      maxBodyBytes: QUEUE_JSON_MAX_BYTES,
      isMutation: true,
    });
    return {
      ...raw,
      queue: this.rewriteQueueSnapshot(endpointId, raw.queue),
    };
  }

  async proxyDeleteSessionQueueItem(
    endpointId: string,
    remoteSessionId: string,
    itemId: string,
  ): Promise<SessionQueueSnapshot> {
    const state = this.requireEnabledEndpoint(endpointId);
    const raw = await this.requestPeerJson(state, {
      path: `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}/queue/${encodeURIComponent(itemId)}`,
      method: "DELETE",
      schema: SessionQueueMutationResponseSchema,
      maxBodyBytes: QUEUE_JSON_MAX_BYTES,
      isMutation: true,
    });
    return this.rewriteQueueSnapshot(endpointId, raw.queue);
  }

  async proxyReorderSessionQueue(
    endpointId: string,
    remoteSessionId: string,
    itemIds: string[],
  ): Promise<SessionQueueSnapshot> {
    const state = this.requireEnabledEndpoint(endpointId);
    const raw = await this.requestPeerJson(state, {
      path: `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}/queue/reorder`,
      method: "POST",
      body: { itemIds },
      schema: SessionQueueMutationResponseSchema,
      maxBodyBytes: QUEUE_JSON_MAX_BYTES,
      isMutation: true,
    });
    return this.rewriteQueueSnapshot(endpointId, raw.queue);
  }

  async proxyResumeSessionQueue(
    endpointId: string,
    remoteSessionId: string,
    input?: ResumeSessionQueueInput,
  ): Promise<SessionQueueSnapshot> {
    const state = this.requireEnabledEndpoint(endpointId);
    const raw = await this.requestPeerJson(state, {
      path: `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}/queue/resume`,
      method: "POST",
      body: input ?? {},
      schema: SessionQueueMutationResponseSchema,
      maxBodyBytes: QUEUE_JSON_MAX_BYTES,
      isMutation: true,
    });
    return this.rewriteQueueSnapshot(endpointId, raw.queue);
  }

  async proxyClearSessionQueue(
    endpointId: string,
    remoteSessionId: string,
  ): Promise<SessionQueueSnapshot> {
    const state = this.requireEnabledEndpoint(endpointId);
    const raw = await this.requestPeerJson(state, {
      path: `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}/queue`,
      method: "DELETE",
      schema: SessionQueueMutationResponseSchema,
      maxBodyBytes: QUEUE_JSON_MAX_BYTES,
      isMutation: true,
    });
    return this.rewriteQueueSnapshot(endpointId, raw.queue);
  }

  // ==========================================================================
  // Proxied Per-Session SSE Stream
  // ==========================================================================

  /**
   * Reserves a bounded remote session SSE stream slot and verifies the peer
   * before `podiumRoutes.ts` commits `200 text/event-stream` response headers.
   */
  async prepareRemoteSessionStream(
    endpointId: string,
    remoteSessionId: string,
    options?: {
      requiredFeature?: { feature: string; message?: string };
    },
  ): Promise<{
    state: EndpointRuntimeState;
    normalized: NormalizedEndpointUrl;
    apiKey: string | undefined;
    ticket?: TunnelTicket;
    features?: readonly string[];
    federatedId: string;
    streamCtrl: AbortController;
    generation: number;
    release: () => void;
  }> {
    const state = this.requireEnabledEndpoint(endpointId);
    if (
      this.totalActiveSessionStreams >= MAX_CONCURRENT_PEER_SESSION_STREAMS ||
      state.activeSessionStreams >= MAX_STREAMS_PER_ENDPOINT
    ) {
      throw new EndpointOperationError(
        429,
        "too_many_streams",
        "Too many concurrent remote session streams open",
      );
    }

    // Reserve stream slots AND register the AbortController synchronously
    // BEFORE awaiting the peer handshake so concurrent opens cannot bypass
    // caps and any in-place URL/key PATCH or delete immediately aborts the
    // in-flight handshake.
    const reservedStopEpoch = this.stopEpoch;
    const startGen = state.generation;
    const streamCtrl = new AbortController();
    this.totalActiveSessionStreams++;
    state.activeSessionStreams++;
    this.activeSessionStreamControllers.add(streamCtrl);
    state.sessionStreamControllers.add(streamCtrl);

    let released = false;
    const release = () => {
      if (released) {
        return;
      }
      released = true;
      this.activeSessionStreamControllers.delete(streamCtrl);
      state.sessionStreamControllers.delete(streamCtrl);
      if (this.stopEpoch !== reservedStopEpoch) {
        return;
      }
      this.totalActiveSessionStreams = Math.max(
        0,
        this.totalActiveSessionStreams - 1,
      );
      state.activeSessionStreams = Math.max(0, state.activeSessionStreams - 1);
    };

    let verified: {
      ticket?: TunnelTicket;
      normalized: NormalizedEndpointUrl;
      apiKey: string | undefined;
      features?: string[];
    };
    try {
      verified = await this.ensureVerifiedPeer(state, {
        signal: streamCtrl.signal,
      });
      if (
        this.stopped ||
        streamCtrl.signal.aborted ||
        this.stopEpoch !== reservedStopEpoch ||
        state.generation !== startGen ||
        this.endpoints.get(endpointId) !== state ||
        !state.record.enabled
      ) {
        throw new EndpointOperationError(
          503,
          "endpoint_disabled",
          `Remote endpoint "${state.record.name}" is unavailable`,
        );
      }
      if (
        options?.requiredFeature &&
        !verified.features?.includes(options.requiredFeature.feature)
      ) {
        throw new EndpointOperationError(
          501,
          "endpoint_feature_unsupported",
          options.requiredFeature.message ??
            `Remote host "${state.record.name}" does not support this feature. Update Agent Maestro on that machine.`,
        );
      }
    } catch (err) {
      release();
      throw err;
    }

    return {
      state,
      normalized: verified.normalized,
      apiKey: verified.apiKey,
      ticket: verified.ticket,
      features: verified.features,
      federatedId: makeFederatedSessionId(endpointId, remoteSessionId),
      streamCtrl,
      generation: startGen,
      release,
    };
  }

  /** Only retry a rejected opening. Mid-stream drops use the existing cursor recovery. */
  private async openPeerStream(
    state: EndpointRuntimeState,
    ticket: TunnelTicket | undefined,
    input: PeerSseRequestInput,
  ) {
    try {
      await safePeerSseRequest(input, this.transportOptions);
    } catch (err) {
      if (
        !(err instanceof PeerSseStatusError) ||
        !ticket ||
        input.signal?.aborted
      ) {
        throw err;
      }
      const target = normalizeAndValidateEndpointUrl(input.baseUrl);
      if (
        !(await this.rejectedTicket(
          { status: err.status, headers: err.headers, target },
          ticket,
          input.signal,
        )) ||
        input.signal?.aborted
      ) {
        throw err;
      }
      const fresh = await this.ensureVerifiedPeer(state, {
        forceReverify: true,
        signal: input.signal,
        rejected: ticket,
        noRenew: true,
      });
      if (
        input.signal?.aborted ||
        !fresh.ticket ||
        fresh.normalized.baseUrl !== input.baseUrl
      ) {
        throw err;
      }
      await safePeerSseRequest(
        {
          ...input,
          headers: {
            ...input.headers,
            ...this.buildPeerHeaders(fresh.apiKey, fresh.ticket),
          },
        },
        this.transportOptions,
      );
    }
  }

  /**
   * Streams and sanitizes SSE frames from a remote session (or read-only
   * subagent task child stream when `taskId` is set) into `emitFrame`.
   * Emits a hub-synthesized `peer_error` frame before returning on failure.
   */
  async runRemoteSessionStream(input: {
    prepared: Awaited<
      ReturnType<EndpointManager["prepareRemoteSessionStream"]>
    >;
    remoteSessionId: string;
    taskId?: string;
    afterSeq: number;
    outcomeFrom?: number;
    page?: TranscriptWindow;
    includeNotices?: boolean;
    includeSubagentInteractions?: boolean;
    signal: AbortSignal;
    onOpen?: (controls: PeerSseStreamControls) => void;
    emitFrame: (event: string, data: unknown, id?: string | number) => void;
  }): Promise<void> {
    const {
      prepared,
      remoteSessionId,
      taskId,
      afterSeq,
      signal,
      onOpen,
      emitFrame,
    } = input;
    const {
      state,
      normalized,
      apiKey,
      federatedId,
      streamCtrl,
      generation,
      features,
    } = prepared;
    const endpointId = state.record.id;
    const includeNotices = Boolean(input.includeNotices);
    const includeSubagentInteractions = Boolean(
      input.includeSubagentInteractions,
    );
    const peerSupportsBackgroundTasks = Boolean(
      features?.includes(BACKGROUND_TASKS_V1_FEATURE),
    );

    const onOuterAbort = () => streamCtrl.abort();
    if (
      signal.aborted ||
      streamCtrl.signal.aborted ||
      this.stopped ||
      state.generation !== generation ||
      this.endpoints.get(endpointId) !== state ||
      !state.record.enabled
    ) {
      streamCtrl.abort();
    } else {
      signal.addEventListener("abort", onOuterAbort, { once: true });
    }

    const params = new URLSearchParams({ stream: "1" });
    if (afterSeq > 0) {
      params.set("afterSeq", String(afterSeq));
    }
    if (input.outcomeFrom) {
      params.set("outcomeFrom", String(input.outcomeFrom));
    }
    if (includeNotices && peerSupportsBackgroundTasks) {
      params.set("includeNotices", "1");
    }
    if (!taskId && includeSubagentInteractions && peerSupportsBackgroundTasks) {
      params.set("includeSubagentInteractions", "1");
    }
    appendTranscriptWindow(params, input.page);
    const headers = this.buildPeerHeaders(
      apiKey,
      prepared.ticket,
      afterSeq > 0 ? { "Last-Event-ID": String(afterSeq) } : undefined,
    );
    const streamPath = taskId
      ? `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}/tasks/${encodeURIComponent(taskId)}/events?${params.toString()}`
      : `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}/events?${params.toString()}`;

    const suppressedNoticeOpeners = new Map<number, string>();
    const startSseOpenEpoch = state.sseOpenEpoch;
    try {
      await this.openPeerStream(state, prepared.ticket, {
        baseUrl: normalized.baseUrl,
        path: streamPath,
        headers,
        connectTimeoutMs: this.sseConnectTimeoutMs,
        idleTimeoutMs: this.sseIdleTimeoutMs,
        maxFrameBytes: MAX_SSE_FRAME_BYTES,
        signal: streamCtrl.signal,
        onOpen: (_response, controls) => {
          onOpen?.(controls);
        },
        onFrame: (frame) => {
          this.handleRemoteSessionSseFrame(
            endpointId,
            federatedId,
            frame,
            emitFrame,
            {
              includeNotices,
              includeSubagentInteractions: taskId
                ? false
                : includeSubagentInteractions,
              suppressedNoticeOpeners,
              taskStream: Boolean(taskId),
            },
          );
        },
      });
    } catch (err) {
      if (streamCtrl.signal.aborted || signal.aborted) {
        return;
      }
      let code = "stream_dropped";
      let message = "Remote session stream disconnected";
      const recoveredDuringStream =
        state.sseConnected && state.sseOpenEpoch > startSseOpenEpoch;
      const isCurrentState =
        state.generation === generation &&
        this.endpoints.get(endpointId) === state;
      if (err instanceof EndpointOperationError) {
        const mappedStatus = this.errorCodeToStatus(err.code);
        const suppressedStaleUnreachable =
          err.status === 502 &&
          isCurrentState &&
          mappedStatus === "unreachable" &&
          recoveredDuringStream &&
          !this.isNonRetryableErrorCode(err.code);
        code = suppressedStaleUnreachable ? "stream_dropped" : err.code;
        message = err.message;
      } else if (err instanceof PeerSseStatusError) {
        const mapped = this.mapUpstreamHttpError(
          {
            status: err.status,
            headers: err.headers,
            bodyText: err.bodyText,
            target: normalized,
          },
          endpointId,
        );
        code = mapped.code;
        message = mapped.message;
        const mappedStatus = this.errorCodeToStatus(mapped.code);
        const suppressedStaleUnreachable =
          mapped.status === 502 &&
          isCurrentState &&
          mappedStatus === "unreachable" &&
          recoveredDuringStream &&
          !this.isNonRetryableErrorCode(mapped.code);
        if (suppressedStaleUnreachable) {
          // Global SSE already reconnected while this stream open failed with a
          // transient 502; avoid marking the recovered peer unreachable AND emit
          // `stream_dropped` so browser backoff retries instead of parking offline.
          code = "stream_dropped";
        } else if (
          mapped.status === 502 &&
          isCurrentState &&
          !(mappedStatus === "unreachable" && recoveredDuringStream)
        ) {
          this.setEndpointStatus(state, mappedStatus, {
            lastError: mapped.message,
            lastErrorCode: mapped.code,
          });
          if (
            mappedStatus === "unreachable" &&
            !this.isNonRetryableErrorCode(mapped.code) &&
            state.sseConnected &&
            !state.syncingSnapshot
          ) {
            this.scheduleLiveReadRecovery(state, generation);
          }
        }
      } else if (err instanceof PeerTransportError) {
        // A header timeout or early socket reset may affect only this
        // session. No global status change would wake it.
        code =
          err.afterDispatch ||
          err.code === "timeout" ||
          err.code === "network_error"
            ? "stream_dropped"
            : "endpoint_unreachable";
        message = err.message;
      }
      emitFrame("peer_error", {
        sessionId: federatedId,
        endpointId,
        code,
        message,
      });
    } finally {
      signal.removeEventListener("abort", onOuterAbort);
      prepared.release();
    }
  }

  private handleRemoteSessionSseFrame(
    endpointId: string,
    federatedId: string,
    frame: ParsedSseFrame,
    emitFrame: (event: string, data: unknown, id?: string | number) => void,
    options?: {
      includeNotices?: boolean;
      includeSubagentInteractions?: boolean;
      suppressedNoticeOpeners?: Map<number, string>;
      taskStream?: boolean;
    },
  ): void {
    const parsedJson = parseJsonSafe(frame.data);
    if (parsedJson === undefined) {
      return;
    }

    switch (frame.event) {
      case "event": {
        const ev = UnifiedEventSchema.safeParse(parsedJson);
        if (!ev.success) {
          return;
        }
        if (!options?.includeNotices && ev.data.type === "agent_notice") {
          if (ev.data.opensTurn) {
            options?.suppressedNoticeOpeners?.set(ev.data.seq, ev.data.id);
          }
          return;
        }
        emitFrame(
          "event",
          rewriteUnifiedEventForFederation(endpointId, ev.data),
          ev.data.seq,
        );
        return;
      }
      case "interaction_request": {
        const inter = PendingInteractionSchema.safeParse(parsedJson);
        if (!inter.success) {
          return;
        }
        if (!options?.includeSubagentInteractions && inter.data.origin) {
          return;
        }
        const rewrittenSessionId = rewriteLocalSessionId(
          endpointId,
          inter.data.sessionId,
        );
        if (!rewrittenSessionId) {
          return;
        }
        const rewrittenOrigin = rewriteInteractionOrigin(
          endpointId,
          inter.data.origin,
        );
        // Omit SSE id so ephemeral interactions never advance Last-Event-ID.
        emitFrame("interaction_request", {
          ...inter.data,
          sessionId: rewrittenSessionId,
          ...(rewrittenOrigin !== undefined ? { origin: rewrittenOrigin } : {}),
        });
        return;
      }
      case "interaction_resolved": {
        const res = InteractionResolutionSchema.safeParse(parsedJson);
        if (!res.success) {
          return;
        }
        const rewrittenSessionId = rewriteLocalSessionId(
          endpointId,
          res.data.sessionId,
        );
        if (!rewrittenSessionId) {
          return;
        }
        emitFrame("interaction_resolved", {
          ...res.data,
          sessionId: rewrittenSessionId,
        });
        return;
      }
      case "turn_outcome": {
        const parsed = TurnOutcomeSchema.safeParse(parsedJson);
        if (parsed.success) {
          if (
            !options?.includeNotices &&
            options?.suppressedNoticeOpeners?.get(parsed.data.opener.seq) ===
              parsed.data.opener.id
          ) {
            return;
          }
          emitFrame("turn_outcome", parsed.data);
        }
        return;
      }
      case "queue_state": {
        if (options?.taskStream) {
          return;
        }
        const parsed = SessionQueueSnapshotSchema.safeParse(parsedJson);
        if (!parsed.success) {
          return;
        }
        const rewrittenSessionId = rewriteLocalSessionId(
          endpointId,
          parsed.data.sessionId,
        );
        if (!rewrittenSessionId) {
          return;
        }
        emitFrame("queue_state", {
          ...parsed.data,
          sessionId: rewrittenSessionId,
        });
        return;
      }
      case "task_state": {
        const parsed = SessionTaskSnapshotSchema.safeParse(parsedJson);
        if (!parsed.success) {
          return;
        }
        const rewritten = rewriteTaskSnapshotForFederation(
          endpointId,
          parsed.data,
        );
        if (!rewritten) {
          return;
        }
        emitFrame("task_state", rewritten);
        return;
      }
      case "replay_complete": {
        const obj = parsedJson as {
          headSeq?: unknown;
          generation?: unknown;
          outcomePages?: unknown;
        };
        const headSeq =
          typeof obj.headSeq === "number" &&
          Number.isInteger(obj.headSeq) &&
          obj.headSeq >= 0
            ? obj.headSeq
            : 0;
        emitFrame("replay_complete", {
          sessionId: federatedId,
          headSeq,
          ...(typeof obj.generation === "string" &&
          obj.generation.length > 0 &&
          obj.generation.length <= 128
            ? {
                generation: obj.generation,
                outcomePages: obj.outcomePages === true,
              }
            : {}),
        });
        return;
      }
      case "reset": {
        options?.suppressedNoticeOpeners?.clear();
        emitFrame("reset", { sessionId: federatedId });
        return;
      }
      default:
        // Allowlist strictly drops unknown events (including upstream podium_state).
        return;
    }
  }

  // ==========================================================================
  // Lazy Upstream Global SSE Multiplexer (Zero-Idle Compliant)
  // ==========================================================================

  private ensureAllUpstreamSseStarted(): void {
    if (this.stopped || this.federatedListeners.size === 0) {
      return;
    }
    for (const state of this.endpoints.values()) {
      if (state.record.enabled && !state.sseAbort && !state.reconnectTimer) {
        this.startEndpointUpstream(state);
      }
    }
  }

  private scheduleUpstreamIdleStop(): void {
    if (this.idleGraceTimer) {
      return;
    }
    const stopAll = () => {
      this.idleGraceTimer = undefined;
      if (this.federatedListeners.size > 0) {
        return;
      }
      for (const state of this.endpoints.values()) {
        this.stopEndpointUpstream(state, { keepSessionStreams: true });
      }
    };
    if (this.upstreamIdleGraceMs <= 0) {
      stopAll();
      return;
    }
    this.idleGraceTimer = setTimeout(stopAll, this.upstreamIdleGraceMs);
    this.idleGraceTimer.unref?.();
  }

  private abortEndpointSessionStreams(state: EndpointRuntimeState): void {
    for (const ctrl of Array.from(state.sessionStreamControllers)) {
      ctrl.abort();
    }
    state.sessionStreamControllers.clear();
  }

  private stopEndpointUpstream(
    state: EndpointRuntimeState,
    options?: { keepSessionStreams?: boolean },
  ): void {
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = undefined;
    }
    if (state.liveReadRecoveryTimer) {
      clearTimeout(state.liveReadRecoveryTimer);
      state.liveReadRecoveryTimer = undefined;
    }
    state.liveReadRecoveryAttempt = 0;
    if (state.sseAbort) {
      state.sseAbort.abort();
      state.sseAbort = undefined;
    }
    this.clearPeerResponderState(state);
    if (!options?.keepSessionStreams) {
      this.abortEndpointSessionStreams(state);
    }
    state.sseConnected = false;
    state.syncingSnapshot = false;
    state.syncBuffer = [];
    state.syncBufferBytes = 0;
    state.syncDeletedIds.clear();
    state.lastWakeAttemptAt = undefined;
  }

  private restartUpstreamSse(state: EndpointRuntimeState): void {
    this.stopEndpointUpstream(state);
    state.reconnectAttempt = 0;
    state.verifiedNodeId = undefined;
    state.verifiedBaseUrl = undefined;
    if (
      state.record.enabled &&
      this.federatedListeners.size > 0 &&
      !this.stopped
    ) {
      this.startEndpointUpstream(state);
    }
  }

  private startEndpointUpstream(
    state: EndpointRuntimeState,
    automaticRetry = false,
  ): void {
    if (
      this.stopped ||
      !state.record.enabled ||
      this.federatedListeners.size === 0
    ) {
      return;
    }
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = undefined;
    }
    if (state.liveReadRecoveryTimer) {
      clearTimeout(state.liveReadRecoveryTimer);
      state.liveReadRecoveryTimer = undefined;
    }
    state.liveReadRecoveryAttempt = 0;
    if (state.sseAbort) {
      state.sseAbort.abort();
    }
    this.clearPeerResponderState(state);

    const gen = state.generation;
    const ctrl = new AbortController();
    state.sseAbort = ctrl;
    state.sseConnected = false;
    state.syncingSnapshot = false;
    state.syncBuffer = [];
    state.syncBufferBytes = 0;
    if (!automaticRetry) {
      state.syncDeletedIds.clear();
    }

    // A retry timer firing does not mean that the peer has recovered.
    if (!automaticRetry && state.status !== "connected") {
      this.setEndpointStatus(state, "connecting");
    }

    void this.runEndpointUpstreamLoop(state, gen, ctrl);
  }

  private async runEndpointUpstreamLoop(
    state: EndpointRuntimeState,
    gen: number,
    ctrl: AbortController,
  ): Promise<void> {
    const isStale = () =>
      this.stopped ||
      ctrl.signal.aborted ||
      state.generation !== gen ||
      !state.record.enabled ||
      this.endpoints.get(state.record.id) !== state;

    let normalized: NormalizedEndpointUrl;
    let apiKey: string | undefined;
    let ticket: TunnelTicket | undefined;
    let verifiedFeatures: string[] | undefined;
    try {
      const verified = await this.ensureVerifiedPeer(state, {
        forceReverify: true,
        signal: ctrl.signal,
      });
      if (isStale()) {
        return;
      }
      normalized = verified.normalized;
      apiKey = verified.apiKey;
      ticket = verified.ticket;
      verifiedFeatures = verified.features;
    } catch (err) {
      if (isStale()) {
        return;
      }
      if (state.sseAbort === ctrl) {
        state.sseAbort = undefined;
      }
      const code =
        err instanceof EndpointOperationError
          ? err.code
          : "endpoint_unreachable";
      // Do not tight-loop on permanent config/identity/secret/protocol failures.
      if (this.isNonRetryableErrorCode(code)) {
        state.syncDeletedIds.clear();
        return;
      }
      this.scheduleReconnect(state, gen);
      return;
    }

    let snapshotPromise: Promise<void> | undefined;
    let snapshotAbort: AbortController | undefined;
    let retryRequested = false;
    const requestRetry = () => {
      retryRequested = true;
      snapshotAbort?.abort();
      ctrl.abort();
    };

    const connectionId = randomUUID();
    if (!this.desiredPeerResponder && this.getDirectResponderActive()) {
      this.desiredPeerResponder = true;
    }
    const initialResponder = this.desiredPeerResponder;
    const sseHeaders: Record<string, string> = {
      ...this.buildPeerHeaders(apiKey, ticket),
      [PEER_CONNECTION_ID_HEADER]: connectionId,
      [PEER_RESPONDER_HEADER]: initialResponder ? "1" : "0",
    };

    const globalEventsPath = verifiedFeatures?.includes(
      BACKGROUND_TASKS_V1_FEATURE,
    )
      ? "/api/v1/events?scope=local&includeSubagentInteractions=1"
      : "/api/v1/events?scope=local";

    try {
      await this.openPeerStream(state, ticket, {
        baseUrl: normalized.baseUrl,
        path: globalEventsPath,
        headers: sseHeaders,
        connectTimeoutMs: this.sseConnectTimeoutMs,
        idleTimeoutMs: this.sseIdleTimeoutMs,
        maxFrameBytes: MAX_SSE_FRAME_BYTES,
        signal: ctrl.signal,
        onOpen: () => {
          if (isStale()) {
            ctrl.abort();
            return;
          }
          state.sseConnected = true;
          state.sseOpenEpoch++;
          state.sseConnectionId = connectionId;
          state.sentResponder = initialResponder;
          state.responderPutUnsupported = false;
          state.responderRetryAttempt = 0;
          state.syncingSnapshot = true;
          state.syncVersion++;
          state.syncBuffer = [];
          state.syncBufferBytes = 0;
          this.setEndpointStatus(state, "connected");

          // Reconcile if desired responder flipped while the handshake / SSE
          // opening was in flight.
          if (this.desiredPeerResponder !== initialResponder) {
            this.schedulePeerResponderSync(state);
          }

          // Buffer incoming deltas while taking the fresh unfiltered snapshot,
          // then atomically swap cache + apply buffered deltas in order.
          snapshotAbort = new AbortController();
          ctrl.signal.addEventListener("abort", () => snapshotAbort?.abort(), {
            once: true,
          });
          snapshotPromise = this.syncSnapshotAfterOpen(
            state,
            gen,
            snapshotAbort,
            requestRetry,
          );
        },
        onFrame: (frame) => {
          if (isStale()) {
            return;
          }
          this.handleUpstreamGlobalFrame(state, gen, frame, requestRetry);
        },
      });
    } catch (err) {
      // Abort any still-running snapshot GET immediately on stream failure so
      // it cannot commit without the discarded syncBuffer or clear syncDeletedIds.
      snapshotAbort?.abort();
      if (isStale()) {
        if (!retryRequested) {
          return;
        }
      } else {
        const wasLive = state.sseConnected && !state.syncingSnapshot;
        state.sseConnected = false;
        state.syncingSnapshot = false;
        state.syncBuffer = [];
        state.syncBufferBytes = 0;

        if (err instanceof EndpointOperationError) {
          this.setEndpointStatus(state, this.errorCodeToStatus(err.code), {
            lastError: err.message,
            lastErrorCode: err.code,
          });
        } else if (err instanceof PeerSseStatusError) {
          const mapped = this.mapUpstreamHttpError(
            {
              status: err.status,
              headers: err.headers,
              bodyText: err.bodyText,
              target: normalized,
            },
            state.record.id,
          );
          if (mapped.code === "endpoint_feature_unsupported") {
            // Live SSE route is missing on an older peer, but HTTP remains
            // usable — keep the endpoint connected and stop retrying SSE.
            this.setEndpointStatus(state, "connected", {
              lastError: mapped.message,
              lastErrorCode: mapped.code,
            });
          } else {
            this.setEndpointStatus(state, this.errorCodeToStatus(mapped.code), {
              lastError: mapped.message,
              lastErrorCode: mapped.code,
            });
          }
        } else {
          const mapped = this.mapTransportError(err, false, normalized);
          const interrupted =
            err instanceof PeerTransportError &&
            (err.code === "timeout" || err.code === "network_error") &&
            mapped.code === "endpoint_unreachable";
          if (interrupted) {
            logger.debug(
              `Peer ${state.record.id} global SSE ${wasLive ? "interrupted" : "failed to start"} (attempt ${state.reconnectAttempt + 1}): ${mapped.message}`,
            );
            // Losing a live stream is distinct from failing to open its replacement.
            // Allow one missed opening after a successful HTTP handshake. Keep a
            // confirmed outage visible until real headers arrive.
            if (wasLive && state.status === "connected") {
              this.setEndpointStatus(state, "connecting");
            } else if (
              state.status === "connected" ||
              state.status === "connecting" ||
              state.status === "unreachable"
            ) {
              this.setEndpointStatus(
                state,
                state.status === "unreachable" ||
                  state.lastErrorCode === "stream_dropped"
                  ? "unreachable"
                  : "connecting",
                {
                  lastError: mapped.message,
                  lastErrorCode: "stream_dropped",
                },
              );
            }
          } else {
            this.setEndpointStatus(state, this.errorCodeToStatus(mapped.code), {
              lastError: mapped.message,
              lastErrorCode: mapped.code,
            });
          }
        }
      }
    } finally {
      snapshotAbort?.abort();
      if (snapshotPromise) {
        await snapshotPromise.catch(() => undefined);
      }
      if (state.sseAbort === ctrl) {
        state.sseAbort = undefined;
        state.sseConnected = false;
        this.clearPeerResponderState(state);
        state.syncingSnapshot = false;
        state.syncBuffer = [];
        state.syncBufferBytes = 0;
      }
    }

    const canReconnect =
      !state.sseAbort &&
      !this.isNonRetryableErrorCode(state.lastErrorCode) &&
      !this.stopped &&
      state.generation === gen &&
      state.record.enabled &&
      this.endpoints.get(state.record.id) === state &&
      this.federatedListeners.size > 0 &&
      (!ctrl.signal.aborted || retryRequested);
    if (canReconnect) {
      this.scheduleReconnect(state, gen);
    } else if (state.generation !== gen || !state.sseAbort) {
      // Preserve confirmed syncDeletedIds across all same-generation reconnect
      // retries (snapshot GET failure, buffer overflow, or mid-sync SSE drop)
      // until reconciliation succeeds or the upstream is explicitly retired.
      state.syncDeletedIds.clear();
    }
  }

  private async syncSnapshotAfterOpen(
    state: EndpointRuntimeState,
    gen: number,
    ctrl: AbortController,
    requestRetry: () => void,
  ): Promise<void> {
    try {
      const snapshot = await this.fetchUnfilteredPeerSessions(state, {
        signal: ctrl.signal,
      });
      if (
        this.stopped ||
        ctrl.signal.aborted ||
        state.generation !== gen ||
        this.endpoints.get(state.record.id) !== state
      ) {
        return;
      }

      const merged = new Map<string, UnifiedSession>();
      for (const session of snapshot) {
        merged.set(session.id, session);
      }
      // Apply buffered deltas in order so concurrent deletes/updates during the
      // snapshot GET are never resurrected or lost, and record any live pending
      // interaction keys and terminal failure removals for NotificationManager.
      const liveRequestKeySet = new Set<string>();
      const bufferedDeletedIdSet = new Set<string>();
      const bufferedRemovedErrors: Array<{
        sessionId: string;
        reason: string;
      }> = [];
      for (const deletedId of state.syncDeletedIds) {
        merged.delete(deletedId);
        bufferedDeletedIdSet.add(deletedId);
      }
      for (const item of state.syncBuffer) {
        if (item.delta.type === "session_removed") {
          merged.delete(item.delta.sessionId);
          if (item.delta.deleted === true) {
            bufferedDeletedIdSet.add(item.delta.sessionId);
          }
          if (item.delta.reason && item.delta.reason.trim().length > 0) {
            bufferedRemovedErrors.push({
              sessionId: item.delta.sessionId,
              reason: item.delta.reason,
            });
          }
        } else if (item.delta.session) {
          merged.set(item.delta.session.id, item.delta.session);
          bufferedDeletedIdSet.delete(item.delta.session.id);
          for (const interaction of notificationRequests(item.delta.session)) {
            liveRequestKeySet.add(
              `${item.delta.session.id}:${interaction.requestId}`,
            );
          }
        }
      }
      const liveRequestKeys =
        liveRequestKeySet.size > 0 ? Array.from(liveRequestKeySet) : undefined;
      const bufferedDeletedIds =
        bufferedDeletedIdSet.size > 0
          ? Array.from(bufferedDeletedIdSet)
          : undefined;

      const sorted = Array.from(merged.values()).sort((a, b) =>
        b.updatedAt.localeCompare(a.updatedAt),
      );
      state.sessionsCache = sorted;
      state.syncedAt = this.now();
      state.syncVersion++;
      state.reconnectAttempt = 0;
      state.lastWakeAttemptAt = undefined;
      state.syncBuffer = [];
      state.syncBufferBytes = 0;
      state.syncDeletedIds.clear();
      state.syncingSnapshot = false;

      this.broadcast({
        event: "endpoint_sessions_sync",
        data: {
          endpointId: state.record.id,
          generation: gen,
          sessions: sorted,
          ...(liveRequestKeys ? { liveRequestKeys } : {}),
          ...(bufferedDeletedIds ? { bufferedDeletedIds } : {}),
          ...(bufferedRemovedErrors.length > 0
            ? { bufferedRemovedErrors }
            : {}),
        },
      });
    } catch (err) {
      if (!ctrl.signal.aborted) {
        logger.debug(
          `Snapshot sync failed for endpoint "${state.record.id}"; reconnecting:`,
          err,
        );
        requestRetry();
      }
    }
  }

  private handleUpstreamGlobalFrame(
    state: EndpointRuntimeState,
    gen: number,
    frame: ParsedSseFrame,
    requestRetry: () => void,
  ): void {
    // Strictly allowlist session_upsert and session_removed (never podium_state).
    if (frame.event !== "session_upsert" && frame.event !== "session_removed") {
      return;
    }
    const parsed = SessionDeltaSchema.safeParse(parseJsonSafe(frame.data));
    if (!parsed.success || parsed.data.type !== frame.event) {
      return;
    }

    const endpointId = state.record.id;
    const rewrittenId = rewriteLocalSessionId(
      endpointId,
      parsed.data.sessionId,
    );
    if (!rewrittenId) {
      return;
    }

    let federatedSession: UnifiedSession | undefined;
    if (frame.event === "session_upsert") {
      if (!parsed.data.session) {
        return;
      }
      federatedSession = federateSession(state.record, parsed.data.session);
      if (!federatedSession || federatedSession.id !== rewrittenId) {
        return;
      }
    }

    const delta: SessionDelta = {
      type: frame.event,
      sessionId: rewrittenId,
      ...(federatedSession ? { session: federatedSession } : {}),
      ...(parsed.data.reason ? { reason: parsed.data.reason } : {}),
      ...(parsed.data.deleted ? { deleted: true } : {}),
    };

    if (state.generation !== gen) {
      return;
    }

    if (state.syncingSnapshot) {
      if (delta.type === "session_removed" && delta.deleted === true) {
        const alreadyRecorded = state.syncDeletedIds.has(delta.sessionId);
        state.syncDeletedIds.add(delta.sessionId);
        state.sessionsCache = state.sessionsCache.filter(
          (s) => s.id !== delta.sessionId,
        );
        state.syncVersion++;
        if (!alreadyRecorded) {
          this.broadcast({
            event: "session_removed",
            data: delta,
          });
        }
      }
      const approxBytes = Buffer.byteLength(frame.data, "utf8");
      if (
        state.syncBuffer.length >= MAX_SYNC_BUFFER_FRAMES ||
        state.syncBufferBytes + approxBytes > MAX_SYNC_BUFFER_BYTES
      ) {
        logger.warn(
          `Reconnect sync buffer overflow for endpoint "${endpointId}"; aborting sync and reconnecting`,
        );
        state.syncBuffer = [];
        state.syncBufferBytes = 0;
        requestRetry();
        return;
      }
      state.syncBuffer.push({ delta, bytes: approxBytes });
      state.syncBufferBytes += approxBytes;
      return;
    }

    // Update live cache and forward delta.
    if (delta.type === "session_removed") {
      state.sessionsCache = state.sessionsCache.filter(
        (s) => s.id !== delta.sessionId,
      );
      if (state.subagentSessionsCache) {
        state.subagentSessionsCache = {
          ...state.subagentSessionsCache,
          sessions: state.subagentSessionsCache.sessions.filter(
            (s) =>
              s.id !== delta.sessionId &&
              s.lineage?.parentSessionId !== delta.sessionId,
          ),
        };
      }
    } else if (delta.session) {
      const next = state.sessionsCache.filter(
        (s) => s.id !== delta.session!.id,
      );
      next.push(delta.session);
      next.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      state.sessionsCache = next;
    }
    state.syncVersion++;
    state.syncedAt = this.now();

    this.broadcast({
      event: delta.type,
      data: delta,
    });
  }

  private scheduleLiveReadRecovery(
    state: EndpointRuntimeState,
    gen: number,
  ): void {
    if (
      this.stopped ||
      state.generation !== gen ||
      !state.record.enabled ||
      !state.sseConnected ||
      state.syncingSnapshot ||
      this.federatedListeners.size === 0 ||
      state.liveReadRecoveryTimer
    ) {
      return;
    }
    const attempt = state.liveReadRecoveryAttempt++;
    const delay = Math.min(
      RECONNECT_BACKOFF_MAX_MS,
      this.reconnectBackoffBaseMs * Math.pow(2, Math.min(attempt, 5)),
    );
    state.liveReadRecoveryTimer = setTimeout(() => {
      state.liveReadRecoveryTimer = undefined;
      if (
        this.stopped ||
        state.generation !== gen ||
        !state.record.enabled ||
        state.status !== "unreachable" ||
        !state.sseConnected ||
        state.syncingSnapshot ||
        this.federatedListeners.size === 0 ||
        this.isNonRetryableErrorCode(state.lastErrorCode)
      ) {
        return;
      }
      void this.fetchUnfilteredPeerSessions(state, {
        forceVerify: true,
      }).catch(() => undefined);
    }, delay);
    state.liveReadRecoveryTimer.unref?.();
  }

  private scheduleReconnect(state: EndpointRuntimeState, gen: number): void {
    if (
      this.stopped ||
      state.generation !== gen ||
      !state.record.enabled ||
      this.federatedListeners.size === 0
    ) {
      return;
    }
    if (state.reconnectTimer) {
      return;
    }
    const attempt = state.reconnectAttempt++;
    const delay = Math.min(
      RECONNECT_BACKOFF_MAX_MS,
      this.reconnectBackoffBaseMs * Math.pow(2, Math.min(attempt, 5)),
    );
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = undefined;
      if (
        !this.stopped &&
        state.generation === gen &&
        state.record.enabled &&
        this.federatedListeners.size > 0
      ) {
        this.startEndpointUpstream(state, true);
      }
    }, delay);
    state.reconnectTimer.unref?.();
  }
}
