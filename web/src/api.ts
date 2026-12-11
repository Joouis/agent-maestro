import type {
  AgentId,
  AgentInfo,
  AuthStatus,
  InteractionReply,
  PodiumSettings,
  SendMessageMode,
  SendMessageResult,
  SessionConfigOptions,
  UnifiedEvent,
  UnifiedSession,
  UpdateSessionConfigInput,
} from "./types";

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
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
    try {
      const data = (await res.json()) as { message?: string };
      if (data.message) {
        message = data.message;
      }
    } catch {
      // Fall back to status message.
    }
    throw new ApiError(res.status, message);
  }

  return (await res.json()) as T;
}

export function fetchAuthStatus(): Promise<AuthStatus> {
  return requestJson<AuthStatus>("/api/v1/auth/status");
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
}): Promise<AgentInfo[]> {
  const qs = options?.refresh ? "?refresh=1" : "";
  return requestJson<AgentInfo[]>(`/api/v1/agents${qs}`);
}

export function fetchSessions(limit = 50): Promise<UnifiedSession[]> {
  return requestJson<UnifiedSession[]>(`/api/v1/sessions?limit=${limit}`);
}

export function fetchSession(sessionId: string): Promise<UnifiedSession> {
  const encodedId = encodeURIComponent(sessionId);
  return requestJson<UnifiedSession>(`/api/v1/sessions/${encodedId}`);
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

export function fetchSessionEvents(
  sessionId: string,
  afterSeq = 0,
): Promise<UnifiedEvent[]> {
  const encodedId = encodeURIComponent(sessionId);
  return requestJson<UnifiedEvent[]>(
    `/api/v1/sessions/${encodedId}/events?afterSeq=${afterSeq}`,
  );
}

export function getGlobalEventsUrl(): string {
  return "/api/v1/events";
}

export function getSessionEventsStreamUrl(
  sessionId: string,
  afterSeq: number,
): string {
  const encodedId = encodeURIComponent(sessionId);
  return `/api/v1/sessions/${encodedId}/events?stream=1&afterSeq=${afterSeq}`;
}

export function sendSessionMessage(
  sessionId: string,
  text: string,
  mode: SendMessageMode = "auto",
): Promise<SendMessageResult> {
  const encodedId = encodeURIComponent(sessionId);
  return requestJson<SendMessageResult>(
    `/api/v1/sessions/${encodedId}/messages`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, mode }),
    },
  );
}

export function interruptSessionTurn(
  sessionId: string,
): Promise<{ interrupted: boolean }> {
  const encodedId = encodeURIComponent(sessionId);
  return requestJson<{ interrupted: boolean }>(
    `/api/v1/sessions/${encodedId}/interrupt`,
    { method: "POST" },
  );
}

export function respondToInteraction(
  sessionId: string,
  requestId: string,
  reply: InteractionReply,
): Promise<{ resolved: boolean }> {
  const encodedId = encodeURIComponent(sessionId);
  const encodedRequestId = encodeURIComponent(requestId);
  return requestJson<{ resolved: boolean }>(
    `/api/v1/sessions/${encodedId}/interactions/${encodedRequestId}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(reply),
    },
  );
}

export function fetchPodiumSettings(): Promise<PodiumSettings> {
  return requestJson<PodiumSettings>("/api/v1/podium/settings");
}

export function updatePodiumSettings(
  awayMode: boolean,
): Promise<PodiumSettings> {
  return requestJson<PodiumSettings>("/api/v1/podium/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ awayMode }),
  });
}

export function installClaudeHook(): Promise<PodiumSettings> {
  return requestJson<PodiumSettings>("/api/v1/podium/hooks/claude/install", {
    method: "POST",
  });
}

export function uninstallClaudeHook(): Promise<PodiumSettings> {
  return requestJson<PodiumSettings>("/api/v1/podium/hooks/claude", {
    method: "DELETE",
  });
}

export function fetchAgentConfigOptions(
  agentId: AgentId,
): Promise<SessionConfigOptions> {
  return requestJson<SessionConfigOptions>(
    `/api/v1/agents/${encodeURIComponent(agentId)}/config-options`,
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
