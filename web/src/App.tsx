import { ShieldAlert, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  ApiError,
  createSession,
  fetchAgentConfigOptions,
  fetchAgents,
  fetchAuthStatus,
  fetchPodiumSettings,
  fetchPodiumWorkspaces,
  fetchSession,
  fetchSessionConfigOptions,
  fetchSessionEvents,
  fetchSessions,
  forkSession,
  generateClientRequestId,
  getGlobalEventsUrl,
  getSessionEventsStreamUrl,
  installClaudeHook,
  interruptSessionTurn,
  isAuthOrOriginError,
  logoutSession,
  renameSession,
  respondToInteraction,
  sendSessionMessage,
  uninstallClaudeHook,
  updatePodiumSettings,
  updateSessionConfig,
} from "./api";
import { DoctorModal } from "./components/DoctorModal";
import { LoginScreen } from "./components/LoginScreen";
import { NewChatPane, type RestoredDraftState } from "./components/NewChatPane";
import { RemoteApprovalModal } from "./components/RemoteApprovalModal";
import { SessionSidebar } from "./components/SessionSidebar";
import { TranscriptPane } from "./components/TranscriptPane";
import { useTheme } from "./theme";
import type {
  AgentId,
  AgentInfo,
  AuthStatus,
  ConnectionState,
  CreateSessionInput,
  InteractionReply,
  InteractionResolution,
  PendingInteraction,
  PodiumSettings,
  PodiumWorkspacesResponse,
  SendMessageMode,
  SessionConfig,
  SessionConfigOptions,
  SessionDelta,
  UnifiedEvent,
  UnifiedSession,
  UpdateSessionConfigInput,
} from "./types";

const BANNER_DISMISSED_KEY = "podium.keylessBannerDismissed";
const AGENT_CONFIG_CACHE_TTL_MS = 60_000;

interface OptimisticUserMessage {
  sessionId: string;
  text: string;
  agentId: AgentId;
  cwd: string;
  config?: SessionConfig;
}

function readSelectedSessionFromUrl(): string | null {
  const params = new URLSearchParams(window.location.search);
  return params.get("session");
}

function writeSelectedSessionToUrl(sessionId: string | null): void {
  const url = new URL(window.location.href);
  if (sessionId) {
    url.searchParams.set("session", sessionId);
  } else {
    url.searchParams.delete("session");
  }
  window.history.replaceState({}, "", url);
}

function mergeSessionList(
  prev: UnifiedSession[],
  delta: SessionDelta,
): UnifiedSession[] {
  if (delta.type === "session_removed") {
    return prev.filter((s) => s.id !== delta.sessionId);
  }
  if (!delta.session) {
    return prev;
  }
  const next = prev.filter((s) => s.id !== delta.session!.id);
  next.push(delta.session);
  next.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return next;
}

function mergeEventsBySeq(
  fresh: UnifiedEvent[],
  existing: UnifiedEvent[],
): UnifiedEvent[] {
  const bySeq = new Map<number, UnifiedEvent>();
  for (const ev of fresh) {
    bySeq.set(ev.seq, ev);
  }
  for (const ev of existing) {
    if (!bySeq.has(ev.seq)) {
      bySeq.set(ev.seq, ev);
    }
  }
  return Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
}

export function App() {
  const { theme, resolvedTheme, cycleTheme } = useTheme();
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [sessions, setSessions] = useState<UnifiedSession[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    () => readSelectedSessionFromUrl(),
  );
  const [isCreatingChat, setIsCreatingChat] = useState(false);
  const [selectedSidebarAgent, setSelectedSidebarAgent] = useState<
    AgentId | "all"
  >("all");
  const [workspaces, setWorkspaces] = useState<PodiumWorkspacesResponse | null>(
    null,
  );
  const [workspacesLoading, setWorkspacesLoading] = useState(false);
  const [agentConfigOptions, setAgentConfigOptions] = useState<
    Partial<Record<AgentId, SessionConfigOptions>>
  >({});
  const [agentConfigLoading, setAgentConfigLoading] = useState<AgentId | null>(
    null,
  );
  const [optimisticUserMessage, setOptimisticUserMessage] =
    useState<OptimisticUserMessage | null>(null);
  const [restoredDraft, setRestoredDraft] = useState<RestoredDraftState | null>(
    null,
  );
  const [forkingSessionId, setForkingSessionId] = useState<string | null>(null);
  const [pendingComposerDraft, setPendingComposerDraft] = useState<{
    sessionId: string;
    text: string;
  } | null>(null);
  const [events, setEvents] = useState<UnifiedEvent[]>([]);
  const [pendingInteractions, setPendingInteractions] = useState<
    PendingInteraction[]
  >([]);
  const [eventsLoading, setEventsLoading] = useState(false);
  const [sessionConfigOptions, setSessionConfigOptions] = useState<{
    sessionId: string;
    options: SessionConfigOptions;
  } | null>(null);
  const [configOptionsLoading, setConfigOptionsLoading] = useState(false);
  const [globalConn, setGlobalConn] = useState<ConnectionState>("offline");
  const [sessionConn, setSessionConn] = useState<ConnectionState>("offline");
  const [podiumSettings, setPodiumSettings] = useState<PodiumSettings | null>(
    null,
  );
  const [awayToggling, setAwayToggling] = useState(false);
  const [remoteModalOpen, setRemoteModalOpen] = useState(false);
  const [remoteModalReturnFocusSelector, setRemoteModalReturnFocusSelector] =
    useState<string | undefined>(undefined);
  const [doctorModalOpen, setDoctorModalOpen] = useState(false);
  const [bannerDismissed, setBannerDismissed] = useState(() => {
    try {
      return window.localStorage.getItem(BANNER_DISMISSED_KEY) === "1";
    } catch {
      return false;
    }
  });

  const highestSeqRef = useRef(0);
  const envRefreshEpochRef = useRef(0);
  const sessionTitleVersionRef = useRef<Map<string, number>>(new Map());
  const sessionConfigVersionRef = useRef<Map<string, number>>(new Map());
  const configFetchEpochRef = useRef(0);
  const draftNavEpochRef = useRef(0);
  const workspaceFetchEpochRef = useRef(0);
  const agentConfigCacheRef = useRef<
    Partial<
      Record<AgentId, { options: SessionConfigOptions; fetchedAt: number }>
    >
  >({});
  const agentConfigEpochRef = useRef<Partial<Record<AgentId, number>>>({});
  const removedSessionReasonsRef = useRef<
    Map<string, { reason?: string; removedAt: number }>
  >(new Map());
  const createdSessionIdsRef = useRef<Set<string>>(new Set());
  const forkingSessionIdRef = useRef<string | null>(null);
  const pendingForkRef = useRef<{
    sourceSessionId: string;
    navEpoch: number;
    clientRequestId: string;
  } | null>(null);
  const optimisticUserMessageRef = useRef<OptimisticUserMessage | null>(null);
  optimisticUserMessageRef.current = optimisticUserMessage;
  const restoredDraftSeqRef = useRef(1);
  const lastSettingsRef = useRef<{
    serverInstanceId: string;
    version: number;
  } | null>(null);

  const applyPodiumSettings = useCallback((incoming: PodiumSettings) => {
    const prev = lastSettingsRef.current;
    if (
      prev &&
      prev.serverInstanceId === incoming.serverInstanceId &&
      incoming.version < prev.version
    ) {
      return;
    }
    lastSettingsRef.current = {
      serverInstanceId: incoming.serverInstanceId,
      version: incoming.version,
    };
    setPodiumSettings(incoming);
  }, []);

  const checkAuth = useCallback(async () => {
    try {
      const status = await fetchAuthStatus();
      setAuthStatus(status);
    } catch {
      setAuthStatus({
        authRequired: false,
        authenticated: false,
        adminKeyConfigured: false,
      });
    }
  }, []);

  useEffect(() => {
    void checkAuth();
  }, [checkAuth]);

  const isAuthorized = Boolean(
    authStatus && (!authStatus.authRequired || authStatus.authenticated),
  );

  const selectedSessionIdRef = useRef<string | null>(selectedSessionId);
  selectedSessionIdRef.current = selectedSessionId;

  const loadWorkspaces = useCallback(async () => {
    const epoch = ++workspaceFetchEpochRef.current;
    setWorkspacesLoading(true);
    try {
      const res = await fetchPodiumWorkspaces();
      if (workspaceFetchEpochRef.current === epoch) {
        setWorkspaces(res);
      }
    } catch (err) {
      if (isAuthOrOriginError(err)) {
        void checkAuth();
      }
    } finally {
      if (workspaceFetchEpochRef.current === epoch) {
        setWorkspacesLoading(false);
      }
    }
  }, [checkAuth]);

  const handleDeadSelectedSession = useCallback(
    (sessionId: string, reason?: string) => {
      removedSessionReasonsRef.current.set(sessionId, {
        reason,
        removedAt: Date.now(),
      });
      createdSessionIdsRef.current.delete(sessionId);
      setSessions((prev) => prev.filter((s) => s.id !== sessionId));

      if (selectedSessionIdRef.current !== sessionId) {
        return;
      }
      selectedSessionIdRef.current = null;
      setSelectedSessionId(null);
      writeSelectedSessionToUrl(null);

      const pendingOpt = optimisticUserMessageRef.current;
      if (pendingOpt && pendingOpt.sessionId === sessionId) {
        setOptimisticUserMessage(null);
        draftNavEpochRef.current += 1;
        setIsCreatingChat(true);
        setRestoredDraft({
          id: restoredDraftSeqRef.current++,
          agentId: pendingOpt.agentId,
          cwd: pendingOpt.cwd,
          text: pendingOpt.text,
          config: pendingOpt.config,
          error: reason || "Session failed to start before writing history",
        });
        void loadWorkspaces();
      }
    },
    [loadWorkspaces],
  );

  const requestAgentConfigOptions = useCallback(
    (agentId: AgentId) => {
      const cached = agentConfigCacheRef.current[agentId];
      if (cached && Date.now() - cached.fetchedAt < AGENT_CONFIG_CACHE_TTL_MS) {
        setAgentConfigOptions((prev) =>
          prev[agentId] === cached.options
            ? prev
            : { ...prev, [agentId]: cached.options },
        );
        return;
      }
      const nextEpoch = (agentConfigEpochRef.current[agentId] ?? 0) + 1;
      agentConfigEpochRef.current[agentId] = nextEpoch;
      // Clear expired cached options while refreshing so an untouched draft
      // does not submit a stale permission mode (e.g. old `workspace-write`)
      // before the refreshed server config arrives.
      if (cached) {
        setAgentConfigOptions((prev) => {
          if (!(agentId in prev)) {
            return prev;
          }
          const next = { ...prev };
          delete next[agentId];
          return next;
        });
      }
      setAgentConfigLoading(agentId);
      void fetchAgentConfigOptions(agentId)
        .then((opts) => {
          if (agentConfigEpochRef.current[agentId] !== nextEpoch) {
            return;
          }
          agentConfigCacheRef.current[agentId] = {
            options: opts,
            fetchedAt: Date.now(),
          };
          setAgentConfigOptions((prev) => ({ ...prev, [agentId]: opts }));
        })
        .catch((err) => {
          if (isAuthOrOriginError(err)) {
            void checkAuth();
          }
        })
        .finally(() => {
          if (agentConfigEpochRef.current[agentId] === nextEpoch) {
            setAgentConfigLoading((prev) => (prev === agentId ? null : prev));
          }
        });
    },
    [checkAuth],
  );

  const loadInitialData = useCallback(async () => {
    const epoch = ++envRefreshEpochRef.current;
    const startTitleVersions = new Map(sessionTitleVersionRef.current);
    const startConfigVersions = new Map(sessionConfigVersionRef.current);
    setSessionsLoading(true);
    try {
      const [agentList, sessionList, settings] = await Promise.all([
        fetchAgents(),
        fetchSessions(50),
        fetchPodiumSettings().catch(() => null),
      ]);
      if (envRefreshEpochRef.current !== epoch) {
        return;
      }
      setAgents(agentList);
      if (settings) {
        applyPodiumSettings(settings);
      }
      // Apply the list snapshot before any per-session lookup, preserving any
      // newer title, config, or newly-created session delivered by SSE/201,
      // and excluding sessions removed while fetchSessions was in flight.
      setSessions((prev) => {
        const prevById = new Map(prev.map((s) => [s.id, s]));
        const nextList: UnifiedSession[] = [];
        const includedIds = new Set<string>();
        for (const s of sessionList) {
          if (removedSessionReasonsRef.current.has(s.id)) {
            continue;
          }
          includedIds.add(s.id);
          const prevSession = prevById.get(s.id);
          const startedVer = startTitleVersions.get(s.id) ?? 0;
          const currentVer = sessionTitleVersionRef.current.get(s.id) ?? 0;
          const startedCfgVer = startConfigVersions.get(s.id) ?? 0;
          const currentCfgVer = sessionConfigVersionRef.current.get(s.id) ?? 0;
          if (!prevSession) {
            nextList.push(s);
            continue;
          }
          const preserveTitle = currentVer > startedVer;
          const preserveConfig = currentCfgVer > startedCfgVer;
          if (preserveTitle || preserveConfig) {
            nextList.push({
              ...s,
              ...(preserveTitle ? { title: prevSession.title } : {}),
              ...(preserveConfig ? { config: prevSession.config } : {}),
            });
          } else {
            nextList.push(s);
          }
        }
        // Keep newly created sessions that have not yet appeared in the stale snapshot.
        for (const createdId of createdSessionIdsRef.current) {
          if (
            !includedIds.has(createdId) &&
            !removedSessionReasonsRef.current.has(createdId)
          ) {
            const existing = prevById.get(createdId);
            if (existing) {
              nextList.push(existing);
            }
          }
        }
        nextList.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        return nextList;
      });
      const currentSelected = selectedSessionIdRef.current;
      if (
        currentSelected &&
        !sessionList.some((s) => s.id === currentSelected)
      ) {
        try {
          const fetched = await fetchSession(currentSelected);
          if (envRefreshEpochRef.current !== epoch) {
            return;
          }
          if (
            selectedSessionIdRef.current === currentSelected &&
            !removedSessionReasonsRef.current.has(fetched.id)
          ) {
            setSessions((prev) =>
              mergeSessionList(prev, {
                type: "session_upsert",
                sessionId: fetched.id,
                session: fetched,
              }),
            );
          }
        } catch (err) {
          if (envRefreshEpochRef.current !== epoch) {
            return;
          }
          if (isAuthOrOriginError(err)) {
            void checkAuth();
          } else if (
            err instanceof ApiError &&
            err.status === 404 &&
            selectedSessionIdRef.current === currentSelected
          ) {
            handleDeadSelectedSession(currentSelected);
          }
        }
      }
    } catch (err) {
      if (isAuthOrOriginError(err)) {
        void checkAuth();
      }
    } finally {
      setSessionsLoading(false);
    }
  }, [checkAuth, applyPodiumSettings, handleDeadSelectedSession]);

  // Initial fetch + global SSE stream for session list updates.
  useEffect(() => {
    if (!isAuthorized) {
      setGlobalConn("offline");
      lastSettingsRef.current = null;
      setPodiumSettings(null);
      return;
    }

    void loadInitialData();

    let closed = false;
    let source: EventSource | null = null;
    let reconnectTimer: number | undefined;
    let hasConnectedOnce = false;

    const connect = () => {
      if (closed) {
        return;
      }
      source = new EventSource(getGlobalEventsUrl(), {
        withCredentials: true,
      });

      source.onopen = () => {
        if (!closed) {
          setGlobalConn("connected");
          if (hasConnectedOnce) {
            void loadInitialData();
          }
          hasConnectedOnce = true;
        }
      };

      const handleDelta = (raw: MessageEvent) => {
        try {
          const delta = JSON.parse(raw.data) as SessionDelta;
          if (delta.type === "session_upsert" && delta.session) {
            const incoming = delta.session;
            removedSessionReasonsRef.current.delete(incoming.id);
            const prevSession = sessionsRef.current.find(
              (s) => s.id === incoming.id,
            );
            if (!prevSession || prevSession.title !== incoming.title) {
              sessionTitleVersionRef.current.set(
                incoming.id,
                (sessionTitleVersionRef.current.get(incoming.id) ?? 0) + 1,
              );
            }
            if (
              !prevSession ||
              prevSession.config?.model !== incoming.config?.model ||
              prevSession.config?.effort !== incoming.config?.effort ||
              prevSession.config?.permissionMode !==
                incoming.config?.permissionMode
            ) {
              sessionConfigVersionRef.current.set(
                incoming.id,
                (sessionConfigVersionRef.current.get(incoming.id) ?? 0) + 1,
              );
            }
            setSessions((prev) => mergeSessionList(prev, delta));
          } else if (delta.type === "session_removed") {
            sessionTitleVersionRef.current.set(
              delta.sessionId,
              (sessionTitleVersionRef.current.get(delta.sessionId) ?? 0) + 1,
            );
            sessionConfigVersionRef.current.set(
              delta.sessionId,
              (sessionConfigVersionRef.current.get(delta.sessionId) ?? 0) + 1,
            );
            handleDeadSelectedSession(delta.sessionId, delta.reason);
          }
        } catch {
          // Ignore malformed SSE payload.
        }
      };

      const handlePodiumState = (raw: MessageEvent) => {
        try {
          const nextSettings = JSON.parse(raw.data) as PodiumSettings;
          applyPodiumSettings(nextSettings);
        } catch {
          // Ignore malformed podium_state payload.
        }
      };

      source.addEventListener("session_upsert", handleDelta as EventListener);
      source.addEventListener("session_removed", handleDelta as EventListener);
      source.addEventListener(
        "podium_state",
        handlePodiumState as EventListener,
      );

      source.onerror = () => {
        if (closed) {
          return;
        }
        setGlobalConn("reconnecting");
        // Reset settings version cursor before reconnect so a replacement
        // server instance with a lower version is never discarded.
        lastSettingsRef.current = null;
        source?.close();
        source = null;
        reconnectTimer = window.setTimeout(() => {
          void checkAuth();
          connect();
        }, 2500);
      };
    };

    connect();

    return () => {
      closed = true;
      if (reconnectTimer !== undefined) {
        window.clearTimeout(reconnectTimer);
      }
      source?.close();
    };
  }, [
    isAuthorized,
    loadInitialData,
    checkAuth,
    applyPodiumSettings,
    handleDeadSelectedSession,
  ]);

  const sessionsRef = useRef<UnifiedSession[]>(sessions);
  sessionsRef.current = sessions;

  // Hydrate deep-linked sessions that fall outside the initial top-50 sidebar list.
  useEffect(() => {
    if (!isAuthorized || !selectedSessionId) {
      return;
    }
    if (sessionsRef.current.some((s) => s.id === selectedSessionId)) {
      return;
    }
    let cancelled = false;
    void fetchSession(selectedSessionId)
      .then((session) => {
        if (cancelled) {
          return;
        }
        setSessions((prev) =>
          mergeSessionList(prev, {
            type: "session_upsert",
            sessionId: session.id,
            session,
          }),
        );
      })
      .catch((err) => {
        if (cancelled) {
          return;
        }
        if (isAuthOrOriginError(err)) {
          void checkAuth();
        } else if (
          err instanceof ApiError &&
          err.status === 404 &&
          selectedSessionIdRef.current === selectedSessionId
        ) {
          handleDeadSelectedSession(selectedSessionId);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isAuthorized, selectedSessionId, checkAuth, handleDeadSelectedSession]);

  // Per-session SSE stream with automatic reconnect from highest received seq.
  useEffect(() => {
    if (!isAuthorized || !selectedSessionId) {
      setEvents([]);
      setPendingInteractions([]);
      highestSeqRef.current = 0;
      setSessionConn("offline");
      return;
    }

    let closed = false;
    let source: EventSource | null = null;
    let reconnectTimer: number | undefined;

    setEvents([]);
    const initialSnapshot = sessionsRef.current.find(
      (s) => s.id === selectedSessionId,
    );
    setPendingInteractions(initialSnapshot?.pendingInteractions ?? []);
    highestSeqRef.current = 0;
    setEventsLoading(true);
    setSessionConn("reconnecting");

    const openStream = (afterSeq: number, isReconnect: boolean) => {
      if (closed) {
        return;
      }
      let replayComplete = false;
      if (isReconnect) {
        // Clear stale cards before the fresh stream replays currently pending interactions.
        setPendingInteractions([]);
      }
      source = new EventSource(
        getSessionEventsStreamUrl(selectedSessionId, afterSeq),
        { withCredentials: true },
      );

      source.onopen = () => {
        if (!closed) {
          setSessionConn("connected");
          setEventsLoading(false);
        }
      };

      source.addEventListener("replay_complete", () => {
        if (!closed) {
          replayComplete = true;
        }
      });

      source.addEventListener("event", (raw: MessageEvent) => {
        if (closed) {
          return;
        }
        try {
          const ev = JSON.parse(raw.data) as UnifiedEvent;
          if (ev.seq <= highestSeqRef.current) {
            return;
          }
          highestSeqRef.current = ev.seq;
          setEventsLoading(false);
          setEvents((prev) => [...prev, ev]);
          if (ev.type === "user_message") {
            setOptimisticUserMessage((prev) =>
              prev && prev.sessionId === selectedSessionId ? null : prev,
            );
          }
          if (ev.type === "turn_status" && replayComplete) {
            setSessions((prev) =>
              prev.map((s) =>
                s.id === selectedSessionId &&
                s.controlMode === "discovered" &&
                s.lockState === "busy"
                  ? { ...s, status: ev.status }
                  : s,
              ),
            );
          }
        } catch {
          // Ignore malformed event.
        }
      });

      source.addEventListener("interaction_request", (raw: MessageEvent) => {
        if (closed) {
          return;
        }
        try {
          const interaction = JSON.parse(raw.data) as PendingInteraction;
          setPendingInteractions((prev) => {
            if (prev.some((p) => p.requestId === interaction.requestId)) {
              return prev;
            }
            return [...prev, interaction];
          });
        } catch {
          // Ignore malformed interaction payload.
        }
      });

      source.addEventListener("interaction_resolved", (raw: MessageEvent) => {
        if (closed) {
          return;
        }
        try {
          const resolution = JSON.parse(raw.data) as InteractionResolution;
          setPendingInteractions((prev) =>
            prev.filter((p) => p.requestId !== resolution.requestId),
          );
        } catch {
          // Ignore malformed interaction resolution payload.
        }
      });

      source.addEventListener("reset", () => {
        if (closed) {
          return;
        }
        highestSeqRef.current = 0;
        setEvents([]);
        void fetchSessionEvents(selectedSessionId, 0)
          .then((fresh) => {
            if (closed) {
              return;
            }
            setEvents((prev) => {
              const merged = mergeEventsBySeq(fresh, prev);
              if (merged.length > 0) {
                highestSeqRef.current = Math.max(
                  highestSeqRef.current,
                  merged[merged.length - 1].seq,
                );
              }
              return merged;
            });
          })
          .catch((err) => {
            if (closed) {
              return;
            }
            if (isAuthOrOriginError(err)) {
              void checkAuth();
            } else if (err instanceof ApiError && err.status === 404) {
              handleDeadSelectedSession(selectedSessionId);
            }
          });
      });

      source.onerror = () => {
        if (closed) {
          return;
        }
        setSessionConn("reconnecting");
        source?.close();
        source = null;
        reconnectTimer = window.setTimeout(() => {
          openStream(highestSeqRef.current, true);
        }, 2000);
      };
    };

    openStream(0, false);

    return () => {
      closed = true;
      if (reconnectTimer !== undefined) {
        window.clearTimeout(reconnectTimer);
      }
      source?.close();
    };
  }, [isAuthorized, selectedSessionId, checkAuth, handleDeadSelectedSession]);

  const handleStartNewChat = useCallback(() => {
    // When Draft View is already active, focus the draft textarea without
    // advancing `draftNavEpochRef` so an in-flight submission still lands cleanly.
    if (isCreatingChat && !selectedSessionIdRef.current) {
      window.requestAnimationFrame(() => {
        document
          .querySelector<HTMLTextAreaElement>("[data-draft-prompt]")
          ?.focus();
      });
      return;
    }
    draftNavEpochRef.current += 1;
    pendingForkRef.current = null;
    selectedSessionIdRef.current = null;
    setSelectedSessionId(null);
    writeSelectedSessionToUrl(null);
    setSessionConfigOptions(null);
    setOptimisticUserMessage(null);
    setRestoredDraft(null);
    setIsCreatingChat(true);
    void loadWorkspaces();
  }, [isCreatingChat, loadWorkspaces]);

  // Optional `Alt + N` shortcut when no modal is open and focus is outside text inputs.
  useEffect(() => {
    if (!isAuthorized) {
      return;
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (
        !e.altKey ||
        e.ctrlKey ||
        e.metaKey ||
        e.shiftKey ||
        e.key.toLowerCase() !== "n"
      ) {
        return;
      }
      if (
        doctorModalOpen ||
        remoteModalOpen ||
        document.querySelector('[role="dialog"][aria-modal="true"]') !== null
      ) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      handleStartNewChat();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isAuthorized, doctorModalOpen, remoteModalOpen, handleStartNewChat]);

  const handleSelectSession = (sessionId: string) => {
    draftNavEpochRef.current += 1;
    pendingForkRef.current = null;
    setIsCreatingChat(false);
    setRestoredDraft(null);
    if (sessionId !== selectedSessionId) {
      setSessionConfigOptions(null);
      setOptimisticUserMessage((prev) =>
        prev && prev.sessionId === sessionId ? prev : null,
      );
    }
    selectedSessionIdRef.current = sessionId;
    setSelectedSessionId(sessionId);
    writeSelectedSessionToUrl(sessionId);
  };

  const handleBackMobile = () => {
    const wasCreating = isCreatingChat;
    draftNavEpochRef.current += 1;
    pendingForkRef.current = null;
    setIsCreatingChat(false);
    setRestoredDraft(null);
    setSessionConfigOptions(null);
    setOptimisticUserMessage(null);
    selectedSessionIdRef.current = null;
    setSelectedSessionId(null);
    writeSelectedSessionToUrl(null);
    if (wasCreating) {
      window.requestAnimationFrame(() => {
        document.querySelector<HTMLElement>("[data-new-chat-trigger]")?.focus();
      });
    }
  };

  const handleCreateSession = useCallback(
    async (input: CreateSessionInput) => {
      const submitEpoch = draftNavEpochRef.current;
      try {
        const result = await createSession(input);
        const created = result.session;
        const alreadyRemoved = removedSessionReasonsRef.current.get(created.id);

        if (alreadyRemoved) {
          // Fast-failure `session_removed` arrived BEFORE the `201` HTTP response:
          // never resurrect the dead row. Keep/restore Draft View with error message.
          if (draftNavEpochRef.current === submitEpoch) {
            throw new Error(alreadyRemoved.reason || "Failed to start session");
          }
          return;
        }

        createdSessionIdsRef.current.add(created.id);
        // Non-destructive insert: keep any newer SSE `session_upsert` if already present.
        setSessions((prev) => {
          if (prev.some((s) => s.id === created.id)) {
            return prev;
          }
          const next = [...prev, created];
          next.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
          return next;
        });

        if (draftNavEpochRef.current === submitEpoch) {
          setSelectedSidebarAgent((prev) =>
            prev !== "all" && prev !== created.agentId ? "all" : prev,
          );
          const nextOpt = {
            sessionId: created.id,
            text: input.text,
            agentId: input.agentId,
            cwd: created.cwd || input.cwd,
            config: input.config,
          };
          optimisticUserMessageRef.current = nextOpt;
          setOptimisticUserMessage(nextOpt);
          setIsCreatingChat(false);
          setRestoredDraft(null);
          selectedSessionIdRef.current = created.id;
          setSelectedSessionId(created.id);
          writeSelectedSessionToUrl(created.id);
        }
      } catch (err) {
        if (isAuthOrOriginError(err)) {
          void checkAuth();
        }
        throw err;
      }
    },
    [checkAuth],
  );

  const handleRestoreOptimisticToDraft = useCallback(() => {
    const opt = optimisticUserMessageRef.current;
    if (!opt) {
      return;
    }
    draftNavEpochRef.current += 1;
    pendingForkRef.current = null;
    selectedSessionIdRef.current = null;
    setSelectedSessionId(null);
    writeSelectedSessionToUrl(null);
    setOptimisticUserMessage(null);
    setIsCreatingChat(true);
    setRestoredDraft({
      id: restoredDraftSeqRef.current++,
      agentId: opt.agentId,
      cwd: opt.cwd,
      text: opt.text,
      config: opt.config,
    });
    void loadWorkspaces();
  }, [loadWorkspaces]);

  const handleLogout = async () => {
    envRefreshEpochRef.current += 1;
    configFetchEpochRef.current += 1;
    draftNavEpochRef.current += 1;
    workspaceFetchEpochRef.current += 1;
    selectedSessionIdRef.current = null;
    agentConfigCacheRef.current = {};
    agentConfigEpochRef.current = {};
    removedSessionReasonsRef.current.clear();
    createdSessionIdsRef.current.clear();
    forkingSessionIdRef.current = null;
    pendingForkRef.current = null;
    await logoutSession().catch(() => undefined);
    setForkingSessionId(null);
    setPendingComposerDraft(null);
    setDoctorModalOpen(false);
    setRemoteModalOpen(false);
    setRemoteModalReturnFocusSelector(undefined);
    setIsCreatingChat(false);
    setRestoredDraft(null);
    setOptimisticUserMessage(null);
    setWorkspaces(null);
    setWorkspacesLoading(false);
    setAgentConfigOptions({});
    setAgentConfigLoading(null);
    setSessionConfigOptions(null);
    setConfigOptionsLoading(false);
    setSelectedSessionId(null);
    writeSelectedSessionToUrl(null);
    setAgents([]);
    setSessions([]);
    setEvents([]);
    setPendingInteractions([]);
    await checkAuth();
  };

  const handleControlError = useCallback(
    (err: unknown) => {
      if (isAuthOrOriginError(err)) {
        void checkAuth();
      }
      if (err instanceof ApiError && err.status === 409) {
        void loadInitialData();
      }
    },
    [checkAuth, loadInitialData],
  );

  const handleRefreshSelectedSession = useCallback(async () => {
    const targetSessionId = selectedSessionId;
    if (!targetSessionId) {
      return undefined;
    }
    try {
      const fresh = await fetchSession(targetSessionId);
      if (selectedSessionIdRef.current !== targetSessionId) {
        return undefined;
      }
      setSessions((prev) => {
        // Never re-insert a session that was already removed by an SSE delta.
        if (!prev.some((s) => s.id === fresh.id)) {
          return prev;
        }
        return mergeSessionList(prev, {
          type: "session_upsert",
          sessionId: fresh.id,
          session: fresh,
        });
      });
      // Pending interaction cards remain owned by the per-session SSE stream so a stale GET
      // can never erase or overwrite newer interaction_request / interaction_resolved events.
      return fresh;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        handleDeadSelectedSession(selectedSessionId);
      } else {
        handleControlError(err);
      }
      throw err;
    }
  }, [selectedSessionId, handleControlError, handleDeadSelectedSession]);

  const handleSendMessage = useCallback(
    async (text: string, mode: SendMessageMode = "auto") => {
      if (!selectedSessionId) {
        return;
      }
      try {
        await sendSessionMessage(selectedSessionId, text, mode);
      } catch (err) {
        handleControlError(err);
        throw err;
      }
    },
    [selectedSessionId, handleControlError],
  );

  const handleForkSession = useCallback(
    async (sourceSessionId: string, carryDraft?: string) => {
      if (forkingSessionIdRef.current) {
        return;
      }
      const navEpoch = draftNavEpochRef.current;
      let clientRequestId: string;
      if (
        pendingForkRef.current?.sourceSessionId === sourceSessionId &&
        pendingForkRef.current?.navEpoch === navEpoch
      ) {
        clientRequestId = pendingForkRef.current.clientRequestId;
      } else {
        clientRequestId = generateClientRequestId();
        pendingForkRef.current = {
          sourceSessionId,
          navEpoch,
          clientRequestId,
        };
      }

      forkingSessionIdRef.current = sourceSessionId;
      setForkingSessionId(sourceSessionId);
      try {
        const result = await forkSession(sourceSessionId, { clientRequestId });
        const forked = result.session;
        pendingForkRef.current = null;
        createdSessionIdsRef.current.add(forked.id);
        setSessions((prev) =>
          mergeSessionList(prev, {
            type: "session_upsert",
            sessionId: forked.id,
            session: forked,
          }),
        );
        if (
          draftNavEpochRef.current === navEpoch &&
          selectedSessionIdRef.current === sourceSessionId
        ) {
          setIsCreatingChat(false);
          setOptimisticUserMessage(null);
          setRestoredDraft(null);
          setPendingComposerDraft(
            carryDraft && carryDraft.trim().length > 0
              ? { sessionId: forked.id, text: carryDraft }
              : null,
          );
          selectedSessionIdRef.current = forked.id;
          setSelectedSessionId(forked.id);
          writeSelectedSessionToUrl(forked.id);
        }
      } catch (err) {
        if (isAuthOrOriginError(err)) {
          void checkAuth();
        } else if (err instanceof ApiError) {
          if (
            err.status === 400 ||
            err.status === 403 ||
            err.status === 404 ||
            err.status === 409
          ) {
            pendingForkRef.current = null;
          }
          // When an uncertain 503 or 409 reports a child `sessionId`, refresh
          // the session list and preserve the child ID so the user can open it
          // directly without creating a duplicate fork.
          if ((err.status === 503 || err.status === 409) && err.sessionId) {
            createdSessionIdsRef.current.add(err.sessionId);
            void loadInitialData();
          }
        }
        throw err;
      } finally {
        forkingSessionIdRef.current = null;
        setForkingSessionId(null);
      }
    },
    [checkAuth, loadInitialData],
  );

  const handleClearPendingComposerDraft = useCallback(() => {
    setPendingComposerDraft(null);
  }, []);

  const handleRenameSession = useCallback(
    async (sessionId: string, title: string) => {
      const startTitleVersion =
        sessionTitleVersionRef.current.get(sessionId) ?? 0;
      try {
        const updated = await renameSession(sessionId, title);
        // If an SSE title update (either from this rename or a newer external rename)
        // or a removal arrived while PATCH was in flight, let the newer SSE state win.
        if (
          (sessionTitleVersionRef.current.get(sessionId) ?? 0) ===
          startTitleVersion
        ) {
          sessionTitleVersionRef.current.set(sessionId, startTitleVersion + 1);
          setSessions((prev) => {
            if (!prev.some((s) => s.id === updated.id)) {
              return prev;
            }
            return prev.map((s) =>
              s.id === updated.id ? { ...s, title: updated.title } : s,
            );
          });
        }
        return updated;
      } catch (err) {
        handleControlError(err);
        throw err;
      }
    },
    [handleControlError],
  );

  const refreshSelectedConfigOptions = useCallback(
    async (sessionId: string) => {
      const epoch = ++configFetchEpochRef.current;
      setSessionConfigOptions((prev) =>
        prev && prev.sessionId === sessionId ? prev : null,
      );
      setConfigOptionsLoading(true);
      try {
        const opts = await fetchSessionConfigOptions(sessionId);
        if (
          configFetchEpochRef.current === epoch &&
          selectedSessionIdRef.current === sessionId
        ) {
          setSessionConfigOptions({ sessionId, options: opts });
        }
      } catch (err) {
        if (isAuthOrOriginError(err)) {
          void checkAuth();
        }
        if (
          configFetchEpochRef.current === epoch &&
          selectedSessionIdRef.current === sessionId
        ) {
          setSessionConfigOptions(null);
        }
      } finally {
        if (configFetchEpochRef.current === epoch) {
          setConfigOptionsLoading(false);
        }
      }
    },
    [checkAuth],
  );

  const selectedSessionForConfig =
    sessions.find((s) => s.id === selectedSessionId) ?? null;
  const selectedSessionConfigurable = Boolean(
    selectedSessionForConfig?.capabilities.configureSession,
  );
  const selectedSessionModel = selectedSessionForConfig?.config?.model;
  const selectedSessionControlMode = selectedSessionForConfig?.controlMode;

  useEffect(() => {
    if (!isAuthorized || !selectedSessionId) {
      configFetchEpochRef.current += 1;
      setSessionConfigOptions(null);
      setConfigOptionsLoading(false);
      return;
    }
    void refreshSelectedConfigOptions(selectedSessionId);
  }, [
    isAuthorized,
    selectedSessionId,
    selectedSessionConfigurable,
    selectedSessionModel,
    selectedSessionControlMode,
    refreshSelectedConfigOptions,
  ]);

  const handleUpdateSessionConfig = useCallback(
    async (sessionId: string, patch: UpdateSessionConfigInput) => {
      const startConfigVersion =
        sessionConfigVersionRef.current.get(sessionId) ?? 0;
      try {
        const updated = await updateSessionConfig(sessionId, patch);
        if (
          (sessionConfigVersionRef.current.get(sessionId) ?? 0) ===
          startConfigVersion
        ) {
          sessionConfigVersionRef.current.set(
            sessionId,
            startConfigVersion + 1,
          );
          setSessions((prev) => {
            if (!prev.some((s) => s.id === updated.id)) {
              return prev;
            }
            return prev.map((s) =>
              s.id === updated.id ? { ...s, config: updated.config } : s,
            );
          });
        }
        return updated;
      } catch (err) {
        handleControlError(err);
        throw err;
      }
    },
    [handleControlError],
  );

  const handleInterruptTurn = useCallback(async () => {
    if (!selectedSessionId) {
      return;
    }
    try {
      await interruptSessionTurn(selectedSessionId);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        handleDeadSelectedSession(selectedSessionId);
      } else {
        handleControlError(err);
      }
      throw err;
    }
  }, [selectedSessionId, handleControlError, handleDeadSelectedSession]);

  const handleRespondInteraction = useCallback(
    async (requestId: string, reply: InteractionReply) => {
      if (!selectedSessionId) {
        return;
      }
      try {
        await respondToInteraction(selectedSessionId, requestId, reply);
        setPendingInteractions((prev) =>
          prev.filter((p) => p.requestId !== requestId),
        );
      } catch (err) {
        handleControlError(err);
        throw err;
      }
    },
    [selectedSessionId, handleControlError],
  );

  const handleToggleAwayMode = useCallback(
    async (nextAwayMode: boolean) => {
      setAwayToggling(true);
      try {
        const updated = await updatePodiumSettings(nextAwayMode);
        applyPodiumSettings(updated);
      } catch (err) {
        handleControlError(err);
        throw err;
      } finally {
        setAwayToggling(false);
      }
    },
    [applyPodiumSettings, handleControlError],
  );

  const handleInstallClaudeHook = useCallback(async () => {
    try {
      const updated = await installClaudeHook();
      applyPodiumSettings(updated);
    } catch (err) {
      handleControlError(err);
      throw err;
    }
  }, [applyPodiumSettings, handleControlError]);

  const handleUninstallClaudeHook = useCallback(async () => {
    try {
      const updated = await uninstallClaudeHook();
      applyPodiumSettings(updated);
    } catch (err) {
      handleControlError(err);
      throw err;
    }
  }, [applyPodiumSettings, handleControlError]);

  const handleRefreshEnvironment = useCallback(async () => {
    const epoch = ++envRefreshEpochRef.current;
    const [agentsResult, settingsResult] = await Promise.allSettled([
      fetchAgents({ refresh: true }),
      fetchPodiumSettings(),
    ]);

    // Ignore stale responses if a newer refresh started or the user logged out.
    if (envRefreshEpochRef.current !== epoch) {
      return;
    }

    if (agentsResult.status === "fulfilled") {
      setAgents(agentsResult.value);
    }
    if (settingsResult.status === "fulfilled") {
      applyPodiumSettings(settingsResult.value);
    }

    const errors: unknown[] = [];
    if (agentsResult.status === "rejected") {
      errors.push(agentsResult.reason);
    }
    if (settingsResult.status === "rejected") {
      errors.push(settingsResult.reason);
    }

    if (errors.length > 0) {
      const authError = errors.find((err) => isAuthOrOriginError(err));
      if (authError) {
        void checkAuth();
        throw authError;
      }
      throw errors[0];
    }
  }, [applyPodiumSettings, checkAuth]);

  const dismissBanner = () => {
    setBannerDismissed(true);
    try {
      window.localStorage.setItem(BANNER_DISMISSED_KEY, "1");
    } catch {
      // Ignore storage failures in private browsing.
    }
  };

  if (!authStatus) {
    return (
      <div className="flex h-full items-center justify-center bg-slate-50 text-xs text-slate-500 dark:bg-slate-950 dark:text-slate-400">
        Connecting to Agent Maestro...
      </div>
    );
  }

  if (!isAuthorized) {
    return (
      <LoginScreen
        adminKeyConfigured={authStatus.adminKeyConfigured}
        theme={theme}
        onCycleTheme={cycleTheme}
        onAuthenticated={() => {
          void checkAuth();
        }}
      />
    );
  }

  const selectedSession =
    sessions.find((s) => s.id === selectedSessionId) ?? null;

  const showKeylessBanner =
    !authStatus.authRequired &&
    !authStatus.adminKeyConfigured &&
    !bannerDismissed;

  return (
    <div className="flex h-full flex-col">
      {showKeylessBanner && (
        <div className="flex items-center justify-between gap-2 border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/60 dark:text-amber-200">
          <div className="flex items-center gap-2">
            <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
            <span>
              No Admin API Key is set. Fine for localhost or a Private Dev
              Tunnel — set an Admin API Key in VS Code before exposing a Public
              Dev Tunnel.
            </span>
          </div>
          <button
            type="button"
            onClick={dismissBanner}
            aria-label="Dismiss notice"
            className="rounded p-0.5 hover:bg-amber-200/60 dark:hover:bg-amber-900/60"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div
          className={`h-full w-full md:flex md:w-auto ${
            selectedSessionId || isCreatingChat ? "hidden md:flex" : "flex"
          }`}
        >
          <SessionSidebar
            sessions={sessions}
            agents={agents}
            selectedSessionId={selectedSessionId}
            isCreatingChat={isCreatingChat}
            selectedAgent={selectedSidebarAgent}
            onSelectAgentFilter={setSelectedSidebarAgent}
            onStartNewChat={handleStartNewChat}
            connectionState={globalConn}
            loading={sessionsLoading}
            canLogout={authStatus.authRequired && authStatus.authenticated}
            podiumSettings={podiumSettings}
            awayToggling={awayToggling}
            theme={theme}
            onSelectSession={handleSelectSession}
            onRenameSession={handleRenameSession}
            onRefresh={() => {
              void loadInitialData();
            }}
            onLogout={() => {
              void handleLogout();
            }}
            onToggleAwayMode={handleToggleAwayMode}
            onOpenRemoteApprovalModal={() => {
              setRemoteModalReturnFocusSelector(undefined);
              setRemoteModalOpen(true);
            }}
            onOpenDoctorModal={() => setDoctorModalOpen(true)}
            onCycleTheme={cycleTheme}
          />
        </div>

        <div
          className={`h-full min-w-0 flex-1 ${
            selectedSessionId || isCreatingChat ? "flex" : "hidden md:flex"
          }`}
        >
          {isCreatingChat ? (
            <NewChatPane
              agents={agents}
              selectedSidebarAgent={selectedSidebarAgent}
              workspaces={workspaces}
              workspacesLoading={workspacesLoading}
              configOptionsByAgent={agentConfigOptions}
              configLoadingAgent={agentConfigLoading}
              restoredDraft={restoredDraft}
              onRequestAgentConfig={requestAgentConfigOptions}
              onCreateSession={handleCreateSession}
              onBackMobile={handleBackMobile}
              onOpenDoctorModal={() => setDoctorModalOpen(true)}
              onAuthError={(err) => {
                if (isAuthOrOriginError(err)) {
                  void checkAuth();
                }
              }}
            />
          ) : (
            <TranscriptPane
              session={selectedSession}
              configOptions={
                sessionConfigOptions?.sessionId === selectedSessionId
                  ? sessionConfigOptions.options
                  : null
              }
              configOptionsLoading={configOptionsLoading}
              events={events}
              optimisticUserText={
                optimisticUserMessage?.sessionId === selectedSessionId
                  ? optimisticUserMessage.text
                  : null
              }
              pendingInteractions={pendingInteractions}
              loading={eventsLoading}
              connectionState={selectedSessionId ? sessionConn : globalConn}
              globalConnectionState={globalConn}
              podiumSettings={podiumSettings}
              resolvedTheme={resolvedTheme}
              onStartNewChat={handleStartNewChat}
              onRestoreOptimisticToDraft={handleRestoreOptimisticToDraft}
              onBackMobile={handleBackMobile}
              forking={
                selectedSessionId !== null &&
                forkingSessionId === selectedSessionId
              }
              forkDisabled={forkingSessionId !== null}
              onForkSession={handleForkSession}
              onSelectSession={handleSelectSession}
              initialComposerDraft={
                pendingComposerDraft?.sessionId === selectedSessionId
                  ? pendingComposerDraft.text
                  : undefined
              }
              onInitialComposerDraftConsumed={handleClearPendingComposerDraft}
              onRenameSession={handleRenameSession}
              onUpdateSessionConfig={handleUpdateSessionConfig}
              onRefreshSession={handleRefreshSelectedSession}
              onSendMessage={handleSendMessage}
              onInterruptTurn={handleInterruptTurn}
              onRespondInteraction={handleRespondInteraction}
              onToggleAwayMode={handleToggleAwayMode}
              onOpenRemoteApprovalModal={() => {
                setRemoteModalReturnFocusSelector(undefined);
                setRemoteModalOpen(true);
              }}
            />
          )}
        </div>
      </div>

      <DoctorModal
        open={doctorModalOpen}
        agents={agents}
        podiumSettings={podiumSettings}
        onClose={() => setDoctorModalOpen(false)}
        onRefresh={handleRefreshEnvironment}
        onOpenRemoteApprovalModal={() => {
          setRemoteModalReturnFocusSelector("[data-doctor-trigger]");
          setRemoteModalOpen(true);
        }}
      />

      <RemoteApprovalModal
        open={remoteModalOpen}
        settings={podiumSettings}
        returnFocusSelector={remoteModalReturnFocusSelector}
        onClose={() => {
          setRemoteModalOpen(false);
          setRemoteModalReturnFocusSelector(undefined);
        }}
        onInstallHook={handleInstallClaudeHook}
        onUninstallHook={handleUninstallClaudeHook}
        onToggleAwayMode={handleToggleAwayMode}
      />
    </div>
  );
}
