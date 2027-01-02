import {
  Activity,
  AlertCircle,
  AlertTriangle,
  ArrowUp,
  Bell,
  BellOff,
  Bot,
  Check,
  ChevronRight,
  Ellipsis,
  Filter,
  FolderClosed,
  History,
  Layers,
  ListChecks,
  Loader2,
  LogOut,
  MessageCircleQuestion,
  Pin,
  PinOff,
  RefreshCw,
  Search,
  Server,
  Settings2,
  ShieldCheck,
  SquarePen,
  Terminal,
  X,
} from "lucide-react";
import {
  type ReactNode,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  AGENT_DISPLAY,
  AGENT_ORDER,
  formatAgentSourceBadge,
  hasDoctorWarnings,
  isProgrammaticSource,
} from "../agentMeta";
import { THEME_META, type ThemePreference } from "../theme";
import {
  type AgentId,
  type AgentInfo,
  type ConnectionState,
  type EndpointPublicView,
  MAX_SESSION_TITLE_LENGTH,
  type PodiumSettings,
  type UnifiedSession,
  getSessionEndpointId,
  isConfirmedSubagentSession,
  isRemoteSession,
  normalizeSessionTitle,
} from "../types";
import {
  isEndpointActionRequired,
  isEndpointOffline,
} from "../utils/endpointHealth";
import type { NotificationBellStatus } from "../utils/notifications";
import {
  formatCappedCount,
  formatRuntimeActivityBreakdown,
} from "./ActivityDrawer";
import { BrandIcon } from "./BrandIcon";
import {
  type ResolvedSessionOwner,
  type SessionActionMenuModel,
  SessionActionMenuSurface,
  getSessionDeleteActionState,
  getSessionForkDisabledReason,
  getSessionHostStatus,
  hasAnySessionMenuAction,
} from "./SessionActionMenu";
import {
  type PendingTarget,
  type SessionGroup,
  type SessionView,
  activityGroups,
  pendingTargets,
  projectGroups,
  useProjectRoots,
  useUnreadResults,
  waiting,
} from "./sessionViews";
import { useAutoHideScrollbar } from "./useAutoHideScrollbar";
import { useNarrowLayout } from "./useNarrowLayout";
import { type SessionPins, sidebarEligible } from "./useSessionPins";

interface SessionSidebarProps {
  draftIds?: ReadonlySet<string>;
  pins?: SessionPins;
  streamObserver?: React.MutableRefObject<
    ((row: UnifiedSession) => void) | null
  >;
  retired?: (id: string) => boolean;
  onPendingChange?: (targets: PendingTarget[]) => void;
  onNextPending?: () => void;

  sessions: UnifiedSession[];
  agents: AgentInfo[];
  endpoints?: EndpointPublicView[];
  selectedEndpointFilter?: string;
  onSelectEndpointFilter?: (endpointId: string) => void;
  selectedSessionId: string | null;
  /** Session whose parent transcript is currently viewed (null when creating chat or viewing a child transcript). */
  viewedSessionId?: string | null;
  showSubagents?: boolean;
  onToggleShowSubagents?: () => void;
  activeChildSessionId?: string | null;
  onSelectSubagentSession?: (session: UnifiedSession) => void;
  isCreatingChat?: boolean;
  selectedAgent?: AgentId | "all";
  onSelectAgentFilter?: (agent: AgentId | "all") => void;
  onStartNewChat?: () => void;
  connectionState: ConnectionState;
  loading: boolean;
  canLogout: boolean;
  podiumSettings: PodiumSettings | null;
  awayToggling: boolean;
  fleetAwayEnabled?: boolean;
  theme: ThemePreference;
  onSelectSession: (sessionId: string) => void;
  onRenameSession?: (
    sessionId: string,
    title: string,
  ) => Promise<UnifiedSession>;
  onForkSession?: (session: UnifiedSession) => void;
  onDeleteSession?: (session: UnifiedSession) => void;
  forkingSessionId?: string | null;
  forkInFlight?: boolean;
  resolveOwner?: (sessionId: string) => ResolvedSessionOwner;
  onRefresh: () => void;
  onLogout: () => void;
  onToggleAwayMode: (awayMode: boolean) => Promise<void>;
  onOpenRemoteApprovalModal: () => void;
  onOpenDoctorModal: () => void;
  updateAvailable?: boolean;
  onOpenEndpointsModal?: () => void;
  onOpenNotificationsModal?: () => void;
  notificationBellStatus?: NotificationBellStatus;
  onCycleTheme: () => void;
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

const PULL_THRESHOLD = 72;

function SessionList({
  children,
  loading,
  onRefresh,
}: {
  children: ReactNode;
  loading: boolean;
  onRefresh: () => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const showScrollbar = useAutoHideScrollbar();
  const [pull, setPull] = useState<number | "released">(0);
  const refresh = useEffectEvent(onRefresh);
  useEffect(() => {
    const el = list.current!;
    if (loading) return;
    setPull(0);
    let start: Touch | undefined;
    let distance = 0;
    const cancel = () => {
      el.removeEventListener("touchmove", move);
      start = undefined;
      distance = 0;
      setPull(0);
    };
    const move = (event: TouchEvent) => {
      if (
        !start ||
        !event.cancelable ||
        event.touches.length !== 1 ||
        el.scrollTop > 0
      )
        return cancel();
      const touch = event.touches[0];
      const dy = touch.clientY - start.clientY;
      const dx = Math.abs(touch.clientX - start.clientX);
      if (!distance && Math.max(Math.abs(dy), dx) < 6) return;
      if (dy <= dx) return cancel();
      event.preventDefault();
      distance = dy;
      setPull(dy);
    };
    const begin = (event: TouchEvent) => {
      if (
        event.touches.length !== 1 ||
        el.scrollTop > 0 ||
        !window.matchMedia("(width < 48rem)").matches ||
        (event.target instanceof Element &&
          event.target.closest("input,textarea,select,[contenteditable]"))
      )
        return cancel();
      start = event.touches[0];
      // Only intercept a potential pull at the top. Ordinary list scrolling stays native.
      el.addEventListener("touchmove", move, { passive: false });
    };
    const end = (event: TouchEvent) => {
      const release = event.changedTouches[0];
      const trigger =
        start &&
        release &&
        distance >= PULL_THRESHOLD &&
        release.clientY - start.clientY >= PULL_THRESHOLD &&
        el.scrollTop <= 0;
      cancel();
      if (trigger) {
        setPull("released");
        refresh();
      }
    };
    el.addEventListener("touchstart", begin, { passive: true });
    el.addEventListener("touchend", end);
    el.addEventListener("touchcancel", cancel);
    return () => {
      el.removeEventListener("touchmove", move);
      el.removeEventListener("touchstart", begin);
      el.removeEventListener("touchend", end);
      el.removeEventListener("touchcancel", cancel);
    };
  }, [loading]);

  const refreshing = loading && pull === "released";
  const distance = !loading && typeof pull === "number" ? pull : 0;
  const armed = distance >= PULL_THRESHOLD;
  // Follow the finger at first, then taper off without a hard stop at the threshold.
  const offset = refreshing ? 36 : 112 * (1 - Math.exp(-distance / 140));
  const settle = distance
    ? ""
    : "max-md:motion-safe:transition-transform max-md:motion-safe:duration-300 max-md:motion-safe:ease-out";
  return (
    <div className="relative min-h-0 flex-1 overflow-hidden">
      <div
        ref={list}
        role="region"
        aria-label="Session list"
        onScroll={(event) => showScrollbar(event.currentTarget)}
        className={`h-full overflow-x-hidden overflow-y-auto p-2 max-md:overscroll-y-none md:scrollbar-auto-hide ${settle}`}
        style={{ transform: `translateY(${offset}px)` }}
      >
        {children}
      </div>
      <div
        role="status"
        className={`pointer-events-none absolute inset-x-0 top-0 flex -translate-y-1/2 justify-center gap-1.5 md:hidden ${settle}`}
        style={{ transform: `translateY(${offset / 2}px)` }}
      >
        <span className="sr-only">
          {refreshing
            ? "Refreshing sessions"
            : armed
              ? "Release to refresh"
              : distance
                ? "Pull to refresh"
                : ""}
        </span>
        {[0, 1, 2].map((i) => (
          <span
            key={i}
            aria-hidden="true"
            className={`size-1.5 rounded-full transition-colors ${armed || refreshing ? "bg-indigo-500 dark:bg-indigo-400" : "bg-slate-400 dark:bg-slate-500"} ${refreshing ? "motion-safe:animate-pulse" : ""}`}
            style={{
              opacity: refreshing ? 1 : Math.min(1, distance / PULL_THRESHOLD),
              animationDuration: "800ms",
              animationDelay: `${i * 120}ms`,
            }}
          />
        ))}
      </div>
    </div>
  );
}

export function SessionSidebar({
  sessions: allSessions,
  draftIds,
  pins,
  retired,
  streamObserver,
  onNextPending,
  onPendingChange,
  agents,
  endpoints = [],
  selectedEndpointFilter: controlledEndpointFilter,
  onSelectEndpointFilter,
  selectedSessionId,
  viewedSessionId,
  showSubagents = false,
  onToggleShowSubagents,
  activeChildSessionId = null,
  onSelectSubagentSession,
  isCreatingChat = false,
  selectedAgent: controlledSelectedAgent,
  onSelectAgentFilter,
  onStartNewChat,
  connectionState,
  loading,
  canLogout,
  podiumSettings,
  awayToggling,
  fleetAwayEnabled = false,
  theme,
  onSelectSession,
  onRenameSession,
  onForkSession,
  onDeleteSession,
  forkingSessionId,
  forkInFlight = false,
  resolveOwner,
  onRefresh,
  onLogout,
  onToggleAwayMode,
  onOpenRemoteApprovalModal,
  onOpenDoctorModal,
  updateAvailable = false,
  onOpenEndpointsModal,
  onOpenNotificationsModal,
  notificationBellStatus = "off",
  onCycleTheme,
}: SessionSidebarProps) {
  const { sessions, subagentsByParent } = useMemo(() => {
    // Older peers can repeat IDs. Keep the first (newest) row per full ID
    // before changing filters so React never reconciles duplicate keys.
    const seen = new Set<string>();
    const parents: UnifiedSession[] = [];
    const childCandidates: UnifiedSession[] = [];
    for (const session of allSessions) {
      if (seen.has(session.id)) continue;
      seen.add(session.id);
      if (isConfirmedSubagentSession(session)) {
        if (showSubagents) {
          childCandidates.push(session);
        }
        continue;
      }
      if (!sidebarEligible(session)) continue;
      parents.push(session);
    }
    const parentIds = new Set(parents.map((p) => p.id));
    const groupedChildren = new Map<string, UnifiedSession[]>();
    if (showSubagents) {
      for (const child of childCandidates) {
        const parentId = child.lineage?.parentSessionId;
        if (!parentId || !parentIds.has(parentId)) continue;
        const bucket = groupedChildren.get(parentId) ?? [];
        bucket.push(child);
        groupedChildren.set(parentId, bucket);
      }
    }
    return { sessions: parents, subagentsByParent: groupedChildren };
  }, [allSessions, showSubagents]);
  const [view, setView] = useState<SessionView>("activity");
  const [searchOpen, setSearchOpen] = useState(false);
  const narrow = useNarrowLayout();
  const canStartChat = agents.some((agent) => agent.capabilities.createSession);
  const userMenu = useRef<HTMLDialogElement>(null);
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const searchButton = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  useEffect(() => {
    if (searchOpen) searchRef.current?.focus();
  }, [searchOpen]);
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const [refresh, setRefresh] = useState(0);
  const refreshSessions = () => {
    setRefresh((v) => v + 1);
    onRefresh();
  };
  const [query, setQuery] = useState("");
  const [showProgrammatic, setShowProgrammatic] = useState(false);
  const [uncontrolledSelectedAgent, setUncontrolledSelectedAgent] = useState<
    AgentId | "all"
  >("all");
  const [uncontrolledEndpointFilter, setUncontrolledEndpointFilter] =
    useState<string>("all");
  const selectedAgent = controlledSelectedAgent ?? uncontrolledSelectedAgent;
  const setSelectedAgent = (next: AgentId | "all") => {
    if (onSelectAgentFilter) {
      onSelectAgentFilter(next);
    } else {
      setUncontrolledSelectedAgent(next);
    }
  };
  const selectedEndpointFilter =
    controlledEndpointFilter ?? uncontrolledEndpointFilter;
  const setSelectedEndpointFilter = (next: string) => {
    if (onSelectEndpointFilter) {
      onSelectEndpointFilter(next);
    } else {
      setUncontrolledEndpointFilter(next);
    }
  };
  const hasProgrammatic =
    sessions.some((s) => isProgrammaticSource(s.source)) ||
    pins?.recent.some((s) => isProgrammaticSource(s.source));
  const [awayError, setAwayError] = useState<string | null>(null);
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [renameSaving, setRenameSaving] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [openRowMenu, setOpenRowMenu] = useState<{
    sessionId: string;
    triggerEl: HTMLElement | null;
    pointX?: number;
    pointY?: number;
  } | null>(null);
  const awaySettingsEpochRef = useRef(0);
  const renameEpochRef = useRef(0);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const restoreFocusSessionIdRef = useRef<string | null>(null);
  const pendingMenuFocusRef = useRef<{
    sessionId: string;
    wasPinned: boolean;
  } | null>(null);
  const mountedRef = useRef(true);
  const themeMeta = THEME_META[theme];
  const ThemeIcon = themeMeta.Icon;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!editingSessionId) {
      const restoreId = restoreFocusSessionIdRef.current;
      if (restoreId) {
        restoreFocusSessionIdRef.current = null;
        const escaped =
          typeof CSS !== "undefined" && typeof CSS.escape === "function"
            ? CSS.escape(restoreId)
            : restoreId.replace(/["\\]/g, "\\$&");
        const trigger = document.querySelector<HTMLElement>(
          `[data-session-actions-trigger="${escaped}"]`,
        );
        // A narrower layout can hide the overflow trigger while the title is being edited.
        trigger?.focus();
        if (!trigger || document.activeElement !== trigger) {
          document
            .querySelector<HTMLElement>(`[data-session-row="${escaped}"]`)
            ?.focus();
        }
      }
      return;
    }
    const input = renameInputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, [editingSessionId]);

  // Clear stale Away Mode errors once settings update via modal, composer, or SSE.
  useEffect(() => {
    awaySettingsEpochRef.current += 1;
    setAwayError(null);
  }, [podiumSettings?.awayMode, podiumSettings?.claudeHook.state]);

  const presentAgents = useMemo(() => {
    const present = new Set<AgentId>();
    for (const s of sessions) {
      present.add(s.agentId);
    }
    return AGENT_ORDER.filter((id) => present.has(id));
  }, [sessions]);

  useEffect(() => {
    if (selectedAgent !== "all" && !presentAgents.includes(selectedAgent)) {
      if (onSelectAgentFilter) {
        onSelectAgentFilter("all");
      } else {
        setUncontrolledSelectedAgent("all");
      }
    }
  }, [presentAgents, selectedAgent, onSelectAgentFilter]);

  const hasEnabledEndpoints = endpoints.some((ep) => ep.enabled);
  const canFleetAway = fleetAwayEnabled && hasEnabledEndpoints;

  // Show Away Mode entry when local Claude is installed, or when Fleet Away is
  // available (authenticated Primary with enabled remote endpoints), or while
  // Away Mode is already ON so users can always turn it off even if peers sleep.
  const claudeInstalled = useMemo(() => {
    const claudeAgent = agents.find((a) => a.id === "claude");
    return Boolean(
      claudeAgent?.installed ||
      claudeAgent?.storageReadable ||
      sessions.some((s) => !isRemoteSession(s) && s.agentId === "claude") ||
      canFleetAway ||
      podiumSettings?.awayMode,
    );
  }, [agents, sessions, canFleetAway, podiumSettings?.awayMode]);

  const enabledEndpoints = useMemo(
    () => endpoints.filter((ep) => ep.enabled),
    [endpoints],
  );
  const actionRequiredEndpoints = useMemo(
    () => enabledEndpoints.filter(isEndpointActionRequired),
    [enabledEndpoints],
  );
  const offlineEndpoints = useMemo(
    () => enabledEndpoints.filter(isEndpointOffline),
    [enabledEndpoints],
  );
  const connectingEndpoints = useMemo(
    () => enabledEndpoints.filter((ep) => ep.status === "connecting"),
    [enabledEndpoints],
  );
  const onlineEndpointCount = useMemo(
    () => enabledEndpoints.filter((ep) => ep.status === "connected").length,
    [enabledEndpoints],
  );
  const selectedEndpointObj = useMemo(
    () =>
      selectedEndpointFilter !== "all" && selectedEndpointFilter !== "local"
        ? enabledEndpoints.find((ep) => ep.id === selectedEndpointFilter)
        : undefined,
    [enabledEndpoints, selectedEndpointFilter],
  );
  const compactSwitcherStatusLabel = useMemo(() => {
    if (selectedEndpointFilter === "local") {
      return "Online";
    }
    if (selectedEndpointObj) {
      if (selectedEndpointObj.status === "connected") return "Online";
      if (selectedEndpointObj.status === "connecting") return "Connecting";
      return isEndpointActionRequired(selectedEndpointObj)
        ? "Needs attention"
        : "Offline";
    }
    if (actionRequiredEndpoints.length > 0) {
      return `${actionRequiredEndpoints.length} needs attention`;
    }
    if (connectingEndpoints.length > 0) {
      return "Connecting";
    }
    if (offlineEndpoints.length > 0) {
      return `${onlineEndpointCount} of ${enabledEndpoints.length} online`;
    }
    return "All online";
  }, [
    selectedEndpointFilter,
    selectedEndpointObj,
    actionRequiredEndpoints.length,
    connectingEndpoints.length,
    offlineEndpoints.length,
    onlineEndpointCount,
    enabledEndpoints.length,
  ]);
  const hasRemoteEndpoints = endpoints.length > 0;

  useEffect(() => {
    if (
      selectedEndpointFilter !== "all" &&
      selectedEndpointFilter !== "local" &&
      !enabledEndpoints.some((ep) => ep.id === selectedEndpointFilter)
    ) {
      if (onSelectEndpointFilter) {
        onSelectEndpointFilter("all");
      } else {
        setUncontrolledEndpointFilter("all");
      }
    }
  }, [enabledEndpoints, selectedEndpointFilter, onSelectEndpointFilter]);

  const matchesScopeAndQuery = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    return (s: UnifiedSession) => {
      if (selectedAgent !== "all" && s.agentId !== selectedAgent) {
        return false;
      }
      if (selectedEndpointFilter !== "all") {
        const epId = getSessionEndpointId(s);
        if (epId !== selectedEndpointFilter) {
          return false;
        }
      }
      if (!trimmed) {
        return true;
      }
      const meta = AGENT_DISPLAY[s.agentId];
      return (
        s.title.toLowerCase().includes(trimmed) ||
        s.cwd.toLowerCase().includes(trimmed) ||
        s.source.toLowerCase().includes(trimmed) ||
        formatAgentSourceBadge(s.agentId, s.source)
          .toLowerCase()
          .includes(trimmed) ||
        s.agentId.toLowerCase().includes(trimmed) ||
        (s.endpointName?.toLowerCase().includes(trimmed) ?? false) ||
        meta.label.toLowerCase().includes(trimmed) ||
        meta.searchAliases.some((alias) => alias.includes(trimmed))
      );
    };
  }, [query, selectedAgent, selectedEndpointFilter]);
  const programmaticCount = useMemo(() => {
    let count = 0;
    for (const s of sessions) {
      if (isProgrammaticSource(s.source) && matchesScopeAndQuery(s)) {
        count += 1;
      }
    }
    return count;
  }, [sessions, matchesScopeAndQuery]);
  const hasHiddenMatchingRecent = useMemo(
    () =>
      !showProgrammatic &&
      Boolean(
        pins?.recent.some(
          (s) => isProgrammaticSource(s.source) && matchesScopeAndQuery(s),
        ),
      ),
    [pins?.recent, showProgrammatic, matchesScopeAndQuery],
  );
  const matches = useMemo(() => {
    return (s: UnifiedSession) =>
      (showProgrammatic || !isProgrammaticSource(s.source)) &&
      matchesScopeAndQuery(s);
  }, [matchesScopeAndQuery, showProgrammatic]);
  const matchesSubagent = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    return (child: UnifiedSession) => {
      if (selectedAgent !== "all" && child.agentId !== selectedAgent) {
        return false;
      }
      if (selectedEndpointFilter !== "all") {
        if (getSessionEndpointId(child) !== selectedEndpointFilter) {
          return false;
        }
      }
      if (!trimmed) return true;
      return (
        matchesScopeAndQuery(child) ||
        (child.lineage?.label?.toLowerCase().includes(trimmed) ?? false)
      );
    };
  }, [query, selectedAgent, selectedEndpointFilter, matchesScopeAndQuery]);
  const visibleChildrenByParent = useMemo(() => {
    const result = new Map<string, UnifiedSession[]>();
    if (!showSubagents) return result;
    const trimmed = query.trim();
    for (const [parentId, children] of subagentsByParent) {
      const parent = sessions.find((s) => s.id === parentId);
      if (!parent) continue;
      if (!showProgrammatic && isProgrammaticSource(parent.source)) continue;
      const parentMatches = matches(parent);
      const matchingChildren = trimmed
        ? children.filter((child) => matchesSubagent(child) || parentMatches)
        : children.filter(matchesSubagent);
      if (matchingChildren.length > 0) {
        result.set(parentId, matchingChildren);
      }
    }
    return result;
  }, [
    showSubagents,
    query,
    subagentsByParent,
    sessions,
    showProgrammatic,
    matches,
    matchesSubagent,
  ]);
  const matched = useMemo(() => {
    return sessions.filter(
      (s) => matches(s) || (showSubagents && visibleChildrenByParent.has(s.id)),
    );
  }, [sessions, matches, showSubagents, visibleChildrenByParent]);
  const totalLoadedSubagents = useMemo(() => {
    let total = 0;
    for (const children of subagentsByParent.values()) {
      total += children.length;
    }
    return total;
  }, [subagentsByParent]);

  const effectiveViewedSessionId =
    viewedSessionId !== undefined
      ? viewedSessionId
      : isCreatingChat
        ? null
        : selectedSessionId;
  const unread = useUnreadResults(
    sessions,
    effectiveViewedSessionId,
    retired,
    streamObserver,
  );
  const projects = useProjectRoots(
    view === "projects",
    sessions,
    endpoints,
    refresh,
  );
  const hasFilters =
    presentAgents.length >= 2 ||
    enabledEndpoints.length > 0 ||
    hasProgrammatic ||
    showProgrammatic ||
    Boolean(onToggleShowSubagents) ||
    showSubagents;
  const targets = useMemo(() => pendingTargets(matched), [matched]);
  useEffect(() => onPendingChange?.(targets), [targets, onPendingChange]);
  const activity = useMemo(
    () => activityGroups(matched, unread),
    [matched, unread],
  );
  const pinned = pins?.byId;
  const recent = pins?.recent.filter(matches) ?? [];
  const groups = useMemo<SessionGroup[]>(() => {
    const priority = view === "activity" ? activity : [];
    const shown = new Set(
      priority.flatMap((group) => group.rows.map((s) => s.id)),
    );
    const remaining = shown.size
      ? matched.filter((s) => !shown.has(s.id))
      : matched;
    const result = [...priority];
    if (pinned?.size) {
      const byId = new Map(remaining.map((s) => [s.id, s]));
      const rows = Array.from(pinned.keys()).flatMap(
        (id) => byId.get(id) ?? [],
      );
      if (rows.length) result.push({ key: "pinned", label: "Pinned", rows });
    }
    const rest = pinned?.size
      ? remaining.filter((s) => !pinned.has(s.id))
      : remaining;
    if (view === "projects") result.push(...projectGroups(rest, projects));
    else if (rest.length)
      result.push({
        key: "all",
        label: result.length ? "Recently updated" : "",
        rows: rest,
      });
    return result;
  }, [view, matched, projects, activity, pinned]);
  const filtered = useMemo(() => groups.flatMap((g) => g.rows), [groups]);
  const toggleGroup = (key: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  useEffect(() => {
    const pending = pendingMenuFocusRef.current;
    if (!pending) return;
    const isNowPinned = Boolean(pinned?.has(pending.sessionId));
    const pinChanged = isNowPinned !== pending.wasPinned;
    const focusOnBody =
      !document.activeElement ||
      document.activeElement === document.body ||
      document.activeElement === document.documentElement;
    if (pinChanged) {
      pendingMenuFocusRef.current = null;
      if (!focusOnBody) return;
      const escaped =
        typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(pending.sessionId)
          : pending.sessionId.replace(/["\\]/g, "\\$&");
      const trigger = document.querySelector<HTMLElement>(
        `[data-session-actions-trigger="${escaped}"]`,
      );
      if (trigger?.isConnected) {
        trigger.focus({ preventScroll: true });
      }
      return;
    }
    // Cancel pending restoration once pin saving finishes without a change or
    // if the user moves focus to another control while saving is in flight.
    if (!pins?.saving) {
      pendingMenuFocusRef.current = null;
    } else if (!focusOnBody) {
      const escaped =
        typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(pending.sessionId)
          : pending.sessionId.replace(/["\\]/g, "\\$&");
      const ownTrigger = document.querySelector<HTMLElement>(
        `[data-session-actions-trigger="${escaped}"]`,
      );
      if (document.activeElement !== ownTrigger) {
        pendingMenuFocusRef.current = null;
      }
    }
  }, [pinned, pins?.saving, groups]);

  useEffect(() => {
    if (!openRowMenu) return;
    if (!filtered.some((s) => s.id === openRowMenu.sessionId)) {
      setOpenRowMenu(null);
    }
  }, [filtered, openRowMenu]);

  useEffect(() => {
    if (!editingSessionId) {
      return;
    }
    const visibleTarget = filtered.find((s) => s.id === editingSessionId);
    // Keep the inline editor mounted while a rename submission is in flight or
    // displaying an explicit submit error (e.g. when a 409 session_busy SSE/refresh
    // flips `renameSession` to false before or after the rejection arrives).
    if (
      !visibleTarget ||
      (!visibleTarget.capabilities.renameSession &&
        !renameSaving &&
        !renameError)
    ) {
      renameEpochRef.current += 1;
      setEditingSessionId(null);
      setRenameSaving(false);
      setRenameError(null);
    }
  }, [filtered, editingSessionId, renameSaving, renameError]);

  const warningAgents = useMemo(
    () => agents.filter((a) => a.installed && a.warnings.length > 0),
    [agents],
  );
  const doctorHasWarnings = useMemo(
    () => hasDoctorWarnings(agents, podiumSettings),
    [agents, podiumSettings],
  );
  const doctorLabel = [
    doctorHasWarnings ? "warnings detected" : "",
    updateAvailable ? "update available" : "",
  ]
    .filter(Boolean)
    .join(", ");
  const installedAgentCount = useMemo(
    () => agents.filter((a) => a.installed).length,
    [agents],
  );
  const showEmptyDoctorCta =
    !loading &&
    sessions.length === 0 &&
    !query.trim() &&
    selectedAgent === "all" &&
    selectedEndpointFilter === "all" &&
    !canStartChat;

  const handleToggleAway = async (nextAwayMode: boolean) => {
    const startEpoch = awaySettingsEpochRef.current;
    setAwayError(null);
    try {
      await onToggleAwayMode(nextAwayMode);
    } catch (err) {
      if (awaySettingsEpochRef.current !== startEpoch) {
        return;
      }
      setAwayError(
        err instanceof Error ? err.message : "Failed to update Away Mode",
      );
    }
  };

  const startRename = (session: UnifiedSession) => {
    renameEpochRef.current += 1;
    setEditingSessionId(session.id);
    setRenameDraft(session.title);
    setRenameSaving(false);
    setRenameError(null);
  };

  const cancelRename = (restoreFocus = true) => {
    if (restoreFocus && editingSessionId) {
      restoreFocusSessionIdRef.current = editingSessionId;
    }
    renameEpochRef.current += 1;
    setEditingSessionId(null);
    setRenameSaving(false);
    setRenameError(null);
  };

  const submitRename = async (session: UnifiedSession) => {
    if (
      renameSaving ||
      !onRenameSession ||
      !session.capabilities.renameSession
    ) {
      return;
    }
    const trimmed = normalizeSessionTitle(renameDraft);
    if (!trimmed) {
      setRenameError("Title cannot be empty");
      return;
    }
    if (trimmed.length > MAX_SESSION_TITLE_LENGTH) {
      setRenameError(
        `Title must be ${MAX_SESSION_TITLE_LENGTH} characters or fewer`,
      );
      return;
    }
    if (trimmed === session.title) {
      cancelRename(true);
      return;
    }
    const epoch = ++renameEpochRef.current;
    setRenameSaving(true);
    setRenameError(null);
    try {
      await onRenameSession(session.id, trimmed);
      if (mountedRef.current && renameEpochRef.current === epoch) {
        restoreFocusSessionIdRef.current = session.id;
        setEditingSessionId(null);
      }
    } catch (err) {
      if (mountedRef.current && renameEpochRef.current === epoch) {
        setRenameError(
          err instanceof Error ? err.message : "Failed to rename session",
        );
      }
    } finally {
      if (mountedRef.current && renameEpochRef.current === epoch) {
        setRenameSaving(false);
      }
    }
  };

  const buildRowMenuModel = (
    session: UnifiedSession,
  ): SessionActionMenuModel => {
    const owner = resolveOwner?.(session.id);
    const hostStatus = getSessionHostStatus(owner, connectionState);
    const hostBlocked = Boolean(hostStatus);
    const isPinned = pinned?.has(session.id);
    const showPin = Boolean(
      pins?.enabled && (isPinned || pins.canPin(session) || hostBlocked),
    );
    const canRename = Boolean(
      onRenameSession && session.capabilities.renameSession,
    );
    const canFork = Boolean(onForkSession && session.capabilities.forkSession);
    const forkState = getSessionForkDisabledReason({
      sessionId: session.id,
      forkingSessionId,
      forkDisabled: forkInFlight,
      hostBlocked,
    });
    const deleteState = getSessionDeleteActionState(
      session,
      owner,
      connectionState,
    );
    return {
      session,
      ownerName: owner?.ownerName,
      hostStatus,
      canRename,
      renameDisabled: hostBlocked,
      onRename: canRename ? () => startRename(session) : undefined,
      showPin,
      isPinned,
      pinDisabled: Boolean(pins?.saving || hostBlocked),
      onTogglePin:
        showPin && pins
          ? () => {
              pendingMenuFocusRef.current = {
                sessionId: session.id,
                wasPinned: Boolean(isPinned),
              };
              pins.toggle(session);
            }
          : undefined,
      canFork,
      forkDisabled: forkState.disabled,
      forkDisabledReason: forkState.reason,
      onFork: canFork ? () => onForkSession?.(session) : undefined,
      deleteState,
      onDelete:
        deleteState.visible && onDeleteSession
          ? () => onDeleteSession(session)
          : undefined,
    };
  };

  const renderSubagentRow = (child: UnifiedSession, parent: UnifiedSession) => {
    const isChildSelected =
      activeChildSessionId !== null
        ? child.id === activeChildSessionId
        : child.id === selectedSessionId;
    const childLabel = child.lineage?.label?.trim() || child.title;
    const childStatusRunning = child.status === "running";
    return (
      <li
        key={child.id}
        data-subagent-row={child.id}
        data-subagent-parent={parent.id}
        className="md:ml-4 md:border-l md:border-slate-200 md:pl-2.5 dark:md:border-slate-700/80"
      >
        <div className="group relative">
          <button
            type="button"
            data-testid={`subagent-row-${child.id}`}
            data-session-row={child.id}
            aria-current={isChildSelected ? "true" : undefined}
            onClick={() => {
              if (onSelectSubagentSession) {
                onSelectSubagentSession(child);
              } else {
                onSelectSession(child.id);
              }
            }}
            className={`relative min-h-[60px] w-full rounded-xl px-3 py-2 text-left transition-colors duration-150 ${
              isChildSelected
                ? "bg-indigo-50/90 text-slate-900 dark:bg-indigo-500/15 dark:text-slate-100"
                : "text-slate-700 hover:bg-slate-100/80 dark:text-slate-200 dark:hover:bg-slate-800/60"
            }`}
          >
            {isChildSelected && (
              <span
                aria-hidden="true"
                className="absolute top-2 bottom-2 left-0.5 w-[3px] rounded-full bg-indigo-500 dark:bg-indigo-400"
              />
            )}
            <div className="flex items-start justify-between gap-2">
              <span
                className={`flex min-w-0 flex-1 items-center gap-1.5 text-[13px] leading-snug ${
                  isChildSelected
                    ? "font-semibold"
                    : "font-medium text-slate-800 dark:text-slate-200"
                }`}
              >
                <Bot
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-indigo-600 dark:text-indigo-400"
                />
                <span className="min-w-0 flex-1 truncate">{childLabel}</span>
              </span>
              <span className="shrink-0 pt-0.5 text-xs tabular-nums text-slate-500 dark:text-slate-400">
                {formatRelativeTime(child.updatedAt)}
              </span>
            </div>

            <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
              <span className="flex min-w-0 flex-1 items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300">
                <span
                  data-testid="subagent-mobile-parent-prefix"
                  title={parent.title}
                  className="min-w-0 max-w-[60%] truncate text-slate-500 md:hidden dark:text-slate-400"
                >
                  ↳ {parent.title}
                </span>
                <span className="shrink-0 rounded bg-indigo-50 px-1.5 py-0.2 text-[10px] font-medium text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300">
                  Subagent
                </span>
                {child.title && child.title !== childLabel && (
                  <span className="hidden min-w-0 flex-1 truncate text-slate-500 md:inline dark:text-slate-400">
                    {child.title}
                  </span>
                )}
              </span>
              {childStatusRunning && (
                <span title="Running" className="shrink-0">
                  <Loader2
                    aria-hidden="true"
                    className="size-3.5 text-[#047857] motion-safe:animate-spin dark:text-[#54e4b6]"
                  />
                  <span className="sr-only">Running</span>
                </span>
              )}
            </div>
          </button>
        </div>
      </li>
    );
  };

  const renderSession = (session: UnifiedSession) => {
    const isSubagent = isConfirmedSubagentSession(session);
    const isSelected =
      session.id === selectedSessionId && activeChildSessionId === null;
    const isPinned = !isSubagent && pinned?.has(session.id);
    const showPin =
      !isSubagent && pins?.enabled && (isPinned || pins.canPin(session));
    const isEditing = !isSubagent && editingSessionId === session.id;
    const rowMenuModel = buildRowMenuModel(session);
    const rowHostStatus = rowMenuModel.hostStatus;
    const rowHostBlocked = Boolean(rowHostStatus);
    const showOverflowMenu =
      !isSubagent && hasAnySessionMenuAction(rowMenuModel);
    const isRowMenuOpen = !isSubagent && openRowMenu?.sessionId === session.id;
    const nestedChildren = showSubagents
      ? (visibleChildrenByParent.get(session.id) ?? [])
      : [];
    const isWaiting = waiting(session);
    const isQuestion =
      isWaiting &&
      (session.pendingInteractions?.length
        ? session.pendingInteractions.every((p) => p.kind === "user_input")
        : session.status === "waiting_question");
    const isRunning = session.status === "running" && !isWaiting;
    const needsYou = view === "activity" && isWaiting;
    return (
      <li key={session.id}>
        {isEditing ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submitRename(session);
            }}
            className={`relative rounded-xl px-3 py-2.5 ${
              isSelected
                ? "bg-indigo-50/90 text-slate-900 dark:bg-indigo-500/15 dark:text-slate-100"
                : "bg-slate-100/80 text-slate-800 dark:bg-slate-800/70 dark:text-slate-100"
            }`}
          >
            {isSelected && (
              <span
                aria-hidden="true"
                className="absolute top-2.5 bottom-2.5 left-0.5 w-[3px] rounded-full bg-indigo-500 dark:bg-indigo-400"
              />
            )}
            <div className="flex items-center gap-1">
              <input
                ref={renameInputRef}
                type="text"
                value={renameDraft}
                onChange={(e) => {
                  setRenameDraft(e.target.value);
                  if (renameError) {
                    setRenameError(null);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    cancelRename(true);
                  }
                }}
                maxLength={MAX_SESSION_TITLE_LENGTH}
                disabled={renameSaving || !session.capabilities.renameSession}
                aria-label="Session title"
                placeholder="Session title"
                className="min-w-0 flex-1 rounded-md border border-indigo-300 bg-white px-2 py-1 text-[13px] font-medium text-slate-900 outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 disabled:opacity-60 dark:border-indigo-500/60 dark:bg-slate-950 dark:text-slate-100"
              />
              <button
                type="submit"
                disabled={renameSaving || !session.capabilities.renameSession}
                aria-label="Save title"
                title="Save title"
                className="grid size-11 shrink-0 place-items-center rounded-md text-emerald-700 transition hover:bg-emerald-100 disabled:opacity-50 md:size-7 dark:text-emerald-400 dark:hover:bg-emerald-950/60"
              >
                {renameSaving ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Check className="h-3.5 w-3.5" />
                )}
              </button>
              <button
                type="button"
                onClick={() => cancelRename(true)}
                disabled={renameSaving}
                aria-label="Cancel rename"
                title="Cancel rename"
                className="grid size-11 shrink-0 place-items-center rounded-md text-slate-500 transition hover:bg-slate-200/80 hover:text-slate-800 disabled:opacity-50 md:size-7 dark:text-slate-400 dark:hover:bg-slate-700 dark:hover:text-slate-100"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            {renameError && (
              <p
                role="alert"
                className="mt-1 text-xs text-red-600 dark:text-red-400"
              >
                {renameError}
              </p>
            )}
          </form>
        ) : (
          <div
            className="group relative"
            onContextMenu={(event) => {
              if (!showOverflowMenu || editingSessionId === session.id) {
                return;
              }
              if (
                typeof window.matchMedia === "function" &&
                (window.matchMedia("(width < 48rem)").matches ||
                  window.matchMedia("(pointer: coarse)").matches)
              ) {
                return;
              }
              event.preventDefault();
              setOpenRowMenu({
                sessionId: session.id,
                triggerEl: event.currentTarget.querySelector<HTMLElement>(
                  `[data-session-actions-trigger="${
                    typeof CSS !== "undefined" &&
                    typeof CSS.escape === "function"
                      ? CSS.escape(session.id)
                      : session.id.replace(/["\\]/g, "\\$&")
                  }"]`,
                ),
                pointX: event.clientX,
                pointY: event.clientY,
              });
            }}
          >
            <button
              type="button"
              data-session-row={session.id}
              aria-current={isSelected ? "true" : undefined}
              onClick={() => onSelectSession(session.id)}
              className={`relative min-h-[68px] w-full rounded-xl py-2.5 pl-3 text-left transition-colors duration-150 ${
                showPin
                  ? "pr-12 md:pr-10"
                  : showOverflowMenu
                    ? "pr-3 md:pr-10"
                    : "pr-3"
              } ${
                isSelected
                  ? "bg-indigo-50/90 text-slate-900 dark:bg-indigo-500/15 dark:text-slate-100"
                  : needsYou
                    ? "bg-slate-100 text-slate-900 hover:bg-slate-200/80 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
                    : "text-slate-700 hover:bg-slate-100/80 dark:text-slate-200 dark:hover:bg-slate-800/60"
              }`}
            >
              {isSelected && (
                <span
                  aria-hidden="true"
                  className="absolute top-2.5 bottom-2.5 left-0.5 w-[3px] rounded-full bg-indigo-500 dark:bg-indigo-400"
                />
              )}
              <div className="flex items-start justify-between gap-2">
                <span
                  className={`min-w-0 flex-1 line-clamp-2 wrap-anywhere text-sm leading-snug ${
                    needsYou || isSelected
                      ? "font-semibold"
                      : "font-medium text-slate-800 dark:text-slate-200"
                  }`}
                >
                  {session.title}
                </span>
                {unread.has(session.id) && !isRunning && !isWaiting && (
                  <span
                    title="New result"
                    aria-label="New result"
                    className="mt-1.5 size-2 shrink-0 rounded-full bg-indigo-500"
                  />
                )}
                <span className="shrink-0 pt-0.5 text-xs tabular-nums text-slate-600 dark:text-slate-400">
                  {formatRelativeTime(session.updatedAt)}
                </span>
                {draftIds?.has(session.id) && (
                  <span
                    data-reply-draft=""
                    className="shrink-0 rounded bg-amber-100 px-1 text-[10px] font-medium text-amber-800 dark:bg-amber-900 dark:text-amber-100"
                  >
                    Draft
                  </span>
                )}
              </div>

              <div
                className={`mt-1.5 flex items-center justify-between gap-2 text-[11px] ${
                  isSelected
                    ? "text-indigo-700/80 dark:text-indigo-200/75"
                    : "text-slate-500 dark:text-slate-400"
                }`}
              >
                <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-slate-600 dark:text-slate-300">
                  <span className="shrink-0">
                    {formatAgentSourceBadge(session.agentId, session.source)}
                  </span>
                  {hasRemoteEndpoints &&
                    isRemoteSession(session) &&
                    session.endpointName && (
                      <span
                        data-testid="session-endpoint-badge"
                        title={`Machine: ${session.endpointName}`}
                        className="max-w-full truncate font-medium text-sky-800 dark:text-sky-300"
                      >
                        {session.endpointName}
                      </span>
                    )}
                  {session.cwd && (
                    <span
                      title={session.cwd}
                      className="min-w-0 flex-1 truncate text-left font-mono [direction:rtl]"
                    >
                      <bdi dir="ltr">{shortWorkspace(session.cwd)}</bdi>
                    </span>
                  )}
                </span>
                {(() => {
                  const rowRuntimeLive =
                    connectionState === "connected" && !rowHostBlocked;
                  const runtimeActivity =
                    rowRuntimeLive && session.activity?.evidence === "runtime"
                      ? session.activity
                      : undefined;
                  const bgRunning = runtimeActivity?.backgroundRunning ?? 0;
                  const subRunning = runtimeActivity?.subagentsRunning ?? 0;
                  const totalRuntimeBg = bgRunning + subRunning;
                  const runtimeBreakdown =
                    totalRuntimeBg > 0
                      ? formatRuntimeActivityBreakdown(bgRunning, subRunning)
                      : "";

                  if (isWaiting) {
                    return (
                      <span
                        title={
                          isQuestion
                            ? "Waiting for input"
                            : "Waiting for approval"
                        }
                        className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-podium-status"
                      >
                        {isQuestion ? (
                          <MessageCircleQuestion className="podium-pending-icon size-3.5" />
                        ) : (
                          <ShieldCheck className="podium-pending-icon size-3.5" />
                        )}
                        {isQuestion ? "Question" : "Approval"}
                      </span>
                    );
                  }
                  if (isRunning) {
                    if (totalRuntimeBg > 0) {
                      return (
                        <span
                          data-testid="session-row-running-activity"
                          title={`Running · ${runtimeBreakdown}`}
                          className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-[#047857] tabular-nums dark:text-[#54e4b6]"
                        >
                          <Loader2
                            aria-hidden="true"
                            className="size-4 motion-safe:animate-spin"
                          />
                          <span aria-hidden="true">·</span>
                          <span aria-hidden="true">
                            {formatCappedCount(totalRuntimeBg)}
                          </span>
                          <span className="sr-only">
                            Running, {runtimeBreakdown}
                          </span>
                        </span>
                      );
                    }
                    return (
                      <span title="Running" className="shrink-0">
                        <Loader2
                          aria-hidden="true"
                          className="size-4 text-[#047857] motion-safe:animate-spin dark:text-[#54e4b6]"
                        />
                        <span className="sr-only">Running</span>
                      </span>
                    );
                  }
                  if (totalRuntimeBg > 0) {
                    return (
                      <span
                        data-testid="session-row-background-activity"
                        title={runtimeBreakdown}
                        className="inline-flex max-w-[36px] shrink-0 items-center gap-0.5 text-xs font-medium text-emerald-700 tabular-nums dark:text-emerald-300"
                      >
                        {bgRunning > 0 && subRunning > 0 ? (
                          <Layers
                            aria-hidden="true"
                            className="size-3.5 shrink-0"
                          />
                        ) : subRunning > 0 ? (
                          <Bot
                            aria-hidden="true"
                            className="size-3.5 shrink-0"
                          />
                        ) : (
                          <Terminal
                            aria-hidden="true"
                            className="size-3.5 shrink-0"
                          />
                        )}
                        <span aria-hidden="true">
                          {formatCappedCount(totalRuntimeBg)}
                        </span>
                        <span className="sr-only">{runtimeBreakdown}</span>
                      </span>
                    );
                  }
                  return null;
                })()}
              </div>
            </button>

            {showPin && pins && (
              <button
                type="button"
                title={
                  rowHostBlocked && rowHostStatus
                    ? rowHostStatus.label
                    : isPinned
                      ? "Unpin session"
                      : "Pin session"
                }
                aria-label={`${isPinned ? "Unpin" : "Pin"} ${session.title}`}
                data-pin-session={session.id}
                aria-pressed={!!isPinned}
                disabled={pins.saving || rowHostBlocked}
                onClick={() => pins.toggle(session)}
                className={`absolute right-0.5 top-0.5 grid size-11 place-items-center rounded-lg enabled:hover:bg-indigo-100 enabled:hover:text-indigo-700 focus-visible:opacity-100 disabled:opacity-50 md:size-7 dark:enabled:hover:bg-indigo-950 dark:enabled:hover:text-indigo-200 ${isPinned ? "text-indigo-600 dark:text-indigo-300" : "text-slate-500 dark:text-slate-400 md:opacity-0 md:group-hover:opacity-100 md:group-has-focus-visible:opacity-100 [@media(hover:none)]:opacity-100"}`}
              >
                <Pin
                  className={`size-3.5 rotate-35 ${isPinned ? "fill-current" : ""}`}
                />
              </button>
            )}
            {showOverflowMenu && (
              <button
                type="button"
                data-session-actions-trigger={session.id}
                aria-haspopup="menu"
                aria-expanded={isRowMenuOpen}
                aria-label={`Session actions for ${session.title}`}
                title="Session actions"
                onClick={(event) => {
                  event.stopPropagation();
                  if (isRowMenuOpen) {
                    setOpenRowMenu(null);
                  } else {
                    setOpenRowMenu({
                      sessionId: session.id,
                      triggerEl: event.currentTarget,
                    });
                  }
                }}
                className={`absolute bottom-0.5 right-0.5 hidden size-7 place-items-center rounded-md p-1 text-slate-500 transition md:grid hover:bg-slate-200/80 hover:text-slate-800 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-indigo-500/30 dark:text-slate-400 dark:hover:bg-slate-700/80 dark:hover:text-slate-100 ${
                  isRowMenuOpen
                    ? "pointer-events-auto opacity-100 bg-slate-200/80 text-slate-800 dark:bg-slate-700/80 dark:text-slate-100"
                    : "pointer-events-none opacity-0 [@media(any-hover:hover)]:group-[:hover]:pointer-events-auto [@media(any-hover:hover)]:group-[:hover]:opacity-100 group-has-focus-visible:pointer-events-auto group-has-focus-visible:opacity-100"
                }`}
              >
                <Ellipsis className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        )}
        {nestedChildren.length > 0 && (
          <ul
            aria-label={`Subagents of ${session.title}`}
            className="mt-1 space-y-1"
          >
            {nestedChildren.map((child) => renderSubagentRow(child, session))}
          </ul>
        )}
      </li>
    );
  };

  const activeRowMenuSession = openRowMenu
    ? filtered.find((s) => s.id === openRowMenu.sessionId)
    : undefined;

  return (
    <aside className="flex h-full w-full flex-col border-slate-200/80 bg-white md:w-80 md:shrink-0 md:border-r dark:border-slate-800/80 dark:bg-slate-900">
      <header className="flex min-h-16 shrink-0 flex-wrap items-center justify-between gap-1 px-3 py-2 md:pt-3.5 md:pb-2.5">
        <div className="flex min-w-24 flex-1 items-center gap-2.5">
          <BrandIcon className="h-7 w-7 shrink-0" />
          <div className="min-w-0">
            <h1 className="font-newsreader truncate text-lg leading-tight tracking-tight text-slate-900 dark:text-slate-100">
              Podium
            </h1>
            <div className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
              <span
                aria-hidden="true"
                className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${
                  connectionState === "connected"
                    ? "bg-emerald-500"
                    : connectionState === "reconnecting"
                      ? "motion-safe:animate-pulse bg-amber-500"
                      : "bg-slate-400"
                }`}
              />
              <span className="truncate">
                {connectionState === "connected"
                  ? "Live"
                  : connectionState === "reconnecting"
                    ? "Reconnecting…"
                    : "Offline"}
              </span>
              {narrow &&
                podiumSettings?.awayMode &&
                claudeInstalled &&
                (podiumSettings.claudeHook.state === "installed" ||
                  canFleetAway) && (
                  <span className="shrink-0 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-500/20 dark:text-amber-300">
                    Away
                  </span>
                )}
            </div>
          </div>
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-1">
          {podiumSettings &&
            claudeInstalled &&
            (podiumSettings.claudeHook.state === "installed" ||
            podiumSettings.awayMode ||
            canFleetAway ? (
              !narrow && (
                <>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={podiumSettings.awayMode}
                    disabled={awayToggling}
                    onClick={() =>
                      void handleToggleAway(!podiumSettings.awayMode)
                    }
                    title={
                      podiumSettings.awayMode
                        ? "Away Mode ON — click to turn off remote interception"
                        : "Away Mode OFF — click to forward external Claude prompts here"
                    }
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] font-medium whitespace-nowrap transition disabled:opacity-50 ${
                      podiumSettings.awayMode
                        ? "border-amber-400/50 bg-amber-500/15 text-amber-800 hover:bg-amber-500/25 dark:border-amber-500/35 dark:bg-amber-500/20 dark:text-amber-300 dark:hover:bg-amber-500/30"
                        : "border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800/70 dark:text-slate-300 dark:hover:bg-slate-800"
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                        podiumSettings.awayMode
                          ? "bg-amber-500"
                          : "bg-slate-400"
                      }`}
                    />
                    <span>
                      {podiumSettings.awayMode ? "Away: On" : "Away: Off"}
                    </span>
                  </button>
                  <button
                    type="button"
                    data-remote-approval-trigger=""
                    onClick={onOpenRemoteApprovalModal}
                    title="Remote approval hook settings"
                    aria-label="Remote approval hook settings"
                    className="rounded-lg p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                  >
                    <Settings2 className="h-3.5 w-3.5" />
                  </button>
                </>
              )
            ) : podiumSettings.claudeHook.state === "not_installed" ? null : (
              <button
                type="button"
                data-remote-approval-trigger=""
                onClick={onOpenRemoteApprovalModal}
                title={
                  podiumSettings.claudeHook.warning ??
                  "Remote approval hook needs attention"
                }
                className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1 text-[11px] font-medium whitespace-nowrap text-amber-800 transition hover:bg-amber-100 lg:min-h-0 lg:px-2 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-300 dark:hover:bg-amber-900/60"
              >
                <AlertTriangle aria-hidden="true" className="h-3 w-3" />
                <span>Hook</span>
              </button>
            ))}

          <button
            type="button"
            data-modal-focus-fallback=""
            aria-haspopup="dialog"
            aria-label="Podium options"
            title="Podium options"
            className="grid size-11 place-items-center rounded-xl text-slate-600 hover:bg-slate-100 md:size-9 dark:text-slate-300 dark:hover:bg-slate-800"
            onClick={() => {
              setConfirmSignOut(false);
              userMenu.current?.showModal();
            }}
          >
            <Ellipsis className="size-5 md:size-4" />
          </button>
          <dialog
            ref={userMenu}
            onClose={() => {
              setConfirmSignOut(false);
              setAwayError(null);
            }}
            onClick={(e) => {
              if (e.target === e.currentTarget) userMenu.current?.close();
            }}
            aria-label="Podium options"
            className="fixed inset-x-0 top-auto bottom-0 mx-auto mb-0 w-full max-w-sm rounded-t-2xl bg-white px-4 pb-[calc(1.25rem+env(safe-area-inset-bottom))] pt-2 text-slate-900 shadow-xl backdrop:bg-slate-950/45 md:inset-y-0 md:my-auto md:rounded-2xl md:pb-5 dark:border dark:border-slate-800 dark:bg-slate-900 dark:text-slate-100"
          >
            <div className="flex items-center justify-between">
              <span className="text-base font-semibold">Podium options</span>
              <button
                type="button"
                aria-label="Close"
                className="grid size-11 place-items-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                onClick={() => userMenu.current?.close()}
              >
                <X className="size-4" />
              </button>
            </div>
            {narrow &&
              podiumSettings &&
              claudeInstalled &&
              (podiumSettings.claudeHook.state === "installed" ||
                podiumSettings.awayMode ||
                canFleetAway) && (
                <div className="border-b border-slate-200 dark:border-slate-700">
                  <div className="flex min-h-12 items-center gap-2">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={podiumSettings.awayMode}
                      disabled={awayToggling}
                      onClick={() =>
                        void handleToggleAway(!podiumSettings.awayMode)
                      }
                      className="flex min-h-12 flex-1 items-center gap-3 text-left text-sm disabled:opacity-50"
                    >
                      <span
                        aria-hidden="true"
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          podiumSettings.awayMode
                            ? "bg-amber-500"
                            : "bg-slate-400"
                        }`}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block">Away Mode</span>
                        <span className="mt-0.5 block text-xs font-normal text-slate-500 dark:text-slate-400">
                          Approve Claude requests here
                        </span>
                      </span>
                      <span className="ml-auto shrink-0 text-xs font-medium text-slate-600 dark:text-slate-300">
                        {podiumSettings.awayMode ? "On" : "Off"}
                      </span>
                    </button>
                    <button
                      type="button"
                      data-remote-approval-trigger=""
                      aria-label="Remote approval hook settings"
                      onClick={() => {
                        userMenu.current?.close();
                        onOpenRemoteApprovalModal();
                      }}
                      className="grid size-11 shrink-0 place-items-center rounded-lg text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
                    >
                      <Settings2 className="size-4" />
                    </button>
                  </div>
                  {awayError && (
                    <div
                      role="alert"
                      className="mb-2 flex items-center gap-1.5 rounded-lg border border-red-200/80 bg-red-50/90 px-2.5 py-1.5 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300"
                    >
                      <AlertCircle
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0"
                      />
                      <span className="min-w-0 flex-1">{awayError}</span>
                    </div>
                  )}
                </div>
              )}
            <button
              type="button"
              onClick={onCycleTheme}
              aria-label={`Theme: ${themeMeta.label}. Switch to ${themeMeta.nextLabel}`}
              className={`flex min-h-12 w-full items-center gap-3 text-sm ${
                canLogout
                  ? "border-b border-slate-200 dark:border-slate-700"
                  : ""
              }`}
            >
              <ThemeIcon className="size-4" />
              Theme
              <span className="ml-auto text-slate-600 dark:text-slate-300">
                {themeMeta.label}
              </span>
              <ChevronRight className="size-4" />
            </button>
            {canLogout &&
              (confirmSignOut ? (
                <div className="pt-3 pb-1">
                  <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                    Sign out? This clears your drafts and turns off
                    notifications on this device.
                  </p>
                  <div className="mt-2.5 flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setConfirmSignOut(false)}
                      className="min-h-9 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setConfirmSignOut(false);
                        userMenu.current?.close();
                        onLogout();
                      }}
                      className="min-h-9 rounded-lg bg-red-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-red-700"
                    >
                      Confirm sign out
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmSignOut(true)}
                  className="flex w-full items-center gap-3 pt-3 pb-1 text-left text-red-700 dark:text-red-300"
                >
                  <LogOut className="size-4 shrink-0" />
                  <span className="text-sm font-medium">
                    Sign out
                    <span className="mt-0.5 block text-xs font-normal text-slate-600 dark:text-slate-300">
                      Clears drafts and turns off notifications on this device.
                    </span>
                  </span>
                </button>
              ))}
          </dialog>
          <button
            type="button"
            ref={searchButton}
            aria-label="Search sessions"
            title="Search sessions"
            aria-expanded={searchOpen || !!query}
            onClick={() => {
              if (query) searchRef.current?.focus();
              else setSearchOpen(!searchOpen);
            }}
            className="grid size-11 place-items-center rounded-xl text-slate-600 hover:bg-slate-100 aria-expanded:text-indigo-600 dark:text-slate-300 dark:hover:bg-slate-800 dark:aria-expanded:text-indigo-300"
          >
            <Search className="size-[18px]" />
          </button>
          {onStartNewChat && (
            <button
              type="button"
              data-new-chat-trigger=""
              title="New chat"
              onClick={onStartNewChat}
              aria-pressed={isCreatingChat}
              className="grid size-11 shrink-0 place-items-center rounded-xl bg-indigo-50 text-indigo-700 hover:bg-indigo-100 aria-pressed:ring-2 aria-pressed:ring-indigo-400 dark:bg-indigo-500/15 dark:text-indigo-200 dark:hover:bg-indigo-500/25"
            >
              <SquarePen className="size-[18px]" />
              <span className="sr-only">New chat</span>
            </button>
          )}
        </div>
      </header>

      {awayError && !narrow && (
        <div
          role="alert"
          className="flex items-center gap-1.5 border-b border-red-200/80 bg-red-50/90 px-3 py-1.5 text-[11px] text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300"
        >
          <AlertCircle aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 flex-1">{awayError}</span>
        </div>
      )}

      <div className="max-h-[45dvh] shrink-0 overflow-y-auto border-b border-slate-200/80 px-3 pb-1 dark:border-slate-800/80">
        <div
          role="group"
          aria-label="Session view"
          className="mb-1 flex gap-0.5 rounded-xl bg-slate-100 p-1 dark:bg-slate-800/80"
        >
          {(
            [
              ["activity", "Activity"],
              ["projects", "By project"],
              ["all", "All"],
            ] as const
          ).map(([name, label]) => (
            <button
              type="button"
              key={name}
              data-view={name}
              aria-pressed={view === name}
              aria-label={label + " view"}
              onClick={() => setView(name)}
              className={`flex min-h-9 flex-1 items-center justify-center gap-1 whitespace-nowrap rounded-lg px-1 text-xs font-medium transition ${view === name ? "bg-white text-indigo-700 shadow-sm dark:bg-slate-700 dark:text-indigo-200" : "text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white"}`}
            >
              {label}
            </button>
          ))}
        </div>
        <div
          className={
            searchOpen || query ? "flex items-center gap-1.5 py-1" : "hidden"
          }
        >
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input
              ref={searchRef}
              type="search"
              onKeyDown={(event) => {
                if (event.key !== "Escape" || event.nativeEvent.isComposing)
                  return;
                event.preventDefault();
                setQuery("");
                setSearchOpen(false);
                searchButton.current?.focus();
              }}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setCollapsed(new Set());
              }}
              placeholder="Filter sessions..."
              aria-label="Filter sessions"
              className="w-full rounded-lg border border-slate-200 bg-slate-50/80 py-2 pr-3 pl-8 text-base md:text-sm text-slate-800 outline-none transition placeholder:text-slate-600 focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-500/15 dark:border-slate-700/80 dark:bg-slate-950/70 dark:text-slate-100 dark:placeholder:text-slate-400 dark:focus:border-indigo-400/70 dark:focus:bg-slate-950 dark:focus:ring-indigo-400/20"
            />
          </div>
          <button
            type="button"
            aria-label="Close search"
            onClick={() => {
              setQuery("");
              setSearchOpen(false);
              searchButton.current?.focus();
            }}
            className="grid size-11 place-items-center rounded-xl text-slate-600 dark:text-slate-300"
          >
            <X className="size-4" />
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-1 text-xs">
          <span
            className={
              filtersOpen || searchOpen || !hasFilters
                ? "order-last w-full text-slate-600 dark:text-slate-300"
                : "sr-only"
            }
          >
            {filtered.length} of {sessions.length} loaded
          </span>
          <button
            type="button"
            disabled={!hasFilters}
            aria-expanded={filtersOpen}
            title="Session filters"
            aria-controls="session-filters"
            onClick={() => setFiltersOpen(!filtersOpen)}
            className="flex min-h-10 min-w-0 items-center gap-1.5 rounded-lg px-1 text-slate-600 hover:bg-slate-100 aria-expanded:text-indigo-700 dark:text-slate-300 dark:hover:bg-slate-800 dark:aria-expanded:text-indigo-300"
          >
            <Filter className="size-3.5 shrink-0" />
            <span className="truncate">
              {selectedAgent === "all"
                ? "All agents"
                : AGENT_DISPLAY[selectedAgent].label}
            </span>
            {(showProgrammatic || showSubagents) && (
              <span
                className="size-1.5 shrink-0 rounded-full bg-indigo-500"
                aria-label="Filters active"
              />
            )}
          </button>
          {enabledEndpoints.length > 0 && (
            <button
              type="button"
              data-testid="compact-machine-switcher"
              aria-expanded={filtersOpen}
              aria-controls="session-filters"
              aria-label={`Switch machine: ${
                selectedEndpointFilter === "all"
                  ? "All machines"
                  : selectedEndpointFilter === "local"
                    ? "Local"
                    : (selectedEndpointObj?.name ?? "Machine")
              } (${compactSwitcherStatusLabel})`}
              title="Switch machine filter"
              onClick={() => setFiltersOpen((open) => !open)}
              className={`inline-flex min-h-9 max-w-[130px] min-w-0 items-center gap-1.5 rounded-lg border px-2 py-0.5 text-xs font-medium transition ${
                selectedEndpointFilter !== "all"
                  ? "border-indigo-200 bg-indigo-50/90 text-indigo-800 hover:bg-indigo-100 dark:border-indigo-500/40 dark:bg-indigo-500/20 dark:text-indigo-200 dark:hover:bg-indigo-500/30"
                  : "border-slate-200/90 bg-slate-50/80 text-slate-600 hover:bg-slate-100 dark:border-slate-700/80 dark:bg-slate-800/70 dark:text-slate-300 dark:hover:bg-slate-800"
              }`}
            >
              <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                  selectedEndpointFilter === "local"
                    ? "bg-emerald-500"
                    : selectedEndpointObj
                      ? selectedEndpointObj.status === "connected"
                        ? "bg-emerald-500"
                        : selectedEndpointObj.status === "connecting"
                          ? "bg-amber-500 motion-safe:animate-pulse"
                          : isEndpointActionRequired(selectedEndpointObj)
                            ? "bg-red-500"
                            : "bg-slate-400 dark:bg-slate-500"
                      : actionRequiredEndpoints.length > 0
                        ? "bg-red-500"
                        : connectingEndpoints.length > 0
                          ? "bg-amber-500 motion-safe:animate-pulse"
                          : offlineEndpoints.length > 0
                            ? "bg-slate-400 dark:bg-slate-500"
                            : "bg-emerald-500"
                }`}
              />
              <span className="truncate">
                {selectedEndpointFilter === "all"
                  ? "All machines"
                  : selectedEndpointFilter === "local"
                    ? "Local"
                    : (selectedEndpointObj?.name ?? "Machine")}
              </span>
            </button>
          )}
          <div className="ml-auto flex shrink-0 items-center">
            {targets.length > 0 && onNextPending && (
              <button
                data-next-pending=""
                title="Next pending"
                aria-label={`Next pending · ${targets.length}`}
                type="button"
                onClick={onNextPending}
                className="inline-flex min-h-9 items-center gap-1 rounded-lg px-2 font-medium text-podium-status hover:bg-sky-50 dark:hover:bg-indigo-400/10"
              >
                <ListChecks className="podium-pending-icon size-3.5" />{" "}
                {targets.length} pending
              </button>
            )}
            <button
              type="button"
              data-modal-focus-fallback=""
              onClick={refreshSessions}
              title="Refresh sessions"
              aria-label="Refresh sessions"
              className="grid size-9 shrink-0 place-items-center rounded-lg text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loading ? "motion-safe:animate-spin" : ""}`}
              />
            </button>
          </div>
        </div>
        <div id="session-filters" className={filtersOpen ? "pb-1" : "hidden"}>
          {enabledEndpoints.length > 0 && (
            <div
              role="group"
              aria-label="Filter by machine"
              data-testid="endpoint-filter-strip"
              className="mt-2 flex items-center gap-1 overflow-x-auto pb-0.5"
            >
              <button
                type="button"
                aria-pressed={selectedEndpointFilter === "all"}
                onClick={() => setSelectedEndpointFilter("all")}
                className={`shrink-0 rounded-md px-2 py-0.5 text-xs font-medium transition ${
                  selectedEndpointFilter === "all"
                    ? "bg-indigo-100 text-indigo-800 dark:bg-indigo-500/25 dark:text-indigo-200"
                    : "text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                }`}
              >
                All
              </button>
              <button
                type="button"
                aria-pressed={selectedEndpointFilter === "local"}
                onClick={() => setSelectedEndpointFilter("local")}
                className={`inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium transition ${
                  selectedEndpointFilter === "local"
                    ? "bg-indigo-100 text-indigo-800 dark:bg-indigo-500/25 dark:text-indigo-200"
                    : "text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                }`}
              >
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 rounded-full bg-emerald-500"
                />
                <span>Local</span>
              </button>
              {enabledEndpoints.map((ep) => {
                const active = selectedEndpointFilter === ep.id;
                const actionRequired = isEndpointActionRequired(ep);
                const dotClass =
                  ep.status === "connected"
                    ? "bg-emerald-500"
                    : ep.status === "connecting"
                      ? "bg-amber-500 motion-safe:animate-pulse"
                      : actionRequired
                        ? "bg-red-500"
                        : "bg-slate-400 dark:bg-slate-500";
                const statusHint =
                  ep.status === "connected"
                    ? "Online"
                    : ep.status === "connecting"
                      ? "Connecting"
                      : actionRequired
                        ? "Needs attention"
                        : "Offline";
                return (
                  <button
                    key={ep.id}
                    type="button"
                    aria-pressed={active}
                    title={`${ep.name} (${statusHint})`}
                    onClick={() => setSelectedEndpointFilter(ep.id)}
                    className={`inline-flex max-w-[140px] shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium transition ${
                      active
                        ? "bg-indigo-100 text-indigo-800 dark:bg-indigo-500/25 dark:text-indigo-200"
                        : "text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`}
                    />
                    <span className="truncate">{ep.name}</span>
                  </button>
                );
              })}
            </div>
          )}

          {presentAgents.length >= 2 && (
            <div
              role="group"
              aria-label="Filter by agent"
              className="mt-2 flex items-center gap-1 overflow-x-auto pb-0.5"
            >
              <button
                type="button"
                aria-pressed={selectedAgent === "all"}
                onClick={() => setSelectedAgent("all")}
                className={`shrink-0 rounded-md px-2 py-0.5 text-xs font-medium transition ${
                  selectedAgent === "all"
                    ? "bg-indigo-100 text-indigo-800 dark:bg-indigo-500/25 dark:text-indigo-200"
                    : "text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                }`}
              >
                All
              </button>
              {presentAgents.map((agentId) => {
                const active = selectedAgent === agentId;
                return (
                  <button
                    key={agentId}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setSelectedAgent(agentId)}
                    className={`shrink-0 rounded-md px-2 py-0.5 text-xs font-medium transition ${
                      active
                        ? "bg-indigo-100 text-indigo-800 dark:bg-indigo-500/25 dark:text-indigo-200"
                        : "text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                    }`}
                  >
                    {AGENT_DISPLAY[agentId].label}
                  </button>
                );
              })}
            </div>
          )}
          {(hasProgrammatic ||
            showProgrammatic ||
            onToggleShowSubagents ||
            showSubagents) && (
            <div className="mt-2 pb-0.5">
              <div
                role="group"
                aria-label="Filter by session type"
                className="flex flex-wrap items-center gap-1"
              >
                {(hasProgrammatic || showProgrammatic) && (
                  <button
                    type="button"
                    aria-pressed={showProgrammatic}
                    title="Include CLI exec, print-mode, and SDK sessions"
                    onClick={() => setShowProgrammatic((prev) => !prev)}
                    className={`inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs font-medium transition ${
                      showProgrammatic
                        ? "border-indigo-200 bg-indigo-100 text-indigo-800 dark:border-indigo-500/30 dark:bg-indigo-500/25 dark:text-indigo-200"
                        : "border-slate-200/90 text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:border-slate-700/80 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`size-1.5 shrink-0 rounded-full ${
                        showProgrammatic
                          ? "bg-indigo-500 dark:bg-indigo-400"
                          : "bg-slate-300 dark:bg-slate-600"
                      }`}
                    />
                    <span>Automated runs</span>
                    {programmaticCount > 0 && (
                      <span
                        className={`tabular-nums ${
                          showProgrammatic ? "opacity-80" : "opacity-75"
                        }`}
                      >
                        {programmaticCount}
                      </span>
                    )}
                  </button>
                )}
                {(onToggleShowSubagents || showSubagents) && (
                  <button
                    type="button"
                    data-testid="toggle-show-subagents"
                    aria-pressed={showSubagents}
                    title="Includes subagents of loaded sessions"
                    onClick={() => onToggleShowSubagents?.()}
                    className={`inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs font-medium transition ${
                      showSubagents
                        ? "border-indigo-200 bg-indigo-100 text-indigo-800 dark:border-indigo-500/30 dark:bg-indigo-500/25 dark:text-indigo-200"
                        : "border-slate-200/90 text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:border-slate-700/80 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`size-1.5 shrink-0 rounded-full ${
                        showSubagents
                          ? "bg-indigo-500 dark:bg-indigo-400"
                          : "bg-slate-300 dark:bg-slate-600"
                      }`}
                    />
                    <span>Show subagents</span>
                    {showSubagents && totalLoadedSubagents > 0 && (
                      <span className="tabular-nums opacity-80">
                        {totalLoadedSubagents}
                      </span>
                    )}
                  </button>
                )}
              </div>
              {(onToggleShowSubagents || showSubagents) && (
                <p
                  data-testid="subagents-scope-hint"
                  className="mt-1 text-[11px] text-slate-500 dark:text-slate-400"
                >
                  Includes subagents of loaded sessions
                </p>
              )}
            </div>
          )}
        </div>
      </div>

      <SessionList loading={loading} onRefresh={refreshSessions}>
        {actionRequiredEndpoints.length > 0 && (
          <div
            role="status"
            data-testid="endpoint-degraded-banner"
            className="mb-2 flex items-start justify-between gap-2 rounded-xl border border-amber-200/90 bg-amber-50/90 px-2.5 py-2 text-[11px] text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-200"
          >
            <div className="flex min-w-0 items-start gap-1.5">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
              <div className="min-w-0">
                <p className="font-medium leading-snug">
                  {actionRequiredEndpoints.length === 1
                    ? `${actionRequiredEndpoints[0].name} needs attention`
                    : `${actionRequiredEndpoints.length} endpoints need attention`}
                </p>
                {actionRequiredEndpoints[0]?.lastError && (
                  <p className="mt-0.5 line-clamp-2 text-[10.5px] opacity-90">
                    {actionRequiredEndpoints[0].lastError}
                  </p>
                )}
              </div>
            </div>
            {onOpenEndpointsModal && (
              <button
                type="button"
                onClick={onOpenEndpointsModal}
                className="shrink-0 rounded-md border border-amber-300 bg-white px-2 py-0.5 text-[10.5px] font-medium text-amber-900 transition hover:bg-amber-100 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200 dark:hover:bg-amber-900/60"
              >
                Manage
              </button>
            )}
          </div>
        )}

        {warningAgents.length > 0 && sessions.length === 0 && (
          <div
            role="status"
            data-testid="agent-warnings-banner"
            className="mb-2 flex items-start justify-between gap-2 rounded-xl border border-amber-200/90 bg-amber-50/90 px-2.5 py-2 text-[11px] text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-200"
          >
            <div className="flex min-w-0 items-start gap-1.5">
              <AlertTriangle
                aria-hidden="true"
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400"
              />
              <div className="min-w-0">
                <p className="font-medium leading-snug">
                  {warningAgents.length === 1
                    ? `${AGENT_DISPLAY[warningAgents[0].id].label} needs attention`
                    : `${warningAgents.length} agents need attention`}
                </p>
                <p className="mt-0.5 text-[10.5px] opacity-90">
                  {warningAgents.length === 1
                    ? "Check CLI and storage details in Doctor."
                    : `${warningAgents.map((a) => AGENT_DISPLAY[a.id].label).join(", ")} · details in Doctor.`}
                </p>
              </div>
            </div>
            {!showEmptyDoctorCta && (
              <button
                type="button"
                onClick={onOpenDoctorModal}
                className="inline-flex min-h-11 shrink-0 items-center rounded-md border border-amber-300 bg-white px-2.5 py-1 text-[11px] font-medium text-amber-900 transition hover:bg-amber-100 md:min-h-0 md:px-2 md:py-0.5 md:text-[10.5px] dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200 dark:hover:bg-amber-900/60"
              >
                Doctor
              </button>
            )}
          </div>
        )}

        {pins?.error && (
          <p
            role="alert"
            className="mx-1 mb-2 rounded-lg bg-amber-50 p-2 text-xs text-amber-900 dark:bg-amber-950 dark:text-amber-200"
          >
            {pins.error}
          </p>
        )}
        {pins &&
          pins.unavailable.length > 0 &&
          !query.trim() &&
          selectedEndpointFilter === "all" &&
          selectedAgent === "all" && (
            <details
              data-unavailable-pins=""
              className="mb-2 rounded-lg border border-slate-200 p-2 text-xs text-slate-600 dark:border-slate-700 dark:text-slate-300"
            >
              <summary className="cursor-pointer">
                Unavailable pins · {pins.unavailable.length}
              </summary>
              {pins.unavailable.map((pin) => (
                <div
                  key={JSON.stringify(pin)}
                  className="mt-1 flex items-center gap-2"
                >
                  <span className="min-w-0 flex-1 break-all font-mono text-[10px]">
                    {pin.nodeId ?? "Local"} / {pin.sessionId}
                  </span>
                  <button
                    type="button"
                    title={
                      connectionState === "reconnecting"
                        ? "Reconnecting…"
                        : connectionState === "offline"
                          ? "Host offline"
                          : "Unpin"
                    }
                    aria-label={`Unpin ${pin.sessionId} on ${pin.nodeId ?? "Local"}`}
                    onClick={() => pins.unpin(pin)}
                    disabled={pins.saving || connectionState !== "connected"}
                    className="rounded-lg p-2 hover:text-indigo-500 disabled:opacity-50"
                  >
                    <PinOff className="size-4" />
                  </button>
                </div>
              ))}
            </details>
          )}
        {filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center px-4 py-12 text-center text-xs text-slate-500 dark:text-slate-400">
            <Terminal className="mb-3 size-8 text-indigo-500 dark:text-indigo-300" />
            <p className="text-base font-semibold text-slate-900 dark:text-slate-100">
              {loading
                ? hasRemoteEndpoints
                  ? "Scanning sessions..."
                  : "Scanning local sessions..."
                : !showProgrammatic &&
                    (programmaticCount > 0 || hasHiddenMatchingRecent)
                  ? "Automated runs are hidden"
                  : query.trim() ||
                      selectedAgent !== "all" ||
                      selectedEndpointFilter !== "all"
                    ? "No matching sessions"
                    : "No sessions yet"}
            </p>
            {!loading &&
              sessions.length === 0 &&
              !query.trim() &&
              selectedAgent === "all" &&
              selectedEndpointFilter === "all" && (
                <>
                  <p className="mt-2 max-w-64 text-sm leading-5 text-slate-500 dark:text-slate-400">
                    {canStartChat
                      ? "Start a chat here or open a session on your computer."
                      : "Check which agents are available on your computer."}
                  </p>
                  {canStartChat && onStartNewChat ? (
                    <button
                      type="button"
                      onClick={onStartNewChat}
                      className="mt-5 inline-flex min-h-11 items-center gap-2 rounded-xl bg-indigo-600 px-5 text-sm font-semibold text-white md:hidden dark:bg-indigo-400 dark:text-slate-950"
                    >
                      <SquarePen className="size-4" />
                      New chat
                    </button>
                  ) : (
                    showEmptyDoctorCta && (
                      <button
                        type="button"
                        onClick={onOpenDoctorModal}
                        className="mt-5 inline-flex min-h-11 items-center gap-2 rounded-xl border border-slate-300 px-4 text-sm font-medium dark:border-slate-600"
                      >
                        <Activity className="size-4" />
                        Open Doctor
                      </button>
                    )
                  )}
                </>
              )}
          </div>
        ) : (
          groups.map((group) => {
            const hidden = !!group.machine && collapsed.has(group.key);
            return (
              <section
                key={group.key}
                data-session-group={group.key}
                className="mb-2 last:mb-0"
              >
                {group.machine ? (
                  <button
                    type="button"
                    className="flex min-h-10 w-full items-center gap-1.5 rounded-lg px-2 text-left text-xs font-semibold text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
                    title={group.path}
                    aria-expanded={!hidden}
                    onClick={() => toggleGroup(group.key)}
                  >
                    <ChevronRight
                      className={`size-3.5 shrink-0 transition-transform ${hidden ? "" : "rotate-90"}`}
                    />
                    <FolderClosed className="size-4 shrink-0 text-indigo-500" />
                    <span dir="auto" className="min-w-0 flex-1 truncate">
                      {group.label}
                    </span>
                    <span className="max-w-[32%] truncate text-[10px] font-medium text-slate-500 dark:text-slate-400">
                      {group.machine}
                    </span>
                    <span className="tabular-nums text-slate-500">
                      {group.rows.length}
                    </span>
                  </button>
                ) : group.label ? (
                  <h2
                    className={`flex items-center gap-2 px-3 pt-3 pb-2 text-xs font-semibold ${group.key === "waiting" ? "text-podium-status" : "text-slate-600 dark:text-slate-300"}`}
                  >
                    {group.label}
                    <span className="tabular-nums">{group.rows.length}</span>
                  </h2>
                ) : null}
                {!hidden && (
                  <ul
                    className={
                      group.key === "waiting"
                        ? "space-y-2"
                        : "divide-y divide-slate-200/70 dark:divide-slate-800"
                    }
                  >
                    {group.rows.map(renderSession)}
                  </ul>
                )}
              </section>
            );
          })
        )}
      </SessionList>

      {recent.length > 0 && (
        <nav
          aria-label="Recently visited"
          className="flex shrink-0 items-center gap-1 border-t border-slate-200 px-2 py-1.5 text-xs dark:border-slate-800"
        >
          <History
            aria-label="Recent"
            className="mr-0.5 size-4 shrink-0 text-slate-400"
          />
          {recent.map((s) => (
            <button
              type="button"
              key={s.id}
              data-recent={s.id}
              aria-label={`Return to ${s.title} on ${s.endpointName ?? "Local"}`}
              title={s.title}
              onClick={() => onSelectSession(s.id)}
              className={`min-h-9 min-w-0 max-w-[55%] flex-1 truncate rounded-lg px-2 font-medium ${selectedSessionId === s.id ? "bg-indigo-50 text-indigo-700 dark:bg-indigo-950 dark:text-indigo-200" : "bg-slate-100 text-slate-600 hover:text-indigo-700 dark:bg-slate-800 dark:text-slate-300"}`}
            >
              {s.title}
            </button>
          ))}
        </nav>
      )}
      <footer className="flex shrink-0 items-center justify-between gap-1 border-t border-slate-200/80 px-2 py-1 dark:border-slate-800/80">
        <button
          type="button"
          data-doctor-trigger=""
          onClick={onOpenDoctorModal}
          title={
            doctorLabel
              ? `Doctor — ${doctorLabel}`
              : "Doctor: check agent CLIs, storage, and connections"
          }
          aria-label={doctorLabel ? `Doctor (${doctorLabel})` : "Doctor"}
          className={`inline-flex min-h-11 min-w-0 flex-1 items-center justify-between gap-1.5 rounded-lg px-2 py-1 text-xs font-medium transition ${
            doctorHasWarnings
              ? "text-amber-700 hover:bg-amber-50 hover:text-amber-900 dark:text-amber-400 dark:hover:bg-amber-950/50 dark:hover:text-amber-200"
              : "text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800/80 dark:hover:text-slate-100"
          }`}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="relative shrink-0" aria-hidden="true">
              <Activity className="size-3.5" />
              {updateAvailable ? (
                <ArrowUp
                  strokeWidth={3}
                  className="absolute -top-1.5 -right-1 size-3 rounded-full bg-indigo-600 p-px text-white ring-1 ring-white dark:ring-slate-900"
                />
              ) : doctorHasWarnings ? (
                <span
                  data-testid="doctor-warning-dot"
                  className="absolute -top-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-amber-500 ring-1 ring-white dark:ring-slate-900"
                />
              ) : null}
            </span>
            <span className="truncate">Doctor</span>
          </span>
          {!doctorHasWarnings && installedAgentCount > 0 && (
            <span className="shrink-0 text-xs text-slate-400 dark:text-slate-500">
              {installedAgentCount}{" "}
              {installedAgentCount === 1 ? "agent" : "agents"}
            </span>
          )}
        </button>

        {onOpenEndpointsModal && (
          <button
            type="button"
            data-endpoints-trigger=""
            onClick={onOpenEndpointsModal}
            title={
              enabledEndpoints.length > 0
                ? `Endpoints — manage remote Agent Maestro hosts (${onlineEndpointCount}/${enabledEndpoints.length} online)`
                : "Endpoints — manage remote Agent Maestro hosts"
            }
            aria-label="Manage remote Agent Maestro endpoints"
            className={`relative inline-flex min-h-11 shrink-0 items-center justify-center rounded-lg text-xs font-medium text-slate-600 transition hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800/80 dark:hover:text-slate-100 ${
              enabledEndpoints.length > 0
                ? "gap-1.5 px-2 py-1"
                : "size-11 p-1.5"
            }`}
          >
            <Server className="size-4 shrink-0" />
            {actionRequiredEndpoints.length > 0 && (
              <span
                data-testid="endpoints-attention-dot"
                aria-hidden="true"
                className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-red-500 ring-1 ring-white dark:ring-slate-900"
              />
            )}
            {enabledEndpoints.length > 0 && (
              <span
                data-testid="endpoints-online-count"
                className="rounded bg-slate-100 px-1 text-[10px] font-medium tabular-nums text-slate-600 dark:bg-slate-800 dark:text-slate-300"
              >
                {onlineEndpointCount}/{enabledEndpoints.length}
              </span>
            )}
          </button>
        )}

        {onOpenNotificationsModal && (
          <button
            type="button"
            data-notifications-trigger=""
            onClick={onOpenNotificationsModal}
            title={
              notificationBellStatus === "active"
                ? "Remote Notifications (Active)"
                : notificationBellStatus === "muted"
                  ? "Remote Notifications (Muted)"
                  : notificationBellStatus === "attention"
                    ? "Remote Notifications (Needs attention)"
                    : "Remote Notifications & PWA"
            }
            aria-label={
              notificationBellStatus === "active"
                ? "Remote Notifications (Active)"
                : notificationBellStatus === "muted"
                  ? "Remote Notifications (Muted)"
                  : notificationBellStatus === "attention"
                    ? "Remote Notifications (Needs attention)"
                    : "Remote Notifications"
            }
            className="relative inline-flex size-11 shrink-0 items-center justify-center rounded-lg p-1.5 text-slate-600 transition hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800/80 dark:hover:text-slate-100"
          >
            {notificationBellStatus === "muted" ? (
              <BellOff className="size-4 shrink-0" />
            ) : (
              <Bell className="size-4 shrink-0" />
            )}
            {notificationBellStatus === "active" && (
              <span
                data-testid="notifications-dot-active"
                aria-hidden="true"
                className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-indigo-500"
              />
            )}
            {notificationBellStatus === "attention" && (
              <span
                data-testid="notifications-dot-attention"
                aria-hidden="true"
                className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-amber-500"
              />
            )}
          </button>
        )}
      </footer>
      {activeRowMenuSession && openRowMenu && (
        <SessionActionMenuSurface
          open
          mode="popover"
          anchor={
            openRowMenu.pointX !== undefined && openRowMenu.pointY !== undefined
              ? { pointX: openRowMenu.pointX, pointY: openRowMenu.pointY }
              : undefined
          }
          triggerElement={openRowMenu.triggerEl}
          model={buildRowMenuModel(activeRowMenuSession)}
          onClose={(restoreFocus) => {
            const trigger = openRowMenu.triggerEl;
            setOpenRowMenu(null);
            if (!restoreFocus) {
              pendingMenuFocusRef.current = null;
              return;
            }
            if (trigger?.isConnected) {
              trigger.focus({ preventScroll: true });
            }
          }}
        />
      )}
    </aside>
  );
}
