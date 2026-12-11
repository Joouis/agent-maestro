import { ShieldAlert, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  ApiError,
  fetchAgents,
  fetchAuthStatus,
  fetchPodiumSettings,
  fetchSession,
  fetchSessionConfigOptions,
  fetchSessionEvents,
  fetchSessions,
  getGlobalEventsUrl,
  getSessionEventsStreamUrl,
  installClaudeHook,
  interruptSessionTurn,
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
import { RemoteApprovalModal } from "./components/RemoteApprovalModal";
import { SessionSidebar } from "./components/SessionSidebar";
import { TranscriptPane } from "./components/TranscriptPane";
import { useTheme } from "./theme";
import type {
  AgentInfo,
  AuthStatus,
  ConnectionState,
  InteractionReply,
  InteractionResolution,
  PendingInteraction,
  PodiumSettings,
  SendMessageMode,
  SessionConfigOptions,
  SessionDelta,
  UnifiedEvent,
  UnifiedSession,
  UpdateSessionConfigInput,
} from "./types";

const BANNER_DISMISSED_KEY = "podium.keylessBannerDismissed";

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
  const { theme, cycleTheme } = useTheme();
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [sessions, setSessions] = useState<UnifiedSession[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    () => readSelectedSessionFromUrl(),
  );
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
      // newer title or config delivered by SSE or a completed PATCH while
      // `loadInitialData` was in flight.
      setSessions((prev) => {
        const prevById = new Map(prev.map((s) => [s.id, s]));
        return sessionList.map((s) => {
          const prevSession = prevById.get(s.id);
          const startedVer = startTitleVersions.get(s.id) ?? 0;
          const currentVer = sessionTitleVersionRef.current.get(s.id) ?? 0;
          const startedCfgVer = startConfigVersions.get(s.id) ?? 0;
          const currentCfgVer = sessionConfigVersionRef.current.get(s.id) ?? 0;
          if (!prevSession) {
            return s;
          }
          const preserveTitle = currentVer > startedVer;
          const preserveConfig = currentCfgVer > startedCfgVer;
          if (preserveTitle || preserveConfig) {
            return {
              ...s,
              ...(preserveTitle ? { title: prevSession.title } : {}),
              ...(preserveConfig ? { config: prevSession.config } : {}),
            };
          }
          return s;
        });
      });
      const currentSelected = selectedSessionIdRef.current;
      if (
        currentSelected &&
        !sessionList.some((s) => s.id === currentSelected)
      ) {
        try {
          const fetched = await fetchSession(currentSelected);
          if (selectedSessionIdRef.current === currentSelected) {
            setSessions((prev) =>
              mergeSessionList(prev, {
                type: "session_upsert",
                sessionId: fetched.id,
                session: fetched,
              }),
            );
          }
        } catch (err) {
          if (
            err instanceof ApiError &&
            err.status === 404 &&
            selectedSessionIdRef.current === currentSelected
          ) {
            selectedSessionIdRef.current = null;
            setSelectedSessionId(null);
            writeSelectedSessionToUrl(null);
          }
        }
      }
    } catch (err) {
      if (
        err instanceof ApiError &&
        (err.status === 401 || err.status === 403)
      ) {
        void checkAuth();
      }
    } finally {
      setSessionsLoading(false);
    }
  }, [checkAuth, applyPodiumSettings]);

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
          } else if (delta.type === "session_removed") {
            sessionTitleVersionRef.current.set(
              delta.sessionId,
              (sessionTitleVersionRef.current.get(delta.sessionId) ?? 0) + 1,
            );
            sessionConfigVersionRef.current.set(
              delta.sessionId,
              (sessionConfigVersionRef.current.get(delta.sessionId) ?? 0) + 1,
            );
          }
          setSessions((prev) => mergeSessionList(prev, delta));
          if (
            delta.type === "session_removed" &&
            delta.sessionId === selectedSessionIdRef.current
          ) {
            selectedSessionIdRef.current = null;
            setSelectedSessionId(null);
            writeSelectedSessionToUrl(null);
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
  }, [isAuthorized, loadInitialData, checkAuth, applyPodiumSettings]);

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
        if (
          err instanceof ApiError &&
          (err.status === 401 || err.status === 403)
        ) {
          void checkAuth();
        } else if (
          err instanceof ApiError &&
          err.status === 404 &&
          selectedSessionIdRef.current === selectedSessionId
        ) {
          selectedSessionIdRef.current = null;
          setSelectedSessionId(null);
          writeSelectedSessionToUrl(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isAuthorized, selectedSessionId, checkAuth]);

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
          if (ev.type === "turn_status") {
            setSessions((prev) =>
              prev.map((s) =>
                s.id === selectedSessionId && s.controlMode === "discovered"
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
            if (
              err instanceof ApiError &&
              (err.status === 401 || err.status === 403)
            ) {
              void checkAuth();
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
  }, [isAuthorized, selectedSessionId, checkAuth]);

  const handleSelectSession = (sessionId: string) => {
    if (sessionId !== selectedSessionId) {
      setSessionConfigOptions(null);
    }
    setSelectedSessionId(sessionId);
    writeSelectedSessionToUrl(sessionId);
  };

  const handleBackMobile = () => {
    setSessionConfigOptions(null);
    setSelectedSessionId(null);
    writeSelectedSessionToUrl(null);
  };

  const handleLogout = async () => {
    envRefreshEpochRef.current += 1;
    configFetchEpochRef.current += 1;
    await logoutSession().catch(() => undefined);
    setDoctorModalOpen(false);
    setRemoteModalOpen(false);
    setRemoteModalReturnFocusSelector(undefined);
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
      if (
        err instanceof ApiError &&
        (err.status === 401 || err.status === 403)
      ) {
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
      handleControlError(err);
      throw err;
    }
  }, [selectedSessionId, handleControlError]);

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
        if (
          err instanceof ApiError &&
          (err.status === 401 || err.status === 403)
        ) {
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
      handleControlError(err);
      throw err;
    }
  }, [selectedSessionId, handleControlError]);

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
      const authError = errors.find(
        (err) =>
          err instanceof ApiError && (err.status === 401 || err.status === 403),
      );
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
            selectedSessionId ? "hidden md:flex" : "flex"
          }`}
        >
          <SessionSidebar
            sessions={sessions}
            agents={agents}
            selectedSessionId={selectedSessionId}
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
            selectedSessionId ? "flex" : "hidden md:flex"
          }`}
        >
          <TranscriptPane
            session={selectedSession}
            configOptions={
              sessionConfigOptions?.sessionId === selectedSessionId
                ? sessionConfigOptions.options
                : null
            }
            configOptionsLoading={configOptionsLoading}
            events={events}
            pendingInteractions={pendingInteractions}
            loading={eventsLoading}
            connectionState={selectedSessionId ? sessionConn : globalConn}
            globalConnectionState={globalConn}
            podiumSettings={podiumSettings}
            onBackMobile={handleBackMobile}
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
