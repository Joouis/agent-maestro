import type { ReplyStatus } from "../../src/agents/types";
import type {
  SessionPreview,
  SessionPreviewRequest,
} from "../../src/server/schemas/podium";
import type {
  AgentId,
  AgentInfo,
  AuthStatus,
  CreateEndpointInput,
  CreateSessionInput,
  CreateSessionResult,
  DiscoverDevTunnelsResponse,
  EndpointPublicView,
  EndpointTestResult,
  EndpointsListResponse,
  EnqueueSessionMessageInput,
  EnqueueSessionMessageResult,
  FleetAwayHookTarget,
  FleetAwayModeResponse,
  FleetManifest,
  ForkSessionInput,
  ForkSessionResult,
  ImportFleetResult,
  InteractionReply,
  ModelChoice,
  ModelPreferences,
  NotificationPreferences,
  NotificationsConfigResponse,
  PodiumDirectoriesResponse,
  PodiumSettings,
  PodiumWorkspacesResponse,
  PushSubscriptionPublicView,
  PushTestResult,
  ResumeSessionQueueInput,
  SendMessageMode,
  SendMessageResult,
  SessionConfigOptions,
  SessionQueueSnapshot,
  StopTaskInput,
  StopTaskResult,
  TaskOutputResult,
  TestSavedEndpointInput,
  TurnOutcome,
  UnifiedEvent,
  UnifiedSession,
  UpdateEndpointInput,
  UpdateSessionConfigInput,
  UpdateSessionQueueItemResult,
  UpsertPushSubscriptionInput,
} from "./types";

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly sessionId?: string;

  constructor(
    status: number,
    message: string,
    code?: string,
    sessionId?: string,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.sessionId = sessionId;
  }
}

export function isDeliveryUncertain(error: unknown): boolean {
  if (
    error instanceof ApiError &&
    (error.status === 501 || error.code === "endpoint_feature_unsupported")
  ) {
    return false;
  }
  return (
    !(error instanceof ApiError) ||
    error.code === "delivery_unconfirmed" ||
    error.status === 408 ||
    error.status >= 500
  );
}

/**
 * Only authentication or Origin rejections warrant a login check. Workspace
 * and feature restrictions stay in the view that requested the operation.
 */
export function isAuthOrOriginError(err: unknown): boolean {
  if (!(err instanceof ApiError)) {
    return false;
  }
  if (err.status === 401) {
    return true;
  }
  return (
    err.status === 403 &&
    err.code !== "workspace_forbidden" &&
    err.code !== "preview_outside_workspace" &&
    err.code !== "federation_admin_key_required" &&
    err.code !== "notifications_admin_key_required" &&
    err.code !== "admin_key_required"
  );
}

/**
 * Generates a client request token safe on plain-HTTP LAN origins where
 * `crypto.randomUUID()` is unavailable.
 */
export function generateClientRequestId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.getRandomValues === "function"
  ) {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

async function requestJson<T>(input: string, init?: RequestInit): Promise<T> {
  const res = await fetch(input, {
    credentials: "same-origin",
    ...init,
    headers: {
      Accept: "application/json",
      ...init?.headers,
    },
  });

  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    let code: string | undefined;
    let sessionId: string | undefined;
    try {
      const data = (await res.json()) as {
        message?: string;
        code?: string;
        sessionId?: string;
      };
      if (data.message) {
        message = data.message;
      }
      if (typeof data.code === "string" && data.code.length > 0) {
        code = data.code;
      }
      if (typeof data.sessionId === "string" && data.sessionId.length > 0) {
        sessionId = data.sessionId;
      }
    } catch {
      // Fall back to status message.
    }
    throw new ApiError(res.status, message, code, sessionId);
  }

  return (await res.json()) as T;
}

export function fetchAuthStatus(): Promise<AuthStatus> {
  return requestJson<AuthStatus>("/api/v1/auth/status", { cache: "no-store" });
}

export function loginWithAdminKey(
  apiKey: string,
): Promise<{ authenticated: boolean }> {
  return requestJson<{ authenticated: boolean }>("/api/v1/auth/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ apiKey }),
  });
}

export function logoutSession(): Promise<{ authenticated: boolean }> {
  return requestJson<{ authenticated: boolean }>("/api/v1/auth/session", {
    method: "DELETE",
  });
}

export function fetchAgents(options?: {
  refresh?: boolean;
  endpointId?: string;
}): Promise<AgentInfo[]> {
  const params = new URLSearchParams();
  if (options?.refresh) {
    params.set("refresh", "1");
  }
  if (options?.endpointId && options.endpointId !== "local") {
    params.set("endpointId", options.endpointId);
  }
  const qs = params.toString();
  return requestJson<AgentInfo[]>(`/api/v1/agents${qs ? `?${qs}` : ""}`);
}

export function fetchSessions(
  limit = 50,
  options?: { endpointId?: string; includeSubagents?: boolean },
): Promise<UnifiedSession[]> {
  const params = new URLSearchParams({
    limit: String(limit),
    includeSubagentInteractions: "1",
  });
  if (options?.endpointId && options.endpointId !== "local") {
    params.set("endpointId", options.endpointId);
  }
  if (options?.includeSubagents) {
    params.set("includeSubagents", "1");
  }
  return requestJson<UnifiedSession[]>(`/api/v1/sessions?${params.toString()}`);
}

export interface SessionPin {
  sessionId: string;
  nodeId?: string;
}
// A stalled preference request must not hold up the next draft indefinitely.
const PREFERENCE_TIMEOUT_MS = 5000;

export function fetchModelPreferences() {
  return requestJson<ModelPreferences>("/api/v1/podium/model-preferences", {
    signal: AbortSignal.timeout(PREFERENCE_TIMEOUT_MS),
    cache: "no-store",
  });
}

export function saveModelPreference(
  agentId: AgentId,
  { model, effort }: ModelChoice,
) {
  return requestJson<ModelChoice>(
    `/api/v1/podium/model-preferences/${agentId}`,
    {
      method: "PATCH",
      signal: AbortSignal.timeout(PREFERENCE_TIMEOUT_MS),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, effort }),
    },
  );
}

export function fetchPins(signal: AbortSignal) {
  return requestJson<SessionPin[]>("/api/v1/podium/pins", {
    signal,
    cache: "no-store",
  });
}
export function setPin(pin: SessionPin, pinned: boolean, endpointId?: string) {
  return requestJson<SessionPin[]>("/api/v1/podium/pins", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pin, pinned, endpointId }),
  });
}

export function fetchSessionProjects(
  endpointId: string,
  ids: string[],
  signal: AbortSignal,
) {
  return requestJson<{ id: string; cwd: string; root: string }[]>(
    "/api/v1/podium/projects",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids, endpointId }),
      signal,
    },
  );
}

export function fetchEndpoints(
  signal?: AbortSignal,
): Promise<EndpointsListResponse> {
  return requestJson<EndpointsListResponse>("/api/v1/endpoints", {
    cache: "no-store",
    signal,
  });
}

export function testCandidateEndpoint(input: {
  baseUrl: string;
  apiKey?: string;
}): Promise<EndpointTestResult> {
  return requestJson<EndpointTestResult>("/api/v1/endpoints/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function discoverDevTunnels(
  signal?: AbortSignal,
): Promise<DiscoverDevTunnelsResponse> {
  return requestJson<DiscoverDevTunnelsResponse>(
    "/api/v1/endpoints/discover-tunnels",
    {
      method: "POST",
      cache: "no-store",
      signal,
    },
  );
}

export function wakeOfflineEndpoints(): Promise<{ wokenIds: string[] }> {
  return requestJson<{ wokenIds: string[] }>("/api/v1/endpoints/wake", {
    method: "POST",
    cache: "no-store",
  });
}

export function testSavedEndpoint(
  endpointId: string,
  options?: TestSavedEndpointInput,
): Promise<EndpointTestResult> {
  const payload: TestSavedEndpointInput = {};
  if (options?.baseUrl !== undefined) {
    payload.baseUrl = options.baseUrl;
  }
  if (options?.apiKey !== undefined) {
    payload.apiKey = options.apiKey;
  }
  if (options?.clearApiKey !== undefined) {
    payload.clearApiKey = options.clearApiKey;
  }
  if (options?.reconnectPrivateTunnel !== undefined) {
    payload.reconnectPrivateTunnel = options.reconnectPrivateTunnel;
  }
  if (options?.dryRun !== undefined) {
    payload.dryRun = options.dryRun;
  }
  const hasBody = Object.keys(payload).length > 0;
  return requestJson<EndpointTestResult>(
    `/api/v1/endpoints/${encodeURIComponent(endpointId)}/test`,
    hasBody
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }
      : { method: "POST" },
  );
}

export function createEndpoint(
  input: CreateEndpointInput,
): Promise<EndpointPublicView> {
  return requestJson<EndpointPublicView>("/api/v1/endpoints", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function updateEndpoint(
  endpointId: string,
  patch: UpdateEndpointInput,
): Promise<EndpointPublicView> {
  return requestJson<EndpointPublicView>(
    `/api/v1/endpoints/${encodeURIComponent(endpointId)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    },
  );
}

export function deleteEndpoint(
  endpointId: string,
): Promise<{ deleted: true; warning?: string }> {
  return requestJson<{ deleted: true; warning?: string }>(
    `/api/v1/endpoints/${encodeURIComponent(endpointId)}`,
    { method: "DELETE" },
  );
}

export function fetchSession(
  sessionId: string,
  external = false,
  signal?: AbortSignal,
): Promise<UnifiedSession> {
  const encodedId = encodeURIComponent(sessionId);
  const params = new URLSearchParams({ includeSubagentInteractions: "1" });
  if (external) {
    params.set("externalReply", "1");
  }
  return requestJson<UnifiedSession>(
    `/api/v1/sessions/${encodedId}?${params.toString()}`,
    { signal },
  );
}

export function renameSession(
  sessionId: string,
  title: string,
): Promise<UnifiedSession> {
  const encodedId = encodeURIComponent(sessionId);
  return requestJson<UnifiedSession>(`/api/v1/sessions/${encodedId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title }),
  });
}

const INITIAL_TURNS = 5;
const EARLIER_TURNS = 10;

export function fetchEarlierTurns(
  sessionId: string,
  beforeSeq: number,
  signal: AbortSignal,
  generation?: string,
) {
  const encodedId = encodeURIComponent(sessionId);
  const extra = generation
    ? "&includeOutcomes=1&generation=" + encodeURIComponent(generation)
    : "";
  return requestJson<
    | UnifiedEvent[]
    | { generation: string; events: UnifiedEvent[]; outcomes: TurnOutcome[] }
  >(
    `/api/v1/sessions/${encodedId}/events?turnLimit=${EARLIER_TURNS}&beforeSeq=${beforeSeq}&includeNotices=1` +
      extra,
    { signal },
  );
}

export function fetchEarlierTaskTurns(
  ownerSessionId: string,
  taskId: string,
  beforeSeq: number,
  signal: AbortSignal,
  generation?: string,
) {
  const encodedId = encodeURIComponent(ownerSessionId);
  const encodedTaskId = encodeURIComponent(taskId);
  const extra = generation
    ? "&includeOutcomes=1&generation=" + encodeURIComponent(generation)
    : "";
  return requestJson<
    | UnifiedEvent[]
    | { generation: string; events: UnifiedEvent[]; outcomes: TurnOutcome[] }
  >(
    `/api/v1/sessions/${encodedId}/tasks/${encodedTaskId}/events?turnLimit=${EARLIER_TURNS}&beforeSeq=${beforeSeq}&includeNotices=1` +
      extra,
    { signal },
  );
}

export function probeTaskTranscript(
  ownerSessionId: string,
  taskId: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const encodedId = encodeURIComponent(ownerSessionId);
  const encodedTaskId = encodeURIComponent(taskId);
  return requestJson<unknown>(
    `/api/v1/sessions/${encodedId}/tasks/${encodedTaskId}/events?turnLimit=1&includeNotices=1`,
    { cache: "no-store", signal },
  );
}

export function getGlobalEventsUrl(): string {
  return "/api/v1/events?includeSubagentInteractions=1";
}

export function getSessionEventsStreamUrl(
  sessionId: string,
  afterSeq: number,
  includeSeq?: number,
  anchorKey?: string,
  outcomeFrom?: number,
): string {
  const encodedId = encodeURIComponent(sessionId);
  const params = new URLSearchParams({
    stream: "1",
    afterSeq: String(afterSeq),
    includeNotices: "1",
    includeSubagentInteractions: "1",
  });
  if (afterSeq && outcomeFrom) params.set("outcomeFrom", String(outcomeFrom));
  if (!afterSeq) {
    params.set("turnLimit", String(INITIAL_TURNS));
    if (includeSeq) {
      params.set("includeSeq", String(includeSeq));
      // A group header is local to the UI. Replay from its first tool call.
      const key = anchorKey?.replace(/^tools:/, "tool:");
      if (key && key.length <= 512) params.set("anchorKey", key);
    }
  }
  return `/api/v1/sessions/${encodedId}/events?${params}`;
}

export function getTaskEventsStreamUrl(
  ownerSessionId: string,
  taskId: string,
  afterSeq: number,
  includeSeq?: number,
  anchorKey?: string,
  outcomeFrom?: number,
): string {
  const encodedId = encodeURIComponent(ownerSessionId);
  const encodedTaskId = encodeURIComponent(taskId);
  const params = new URLSearchParams({
    stream: "1",
    afterSeq: String(afterSeq),
    includeNotices: "1",
  });
  if (afterSeq && outcomeFrom) params.set("outcomeFrom", String(outcomeFrom));
  if (!afterSeq) {
    params.set("turnLimit", String(INITIAL_TURNS));
    if (includeSeq) {
      params.set("includeSeq", String(includeSeq));
      const key = anchorKey?.replace(/^tools:/, "tool:");
      if (key && key.length <= 512) params.set("anchorKey", key);
    }
  }
  return `/api/v1/sessions/${encodedId}/tasks/${encodedTaskId}/events?${params}`;
}

// Leave time for a peer's 75s mutation deadline. Aborting the wait cannot
// establish whether the host already acted, so never replay the request.
async function requestTurnAction<T>(
  path: string,
  body?: object,
  options?: {
    method?: "POST" | "PATCH" | "DELETE";
    timeoutTarget?: "conversation" | "session list";
  },
): Promise<T> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 90_000);
  try {
    return await requestJson<T>(path, {
      method: options?.method ?? "POST",
      signal: controller.signal,
      ...(body
        ? {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }
        : {}),
    });
  } catch (error) {
    if (controller.signal.aborted) {
      const where =
        options?.timeoutTarget ??
        (path === "/api/v1/sessions" ? "session list" : "conversation");
      throw new Error(`Request timed out. Check the ${where} before retrying.`);
    }
    throw error;
  } finally {
    window.clearTimeout(timer);
  }
}

export function sendSessionMessage(
  sessionId: string,
  text: string,
  mode: SendMessageMode = "auto",
  externalReplyToken?: string,
  expectedTurnId?: string,
  clientRequestId?: string,
): Promise<SendMessageResult> {
  const encodedId = encodeURIComponent(sessionId);
  return requestTurnAction<SendMessageResult>(
    `/api/v1/sessions/${encodedId}/messages`,
    {
      text,
      mode,
      ...(mode === "steer" ? { expectedTurnId } : {}),
      ...(mode === "externalReply"
        ? {
            externalReplyToken,
            clientRequestId: clientRequestId ?? generateClientRequestId(),
          }
        : {}),
    },
  );
}

export async function checkReplyStatus(
  sessionId: string,
  clientRequestId: string,
  text: string,
  signal: AbortSignal,
): Promise<ReplyStatus> {
  const result = await requestJson<{ status: ReplyStatus }>(
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/reply-status`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientRequestId, text }),
      signal,
    },
  );
  return result.status;
}

export function interruptSessionTurn(
  sessionId: string,
): Promise<{ interrupted: boolean }> {
  const encodedId = encodeURIComponent(sessionId);
  return requestTurnAction<{ interrupted: boolean }>(
    `/api/v1/sessions/${encodedId}/interrupt`,
  );
}

export function respondToInteraction(
  sessionId: string,
  requestId: string,
  reply: InteractionReply,
): Promise<{ resolved: boolean }> {
  const encodedId = encodeURIComponent(sessionId);
  const encodedRequestId = encodeURIComponent(requestId);
  return requestTurnAction<{ resolved: boolean }>(
    `/api/v1/sessions/${encodedId}/interactions/${encodedRequestId}`,
    reply,
  );
}

export function fetchSessionQueue(
  sessionId: string,
  signal?: AbortSignal,
): Promise<SessionQueueSnapshot> {
  const encodedId = encodeURIComponent(sessionId);
  return requestJson<SessionQueueSnapshot>(
    `/api/v1/sessions/${encodedId}/queue`,
    { cache: "no-store", signal },
  );
}

export function enqueueSessionMessage(
  sessionId: string,
  input: EnqueueSessionMessageInput,
): Promise<EnqueueSessionMessageResult> {
  const encodedId = encodeURIComponent(sessionId);
  return requestTurnAction<EnqueueSessionMessageResult>(
    `/api/v1/sessions/${encodedId}/queue`,
    {
      text: input.text,
      clientRequestId: input.clientRequestId ?? generateClientRequestId(),
    },
  );
}

export function updateSessionQueueItem(
  sessionId: string,
  itemId: string,
  text: string,
): Promise<UpdateSessionQueueItemResult> {
  const encodedId = encodeURIComponent(sessionId);
  const encodedItemId = encodeURIComponent(itemId);
  return requestTurnAction<UpdateSessionQueueItemResult>(
    `/api/v1/sessions/${encodedId}/queue/${encodedItemId}`,
    { text },
    { method: "PATCH" },
  );
}

export async function deleteSessionQueueItem(
  sessionId: string,
  itemId: string,
): Promise<SessionQueueSnapshot> {
  const encodedId = encodeURIComponent(sessionId);
  const encodedItemId = encodeURIComponent(itemId);
  const result = await requestTurnAction<{ queue: SessionQueueSnapshot }>(
    `/api/v1/sessions/${encodedId}/queue/${encodedItemId}`,
    undefined,
    { method: "DELETE" },
  );
  return result.queue;
}

export async function reorderSessionQueue(
  sessionId: string,
  itemIds: string[],
): Promise<SessionQueueSnapshot> {
  const encodedId = encodeURIComponent(sessionId);
  const result = await requestTurnAction<{ queue: SessionQueueSnapshot }>(
    `/api/v1/sessions/${encodedId}/queue/reorder`,
    { itemIds },
  );
  return result.queue;
}

export async function resumeSessionQueue(
  sessionId: string,
  input?: ResumeSessionQueueInput,
): Promise<SessionQueueSnapshot> {
  const encodedId = encodeURIComponent(sessionId);
  const result = await requestTurnAction<{ queue: SessionQueueSnapshot }>(
    `/api/v1/sessions/${encodedId}/queue/resume`,
    input ?? {},
  );
  return result.queue;
}

export async function clearSessionQueue(
  sessionId: string,
): Promise<SessionQueueSnapshot> {
  const encodedId = encodeURIComponent(sessionId);
  const result = await requestTurnAction<{ queue: SessionQueueSnapshot }>(
    `/api/v1/sessions/${encodedId}/queue`,
    undefined,
    { method: "DELETE" },
  );
  return result.queue;
}

export function configureCopilot(
  action: "install" | "repair" | "uninstall",
  options?: { endpointId?: string; ownerNodeId?: string },
) {
  const hasRemoteTarget =
    options?.endpointId !== undefined && options.endpointId !== "local";
  return requestJson<AgentInfo["connector"]>(
    "/api/v1/podium/copilot-extension/" + action,
    hasRemoteTarget || options?.ownerNodeId
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...(hasRemoteTarget ? { endpointId: options?.endpointId } : {}),
            ...(options?.ownerNodeId
              ? { ownerNodeId: options.ownerNodeId }
              : {}),
          }),
        }
      : { method: "POST" },
  );
}

export function fetchPodiumSettings(options?: {
  endpointId?: string;
}): Promise<PodiumSettings> {
  const params = new URLSearchParams();
  if (options?.endpointId && options.endpointId !== "local") {
    params.set("endpointId", options.endpointId);
  }
  const qs = params.toString();
  return requestJson<PodiumSettings>(
    `/api/v1/podium/settings${qs ? `?${qs}` : ""}`,
  );
}

export async function updateWorkspaceAccess(
  ownerNodeId: string,
  allowOutsideWorkspaceAccess: boolean,
  endpointId?: string,
): Promise<void> {
  const result = await requestJson<{
    ownerNodeId: string;
    allowOutsideWorkspaceAccess: boolean;
  }>("/api/v1/podium/settings/workspace-access", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    redirect: "error",
    body: JSON.stringify({
      ownerNodeId,
      allowOutsideWorkspaceAccess,
      endpointId: endpointId === "local" ? undefined : endpointId,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (
    result.ownerNodeId !== ownerNodeId ||
    result.allowOutsideWorkspaceAccess !== allowOutsideWorkspaceAccess
  ) {
    throw new Error("Could not confirm the workspace access setting.");
  }
}

export function updatePodiumSettings(
  awayMode: boolean,
  options?: { endpointId?: string; ownerNodeId?: string },
): Promise<PodiumSettings> {
  const hasRemoteTarget =
    options?.endpointId !== undefined && options.endpointId !== "local";
  return requestJson<PodiumSettings>("/api/v1/podium/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      awayMode,
      ...(hasRemoteTarget ? { endpointId: options?.endpointId } : {}),
      ...(options?.ownerNodeId ? { ownerNodeId: options.ownerNodeId } : {}),
    }),
  });
}

export function updateFleetAwayMode(input: {
  awayMode: boolean;
  hookInstallTargets?: FleetAwayHookTarget[];
}): Promise<FleetAwayModeResponse> {
  return requestJson<FleetAwayModeResponse>("/api/v1/podium/fleet/away-mode", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function installClaudeHook(options?: {
  endpointId?: string;
  ownerNodeId?: string;
  allowPortRepair?: boolean;
}): Promise<PodiumSettings> {
  const hasRemoteTarget =
    options?.endpointId !== undefined && options.endpointId !== "local";
  const hasBody =
    hasRemoteTarget ||
    options?.ownerNodeId !== undefined ||
    options?.allowPortRepair !== undefined;
  return requestJson<PodiumSettings>("/api/v1/podium/hooks/claude/install", {
    method: "POST",
    ...(hasBody
      ? {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...(hasRemoteTarget ? { endpointId: options?.endpointId } : {}),
            ...(options?.ownerNodeId
              ? { ownerNodeId: options.ownerNodeId }
              : {}),
            ...(options?.allowPortRepair !== undefined
              ? { allowPortRepair: options.allowPortRepair }
              : {}),
          }),
        }
      : {}),
  });
}

export function uninstallClaudeHook(options?: {
  endpointId?: string;
  ownerNodeId?: string;
}): Promise<PodiumSettings> {
  const params = new URLSearchParams();
  if (options?.endpointId && options.endpointId !== "local") {
    params.set("endpointId", options.endpointId);
  }
  if (options?.ownerNodeId) {
    params.set("ownerNodeId", options.ownerNodeId);
  }
  const qs = params.toString();
  return requestJson<PodiumSettings>(
    `/api/v1/podium/hooks/claude${qs ? `?${qs}` : ""}`,
    {
      method: "DELETE",
    },
  );
}

export function exportFleetManifest(options?: {
  includeSourceNode?: boolean;
  sourceBaseUrl?: string;
  sourceName?: string;
}): Promise<FleetManifest> {
  return requestJson<FleetManifest>("/api/v1/endpoints/export-manifest", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(options ?? {}),
  });
}

export function importFleetManifest(
  manifest: FleetManifest,
): Promise<ImportFleetResult> {
  return requestJson<ImportFleetResult>("/api/v1/endpoints/import-manifest", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(manifest),
  });
}

export function fetchAgentConfigOptions(
  agentId: AgentId,
  options?: { endpointId?: string },
): Promise<SessionConfigOptions> {
  const params = new URLSearchParams();
  if (options?.endpointId && options.endpointId !== "local") {
    params.set("endpointId", options.endpointId);
  }
  const qs = params.toString();
  return requestJson<SessionConfigOptions>(
    `/api/v1/agents/${encodeURIComponent(agentId)}/config-options${qs ? `?${qs}` : ""}`,
  );
}

export type FilePreview = SessionPreview;

export function fetchPreview(
  sessionId: string,
  request: SessionPreviewRequest,
  signal: AbortSignal,
): Promise<FilePreview> {
  return requestJson<FilePreview>(
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/preview`,
    {
      method: "POST",
      cache: "no-store",
      signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    },
  );
}

export function fetchTaskOutput(
  sessionId: string,
  taskId: string,
  request: { ownerNodeId: string; tailBytes?: number },
  signal: AbortSignal,
): Promise<TaskOutputResult> {
  return requestJson<TaskOutputResult>(
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(taskId)}/output`,
    {
      method: "POST",
      cache: "no-store",
      signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    },
  );
}

export function stopSessionTask(
  sessionId: string,
  taskId: string,
  input: StopTaskInput,
): Promise<StopTaskResult> {
  return requestJson<StopTaskResult>(
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(taskId)}/stop`,
    {
      method: "POST",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    },
  );
}

export function fetchSessionConfigOptions(
  sessionId: string,
): Promise<SessionConfigOptions> {
  return requestJson<SessionConfigOptions>(
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/config-options`,
  );
}

export function updateSessionConfig(
  sessionId: string,
  patch: UpdateSessionConfigInput,
): Promise<UnifiedSession> {
  return requestJson<UnifiedSession>(
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/config`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    },
  );
}

export function createSession(
  input: CreateSessionInput,
): Promise<CreateSessionResult> {
  return requestTurnAction<CreateSessionResult>("/api/v1/sessions", input);
}

export function forkSession(
  sessionId: string,
  input?: ForkSessionInput,
): Promise<ForkSessionResult> {
  const encodedId = encodeURIComponent(sessionId);
  const body = {
    ...(input?.title !== undefined ? { title: input.title } : {}),
    clientRequestId: input?.clientRequestId ?? generateClientRequestId(),
  };
  return requestTurnAction<ForkSessionResult>(
    `/api/v1/sessions/${encodedId}/fork`,
    body,
    { method: "POST", timeoutTarget: "session list" },
  );
}

export function deleteSession(
  sessionId: string,
  ownerNodeId: string,
  options?: { confirmBackgroundStop?: boolean },
): Promise<{ deleted: true; sessionId: string }> {
  const encodedId = encodeURIComponent(sessionId);
  const params = new URLSearchParams({ ownerNodeId });
  if (options?.confirmBackgroundStop) {
    params.set("confirmBackgroundStop", "1");
  }
  return requestTurnAction<{ deleted: true; sessionId: string }>(
    `/api/v1/sessions/${encodedId}?${params.toString()}`,
    undefined,
    { method: "DELETE", timeoutTarget: "session list" },
  );
}

export function fetchPodiumWorkspaces(options?: {
  endpointId?: string;
}): Promise<PodiumWorkspacesResponse> {
  const params = new URLSearchParams();
  if (options?.endpointId && options.endpointId !== "local") {
    params.set("endpointId", options.endpointId);
  }
  const qs = params.toString();
  return requestJson<PodiumWorkspacesResponse>(
    `/api/v1/podium/workspaces${qs ? `?${qs}` : ""}`,
  );
}

export function fetchPodiumDirectories(options?: {
  path?: string;
  showHidden?: boolean;
  endpointId?: string;
}): Promise<PodiumDirectoriesResponse> {
  const params = new URLSearchParams();
  if (options?.path) {
    params.set("path", options.path);
  }
  if (options?.showHidden) {
    params.set("showHidden", "1");
  }
  if (options?.endpointId && options.endpointId !== "local") {
    params.set("endpointId", options.endpointId);
  }
  const qs = params.toString();
  return requestJson<PodiumDirectoriesResponse>(
    `/api/v1/podium/directories${qs ? `?${qs}` : ""}`,
  );
}

export function fetchNotificationsConfig(): Promise<NotificationsConfigResponse> {
  return requestJson<NotificationsConfigResponse>(
    "/api/v1/notifications/config",
  );
}

export function ensureVapidKey(): Promise<{ vapidPublicKey: string }> {
  return requestJson<{ vapidPublicKey: string }>(
    "/api/v1/notifications/vapid-key",
    { method: "POST" },
  );
}

export function upsertPushSubscription(
  input: UpsertPushSubscriptionInput,
): Promise<PushSubscriptionPublicView> {
  return requestJson<PushSubscriptionPublicView>(
    "/api/v1/notifications/subscriptions",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    },
  );
}

export function lookupPushSubscription(
  endpoint: string,
): Promise<{ subscription: PushSubscriptionPublicView | null }> {
  return requestJson<{ subscription: PushSubscriptionPublicView | null }>(
    "/api/v1/notifications/subscriptions/lookup",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint }),
    },
  );
}

export function updatePushSubscription(
  id: string,
  patch: {
    label?: string;
    preferences?: Partial<NotificationPreferences>;
  },
): Promise<PushSubscriptionPublicView> {
  return requestJson<PushSubscriptionPublicView>(
    `/api/v1/notifications/subscriptions/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    },
  );
}

export function deletePushSubscription(
  id: string,
): Promise<{ deleted: true; warning?: string }> {
  return requestJson<{ deleted: true; warning?: string }>(
    `/api/v1/notifications/subscriptions/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

export function clearAllPushSubscriptions(): Promise<{
  deletedCount: number;
  warning?: string;
}> {
  return requestJson<{ deletedCount: number; warning?: string }>(
    "/api/v1/notifications/subscriptions",
    { method: "DELETE" },
  );
}

export function testPushSubscription(id: string): Promise<PushTestResult> {
  return requestJson<PushTestResult>(
    `/api/v1/notifications/subscriptions/${encodeURIComponent(id)}/test`,
    { method: "POST" },
  );
}
