import { ShieldAlert, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  ApiError,
  fetchAgents,
  fetchAuthStatus,
  fetchSessionEvents,
  fetchSessions,
  getGlobalEventsUrl,
  getSessionEventsStreamUrl,
  logoutSession,
} from "./api";
import { LoginScreen } from "./components/LoginScreen";
import { SessionSidebar } from "./components/SessionSidebar";
import { TranscriptPane } from "./components/TranscriptPane";
import type {
  AgentInfo,
  AuthStatus,
  ConnectionState,
  SessionDelta,
  UnifiedEvent,
  UnifiedSession,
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

export function App() {
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [sessions, setSessions] = useState<UnifiedSession[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    () => readSelectedSessionFromUrl(),
  );
  const [events, setEvents] = useState<UnifiedEvent[]>([]);
  const [eventsLoading, setEventsLoading] = useState(false);
  const [globalConn, setGlobalConn] = useState<ConnectionState>("offline");
  const [sessionConn, setSessionConn] = useState<ConnectionState>("offline");
  const [bannerDismissed, setBannerDismissed] = useState(() => {
    try {
      return window.localStorage.getItem(BANNER_DISMISSED_KEY) === "1";
    } catch {
      return false;
    }
  });

  const highestSeqRef = useRef(0);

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

  const loadInitialData = useCallback(async () => {
    setSessionsLoading(true);
    try {
      const [agentList, sessionList] = await Promise.all([
        fetchAgents(),
        fetchSessions(50),
      ]);
      setAgents(agentList);
      setSessions(sessionList);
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
  }, [checkAuth]);

  // Initial fetch + global SSE stream for session list updates.
  useEffect(() => {
    if (!isAuthorized) {
      setGlobalConn("offline");
      return;
    }

    void loadInitialData();

    let closed = false;
    let source: EventSource | null = null;
    let reconnectTimer: number | undefined;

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
        }
      };

      const handleDelta = (raw: MessageEvent) => {
        try {
          const delta = JSON.parse(raw.data) as SessionDelta;
          setSessions((prev) => mergeSessionList(prev, delta));
        } catch {
          // Ignore malformed SSE payload.
        }
      };

      source.addEventListener("session_upsert", handleDelta as EventListener);
      source.addEventListener("session_removed", handleDelta as EventListener);

      source.onerror = () => {
        if (closed) {
          return;
        }
        setGlobalConn("reconnecting");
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
  }, [isAuthorized, loadInitialData, checkAuth]);

  // Per-session SSE stream with automatic reconnect from highest received seq.
  useEffect(() => {
    if (!isAuthorized || !selectedSessionId) {
      setEvents([]);
      highestSeqRef.current = 0;
      setSessionConn("offline");
      return;
    }

    let closed = false;
    let source: EventSource | null = null;
    let reconnectTimer: number | undefined;

    setEvents([]);
    highestSeqRef.current = 0;
    setEventsLoading(true);
    setSessionConn("reconnecting");

    const openStream = (afterSeq: number) => {
      if (closed) {
        return;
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
                s.id === selectedSessionId ? { ...s, status: ev.status } : s,
              ),
            );
          }
        } catch {
          // Ignore malformed event.
        }
      });

      source.addEventListener("reset", () => {
        if (closed) {
          return;
        }
        highestSeqRef.current = 0;
        setEvents([]);
        void fetchSessionEvents(selectedSessionId, 0).then((fresh) => {
          if (closed) {
            return;
          }
          setEvents(fresh);
          highestSeqRef.current =
            fresh.length > 0 ? fresh[fresh.length - 1].seq : 0;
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
          openStream(highestSeqRef.current);
        }, 2000);
      };
    };

    openStream(0);

    return () => {
      closed = true;
      if (reconnectTimer !== undefined) {
        window.clearTimeout(reconnectTimer);
      }
      source?.close();
    };
  }, [isAuthorized, selectedSessionId]);

  const handleSelectSession = (sessionId: string) => {
    setSelectedSessionId(sessionId);
    writeSelectedSessionToUrl(sessionId);
  };

  const handleBackMobile = () => {
    setSelectedSessionId(null);
    writeSelectedSessionToUrl(null);
  };

  const handleLogout = async () => {
    await logoutSession().catch(() => undefined);
    setSelectedSessionId(null);
    writeSelectedSessionToUrl(null);
    setSessions([]);
    setEvents([]);
    await checkAuth();
  };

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
      <div className="flex h-full items-center justify-center text-xs text-zinc-500">
        Connecting to Agent Maestro...
      </div>
    );
  }

  if (!isAuthorized) {
    return (
      <LoginScreen
        adminKeyConfigured={authStatus.adminKeyConfigured}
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
            onSelectSession={handleSelectSession}
            onRefresh={() => {
              void loadInitialData();
            }}
            onLogout={() => {
              void handleLogout();
            }}
          />
        </div>

        <div
          className={`h-full min-w-0 flex-1 ${
            selectedSessionId ? "flex" : "hidden md:flex"
          }`}
        >
          <TranscriptPane
            session={selectedSession}
            events={events}
            loading={eventsLoading}
            connectionState={selectedSessionId ? sessionConn : globalConn}
            onBackMobile={handleBackMobile}
          />
        </div>
      </div>
    </div>
  );
}
