import {
  Folder,
  LogOut,
  Radio,
  RefreshCw,
  Search,
  Terminal,
} from "lucide-react";
import { useMemo, useState } from "react";

import type { AgentInfo, ConnectionState, UnifiedSession } from "../types";

interface SessionSidebarProps {
  sessions: UnifiedSession[];
  agents: AgentInfo[];
  selectedSessionId: string | null;
  connectionState: ConnectionState;
  loading: boolean;
  canLogout: boolean;
  onSelectSession: (sessionId: string) => void;
  onRefresh: () => void;
  onLogout: () => void;
}

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) {
    return "";
  }
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) {
    return "just now";
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return `${diffMin}m ago`;
  }
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) {
    return `${diffHr}h ago`;
  }
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) {
    return `${diffDay}d ago`;
  }
  return new Date(ts).toLocaleDateString();
}

function shortWorkspace(cwd: string): string {
  if (!cwd) {
    return "";
  }
  const cleaned = cwd.replace(/[/\\]+$/, "");
  const parts = cleaned.split(/[/\\]/);
  return parts.length >= 2
    ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}`
    : cleaned;
}

export function SessionSidebar({
  sessions,
  agents,
  selectedSessionId,
  connectionState,
  loading,
  canLogout,
  onSelectSession,
  onRefresh,
  onLogout,
}: SessionSidebarProps) {
  const [query, setQuery] = useState("");

  const filtered = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) {
      return sessions;
    }
    return sessions.filter(
      (s) =>
        s.title.toLowerCase().includes(trimmed) ||
        s.cwd.toLowerCase().includes(trimmed) ||
        s.source.toLowerCase().includes(trimmed) ||
        s.agentId.toLowerCase().includes(trimmed),
    );
  }, [sessions, query]);

  const warnings = useMemo(() => agents.flatMap((a) => a.warnings), [agents]);

  return (
    <aside className="flex h-full w-full flex-col border-zinc-200 bg-white md:w-80 md:shrink-0 md:border-r dark:border-zinc-800 dark:bg-zinc-900">
      <header className="flex items-center justify-between border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900">
            <Radio className="h-4 w-4" />
          </div>
          <div>
            <h1 className="text-sm font-semibold leading-tight">Podium</h1>
            <div className="flex items-center gap-1.5 text-[11px] text-zinc-500 dark:text-zinc-400">
              <span
                className={`inline-block h-1.5 w-1.5 rounded-full ${
                  connectionState === "connected"
                    ? "bg-emerald-500"
                    : connectionState === "reconnecting"
                      ? "animate-pulse bg-amber-500"
                      : "bg-zinc-400"
                }`}
              />
              <span>
                {connectionState === "connected"
                  ? "Live"
                  : connectionState === "reconnecting"
                    ? "Reconnecting..."
                    : "Offline"}
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onRefresh}
            title="Refresh sessions"
            aria-label="Refresh sessions"
            className="rounded-lg p-2 text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
          </button>
          {canLogout && (
            <button
              type="button"
              onClick={onLogout}
              title="Sign out"
              aria-label="Sign out"
              className="rounded-lg p-2 text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
            >
              <LogOut className="h-4 w-4" />
            </button>
          )}
        </div>
      </header>

      <div className="border-b border-zinc-200 px-3 py-2.5 dark:border-zinc-800">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter sessions..."
            className="w-full rounded-lg border border-zinc-200 bg-zinc-50 py-1.5 pr-3 pl-8 text-xs outline-none transition focus:border-zinc-400 focus:bg-white dark:border-zinc-700 dark:bg-zinc-950 dark:focus:border-zinc-500"
          />
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-2">
        {warnings.length > 0 && sessions.length === 0 && (
          <div className="mb-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300">
            {warnings.map((w) => (
              <p key={w}>{w}</p>
            ))}
          </div>
        )}

        {filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center px-4 py-12 text-center text-xs text-zinc-500 dark:text-zinc-400">
            <Terminal className="mb-2 h-6 w-6 opacity-40" />
            <p className="font-medium text-zinc-700 dark:text-zinc-300">
              {loading
                ? "Scanning local sessions..."
                : query.trim()
                  ? "No matching sessions"
                  : "No sessions discovered yet"}
            </p>
            {!loading && !query.trim() && (
              <p className="mt-1 leading-relaxed">
                Start a conversation in Codex Desktop or Codex CLI — it will
                appear here automatically.
              </p>
            )}
          </div>
        ) : (
          <ul className="space-y-1">
            {filtered.map((session) => {
              const isSelected = session.id === selectedSessionId;
              const isWaiting =
                session.status === "waiting_approval" ||
                session.status === "waiting_question" ||
                (session.pendingInteractions?.length ?? 0) > 0;
              const isRunning = session.status === "running";
              return (
                <li key={session.id}>
                  <button
                    type="button"
                    onClick={() => onSelectSession(session.id)}
                    className={`w-full rounded-xl px-3 py-2.5 text-left transition ${
                      isSelected
                        ? "bg-zinc-900 text-white shadow-xs dark:bg-zinc-100 dark:text-zinc-900"
                        : "hover:bg-zinc-100 dark:hover:bg-zinc-800/70"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="line-clamp-2 text-[13px] font-medium leading-snug">
                        {session.title}
                      </span>
                      {isWaiting ? (
                        <span
                          title={
                            session.status === "waiting_question"
                              ? "Waiting for input"
                              : "Waiting for approval"
                          }
                          className="mt-1 h-2 w-2 shrink-0 animate-pulse rounded-full bg-amber-400"
                        />
                      ) : isRunning ? (
                        <span
                          title="Running"
                          className="mt-1 h-2 w-2 shrink-0 animate-pulse rounded-full bg-emerald-400"
                        />
                      ) : null}
                    </div>

                    <div
                      className={`mt-1.5 flex items-center justify-between gap-2 text-[11px] ${
                        isSelected
                          ? "text-zinc-300 dark:text-zinc-600"
                          : "text-zinc-500 dark:text-zinc-400"
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-1 truncate">
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide ${
                            isSelected
                              ? "bg-white/15 text-white dark:bg-zinc-900/15 dark:text-zinc-900"
                              : "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                          }`}
                        >
                          {session.agentId} · {session.source}
                        </span>
                        {session.cwd && (
                          <span className="flex min-w-0 items-center gap-0.5 truncate">
                            <Folder className="h-3 w-3 shrink-0 opacity-70" />
                            <span className="truncate">
                              {shortWorkspace(session.cwd)}
                            </span>
                          </span>
                        )}
                      </span>
                      <span className="shrink-0">
                        {formatRelativeTime(session.updatedAt)}
                      </span>
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </aside>
  );
}
