import { ShieldAlert, X } from "lucide-react";
import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { notificationRequests } from "../../src/agents/interactionSignals";
import {
  ApiError,
  clearSessionQueue,
  createEndpoint,
  createSession,
  deleteEndpoint,
  deletePushSubscription,
  deleteSession,
  deleteSessionQueueItem,
  discoverDevTunnels,
  enqueueSessionMessage,
  exportFleetManifest,
  fetchAgentConfigOptions,
  fetchAgents,
  fetchAuthStatus,
  fetchEndpoints,
  fetchNotificationsConfig,
  fetchPodiumSettings,
  fetchPodiumWorkspaces,
  fetchSession,
  fetchSessionConfigOptions,
  fetchSessionQueue,
  fetchSessions,
  forkSession,
  generateClientRequestId,
  getGlobalEventsUrl,
  getSessionEventsStreamUrl,
  getTaskEventsStreamUrl,
  importFleetManifest,
  installClaudeHook,
  interruptSessionTurn,
  isAuthOrOriginError,
  logoutSession,
  lookupPushSubscription,
  renameSession,
  reorderSessionQueue,
  respondToInteraction,
  resumeSessionQueue,
  sendSessionMessage,
  stopSessionTask,
  testCandidateEndpoint,
  testSavedEndpoint,
  uninstallClaudeHook,
  updateEndpoint,
  updateFleetAwayMode,
  updatePodiumSettings,
  updateSessionConfig,
  updateSessionQueueItem,
  upsertPushSubscription,
  wakeOfflineEndpoints,
} from "./api";
import { ActivityDrawer } from "./components/ActivityDrawer";
// A resumed PWA must be able to open Doctor even after an upgrade removes old chunks.
import { DoctorModal } from "./components/DoctorModal";
import { LoginScreen } from "./components/LoginScreen";
import {
  NewChatPane,
  type RestoredDraftState,
  purgeEndpointDraftStorage,
} from "./components/NewChatPane";
import {
  ResourcePreview,
  useResourcePreview,
} from "./components/ResourcePreview";
import {
  DeleteSessionDialog,
  ForkSessionDialog,
  type ResolvedSessionOwner,
  getSessionHostStatus,
  resolveSessionOwner,
} from "./components/SessionActionMenu";
import { SessionSidebar } from "./components/SessionSidebar";
import type { TaskTranscriptTarget } from "./components/TranscriptItem";
import {
  type ChildTranscriptViewProps,
  TranscriptPane,
} from "./components/TranscriptPane";
import { type PreviewLink, PreviewLinks } from "./components/previewLinks";
import { ReplyDrafts } from "./components/replyDrafts";
import {
  excludedEndpoints,
  mergeSessionFields,
  mergeSessionSnapshot,
  startSessionScan,
  upsertSession,
} from "./components/sessionList";
import {
  type PendingTarget,
  type SessionProgress,
  applyProgress,
  nextPending,
} from "./components/sessionViews";
import { useEarlierTurns } from "./components/useEarlierTurns";
import { useExternalReply } from "./components/useExternalReply";
import { useModelPreferences } from "./components/useModelPreferences";
import { usePodiumUpdate } from "./components/usePodiumUpdate";
import {
  readSelectedSessionFromUrl,
  useSessionHistory,
} from "./components/useSessionHistory";
import { useSessionPins } from "./components/useSessionPins";
import { useSessionStartup } from "./components/useSessionStartup";
import type { ReadingPosition } from "./components/useTranscriptScroll";
import type { ActivityMemory } from "./components/useTurnActivity";
import { useTheme } from "./theme";
import { type OutcomeHistory, mergeOutcomes } from "./turnOutcomes";
import {
  type AgentId,
  type AgentInfo,
  type AuthStatus,
  type ConnectionState,
  type CreateEndpointInput,
  type CreateSessionInput,
  type EndpointPublicView,
  type EndpointRemovedEvent,
  type EndpointSessionsSyncEvent,
  type EndpointStatus,
  type EndpointStatusEvent,
  type EndpointsListResponse,
  type FleetAwayModeHostResult,
  type FleetManifest,
  type InteractionReply,
  type InteractionResolution,
  type NotificationPreferences,
  type PeerStreamErrorEvent,
  type PendingInteraction,
  type PodiumNodeInfo,
  type PodiumSettings,
  type PodiumWorkspacesResponse,
  type PushSubscriptionPublicView,
  type ResumeSessionQueueInput,
  type SendMessageMode,
  type SessionConfig,
  type SessionConfigOptions,
  type SessionDelta,
  type SessionQueueSnapshot,
  type SessionTask,
  type SessionTaskSnapshot,
  type TurnOutcome,
  type UnifiedEvent,
  type UnifiedSession,
  type UpdateEndpointInput,
  type UpdateSessionConfigInput,
  getEndpointIdFromSessionId,
  getSessionEndpointId,
  hasActiveManagedBackgroundWork,
  isConfirmedSubagentSession,
  isTurnOpener,
  normalizeSessionTitle,
} from "./types";
import { isEndpointOffline } from "./utils/endpointHealth";
import { mergeEndpointSnapshot } from "./utils/endpointSnapshot";
import {
  type PodiumAlertKind,
  buildRedactedNotificationContent,
  computeRedactedNotificationTag,
  deriveNotificationBellStatus,
  detectNotificationCapabilities,
  extractAgentIdFromSessionId,
  extractPushSubscriptionKeys,
  getExistingPodiumSwRegistration,
  getSubscriptionApplicationServerKeyB64,
  isNotificationExcludedSession,
  isPushSubscriptionHealthyAndActive,
  isSafePodiumSessionId,
  readBrowserFallbackEnabled,
  readBrowserFallbackPrefs,
  readSharedLastSyncedEndpoint,
  readStoredPushSubscriptionId,
  writeBrowserFallbackEnabled,
  writeBrowserFallbackPrefs,
  writeLastSyncedEndpoint,
  writeStoredPushSubscriptionId,
} from "./utils/notifications";

const EndpointsModal = lazy(() =>
  import("./components/EndpointsModal").then((m) => ({
    default: m.EndpointsModal,
  })),
);
const NotificationsModal = lazy(() =>
  import("./components/NotificationsModal").then((m) => ({
    default: m.NotificationsModal,
  })),
);
const RemoteApprovalModal = lazy(() =>
  import("./components/RemoteApprovalModal").then((m) => ({
    default: m.RemoteApprovalModal,
  })),
);

const BANNER_DISMISSED_KEY = "podium.keylessBannerDismissed";
const AGENT_CONFIG_CACHE_TTL_MS = 60_000;
const FORK_IDEMPOTENCY_TTL_MS = 2 * 60 * 1000;
const STATUS_TOAST_DISMISS_MS = 3_500;
const VISIBILITY_WAKE_THROTTLE_MS = 5_000;

interface ActiveForkDialog {
  session: UnifiedSession;
  primaryNodeId: string;
  owner: ResolvedSessionOwner;
  title: string;
  submitting: boolean;
  error: { message: string; sessionId?: string } | null;
}

interface ActiveDeleteDialog {
  session: UnifiedSession;
  primaryNodeId: string;
  owner: ResolvedSessionOwner;
  hasUnsentDraft: boolean;
  backgroundWarningConfirmedByServer?: boolean;
  submitting: boolean;
  error: string | null;
  focusFallbackNextId: string | null;
  focusFallbackPrevId: string | null;
}

interface OptimisticUserMessage {
  sessionId: string;
  endpointId?: string;
  text: string;
  agentId: AgentId;
  cwd: string;
  config?: SessionConfig;
}

interface ChildTranscriptEntry {
  viewKey: string;
  parentSessionId: string;
  ownerNodeId?: string;
  ownerSessionId: string;
  taskId: string;
  label: string;
  detail?: string;
  childSessionId?: string;
  originCallId?: string;
  /** True when opened from the Activity drawer where the user may not have scrolled near the spawn call. */
  fallbackJumpToOriginCall?: boolean;
}

const MAX_CHILD_STACK_DEPTH = 12;

function deriveChildLiveStatusFromEvents(
  childEvents: readonly UnifiedEvent[],
  fallbackState: "running" | "terminal" | "unknown",
  replayHeadSeq?: number,
): "running" | "idle" | "error" {
  let status: "running" | "idle" | "error" | undefined;
  let hasLiveTurnActivity = false;
  const openCalls = new Set<string>();
  for (const ev of childEvents) {
    const isLivePostReplay =
      replayHeadSeq !== undefined && ev.seq > replayHeadSeq;
    if (ev.type === "turn_status") {
      if (ev.status === "error" || Boolean(ev.error)) {
        status = "error";
        hasLiveTurnActivity = false;
        openCalls.clear();
      } else if (ev.status === "idle") {
        status = ev.completion?.outcome === "failed" ? "error" : "idle";
        hasLiveTurnActivity = false;
        openCalls.clear();
      } else if (ev.status === "running") {
        status = "running";
      }
    } else if (ev.type === "tool_call") {
      openCalls.add(ev.callId);
      if (status === "idle" || status === "error") {
        status = undefined;
      }
      if (isLivePostReplay) {
        hasLiveTurnActivity = true;
      }
    } else if (ev.type === "tool_result") {
      openCalls.delete(ev.callId);
    } else if (ev.type === "assistant_thinking" || isTurnOpener(ev)) {
      // Drivers such as Claude Code and Antigravity resume a settled child
      // with a new prompt / thinking / tool call without emitting
      // `turn_status: running`. Clear any earlier settled status so newer
      // live work is not masked by turn 1's terminal status.
      if (status === "idle" || status === "error") {
        status = undefined;
      }
      if (isLivePostReplay) {
        hasLiveTurnActivity = true;
      }
    } else if (ev.type === "assistant_text" && ev.phase === "final") {
      // A final assistant answer after tools have finished indicates the child
      // turn settled even when the driver omits an explicit `turn_status: idle`
      // record (e.g. older/partial sidechains). A subsequent turn opener,
      // thinking event, `tool_call`, or `turn_status: running` clears this.
      if (openCalls.size === 0 && status !== "error") {
        status = "idle";
        hasLiveTurnActivity = false;
      }
    }
  }
  if (status === "running") return "running";
  if (status === "error") return "error";
  if (status === "idle") return "idle";
  if (hasLiveTurnActivity) return "running";
  if (openCalls.size > 0 && fallbackState === "running") return "running";
  return fallbackState === "running" ? "running" : "idle";
}

function safeChildTaskIdFallback(nativeId: string): string {
  const cleaned = nativeId.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+/, "");
  const base = cleaned || "task";
  const prefix = "sub-";
  const maxBody = 96 - prefix.length;
  return `${prefix}${base.slice(0, maxBody)}`;
}

function isEndpointStatusDegraded(status: EndpointStatus | undefined): boolean {
  return (
    status === "disabled" ||
    status === "auth_error" ||
    status === "secret_locked" ||
    status === "unreachable" ||
    status === "node_mismatch" ||
    status === "auth_required_unconfirmed"
  );
}

function mergeSessionQueueSnapshot(
  prev: SessionQueueSnapshot | null,
  incoming: SessionQueueSnapshot,
  source: "sse" | "http",
): SessionQueueSnapshot {
  if (!prev || prev.sessionId !== incoming.sessionId) {
    return incoming;
  }
  if (incoming.generation === prev.generation) {
    return incoming.revision >= prev.revision ? incoming : prev;
  }
  return source === "sse" ? incoming : prev;
}

export function mergeSessionTaskSnapshot(
  prev: SessionTaskSnapshot | null,
  incoming: SessionTaskSnapshot,
): SessionTaskSnapshot {
  if (!prev || prev.sessionId !== incoming.sessionId) {
    return incoming;
  }
  if (incoming.generation === prev.generation) {
    return incoming.revision >= prev.revision ? incoming : prev;
  }
  return incoming;
}

/**
 * Retires runtime-only liveness and stop controls on SSE disconnect or stream
 * reset until a fresh `task_state` snapshot arrives from the live stream.
 */
export function downgradeTaskSnapshotOnDisconnect(
  prev: SessionTaskSnapshot | null,
): SessionTaskSnapshot | null {
  if (!prev) {
    return null;
  }
  let changed = false;
  const tasks = prev.tasks.map((task) => {
    const needsDowngrade =
      task.state === "running" && task.stateEvidence === "runtime";
    const needsRetireStop = task.capabilities.stop;
    if (!needsDowngrade && !needsRetireStop) {
      return task;
    }
    changed = true;
    return {
      ...task,
      ...(needsDowngrade
        ? { state: "unknown" as const, stateEvidence: "inferred" as const }
        : {}),
      capabilities: {
        ...task.capabilities,
        stop: false,
      },
    };
  });
  const unverifiedFromCounts =
    prev.counts.backgroundRunning + prev.counts.subagentsRunning;
  const truncatedActiveToDowngrade = prev.truncatedActive ?? 0;
  const countsNeedDowngrade =
    unverifiedFromCounts > 0 ||
    prev.counts.evidence === "runtime" ||
    truncatedActiveToDowngrade > 0;
  if (!changed && !countsNeedDowngrade) {
    return prev;
  }
  const nextTruncatedUnknown =
    (prev.truncatedUnknown ?? 0) + truncatedActiveToDowngrade;
  const { truncatedActive: _clearedTruncatedActive, ...rest } = prev;
  return {
    ...rest,
    counts: {
      backgroundRunning: 0,
      subagentsRunning: 0,
      unknown: prev.counts.unknown + unverifiedFromCounts,
      evidence: "transcript",
    },
    ...(nextTruncatedUnknown > 0
      ? { truncatedUnknown: nextTruncatedUnknown }
      : {}),
    tasks,
  };
}

export function App() {
  const { theme, resolvedTheme, cycleTheme } = useTheme();
  const [authStatus, setAuthStatus] = useState<
    AuthStatus | "unavailable" | null
  >(null);
  const authEpoch = useRef(0);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [agentsByEndpoint, setAgentsByEndpoint] = useState<
    Record<string, AgentInfo[]>
  >({});
  const [localNode, setLocalNode] = useState<PodiumNodeInfo | null>(null);
  const [endpoints, setEndpoints] = useState<EndpointPublicView[]>([]);
  const [endpointAccess, setEndpointAccess] =
    useState<
      Pick<EndpointsListResponse, "federationAllowed" | "federationReason">
    >();
  // Guard against a rolled-back pre-GA host returning a non-GA federation denial
  // (e.g. `federationReason: "disabled"`) so the browser hides peer controls
  // instead of showing a misleading "Admin API Key required" alert.
  const hostFederationUnsupported = Boolean(
    endpointAccess &&
    !endpointAccess.federationAllowed &&
    endpointAccess.federationReason !== "admin_key_required",
  );
  const showEndpoints = Boolean(endpointAccess) && !hostFederationUnsupported;
  const [selectedEndpointFilter, setSelectedEndpointFilter] =
    useState<string>("all");
  const [newChatEndpointId, setNewChatEndpointId] = useState<string>("local");
  const [remoteAgentsError, setRemoteAgentsError] = useState<string | null>(
    null,
  );
  const [endpointsModalOpen, setEndpointsModalOpen] = useState(false);
  const [tunnelAuthVersion, setTunnelAuthVersion] = useState(0);
  const lastTunnelAuthFallbackAtRef = useRef(0);
  const pendingTunnelAuthFallbackRef = useRef(false);
  const pendingTunnelAuthReadyRef = useRef(false);
  const bumpTunnelAuthFallback = useCallback(() => {
    const now = Date.now();
    if (now - lastTunnelAuthFallbackAtRef.current < 10_000) {
      return;
    }
    lastTunnelAuthFallbackAtRef.current = now;
    setTunnelAuthVersion((n) => n + 1);
  }, []);
  const [peerStreamError, setPeerStreamError] = useState<{
    sessionId: string;
    code: string;
    message: string;
  } | null>(null);
  const [streamRetryNonce, setStreamRetryNonce] = useState(0);
  const [liveRetryNonce, setLiveRetryNonce] = useState(0);
  const [showSubagents, setShowSubagents] = useState(false);
  const showSubagentsRef = useRef(showSubagents);
  showSubagentsRef.current = showSubagents;
  const [sessions, setSessions] = useState<UnifiedSession[]>([]);
  const [pinRevision, reloadPins] = useState(0);
  const [pendingTargets, setPendingTargets] = useState<PendingTarget[]>([]);
  const [pendingTarget, setPendingTarget] = useState<PendingTarget>();
  const streamObserver = useRef<((row: UnifiedSession) => void) | null>(null);
  const scan = useRef<ReturnType<typeof startSessionScan> | null>(null);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    () => readSelectedSessionFromUrl(),
  );
  const [newChatView, setNewChatView] = useState<"closed" | "form" | "list">(
    "closed",
  );
  const isCreatingChat = newChatView === "form";
  // A notification can hold an older select callback while the user edits New Chat.
  const hasNewChatPrompt = useRef(false);
  const setHasNewChatPrompt = useCallback((hasPrompt: boolean) => {
    hasNewChatPrompt.current = hasPrompt;
  }, []);
  // A detour changes the navigation epoch but leaves this form and its retry ID alive.
  const newChatGeneration = useRef(0);
  useLayoutEffect(() => {
    if (newChatView === "closed") {
      newChatGeneration.current++;
      hasNewChatPrompt.current = false;
    }
  }, [newChatView]);
  const newChatVisible = useRef(isCreatingChat);
  newChatVisible.current = isCreatingChat;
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
  const [forkDialog, setForkDialog] = useState<ActiveForkDialog | null>(null);
  const [deleteDialog, setDeleteDialog] = useState<ActiveDeleteDialog | null>(
    null,
  );
  const [forkFallbackError, setForkFallbackError] = useState<{
    sessionId: string;
    message: string;
    forkedSessionId?: string;
  } | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const statusNoticeTimerRef = useRef<number | undefined>(undefined);
  const forkDialogRef = useRef<ActiveForkDialog | null>(null);
  forkDialogRef.current = forkDialog;
  const deleteDialogRef = useRef<ActiveDeleteDialog | null>(null);
  deleteDialogRef.current = deleteDialog;
  const authResetVersionRef = useRef(0);
  const forkRequestSeqRef = useRef(0);
  const deleteRequestSeqRef = useRef(0);
  const pruneDeletedPinsRef = useRef<(ids: readonly string[]) => void>(
    () => undefined,
  );
  const clearPrunedSessionIdRef = useRef<(id: string) => void>(() => undefined);
  const dismissSessionOsNotificationsRef = useRef<
    (sessionId: string | null) => void
  >(() => undefined);
  const announceStatus = useCallback((message: string) => {
    window.clearTimeout(statusNoticeTimerRef.current);
    setStatusNotice(message);
    statusNoticeTimerRef.current = window.setTimeout(() => {
      setStatusNotice(null);
      statusNoticeTimerRef.current = undefined;
    }, STATUS_TOAST_DISMISS_MS);
  }, []);
  useEffect(
    () => () => {
      window.clearTimeout(statusNoticeTimerRef.current);
    },
    [],
  );
  const [drafts] = useState(() => new ReplyDrafts());
  const draftIds = useSyncExternalStore(drafts.subscribe, drafts.markers);
  const connectionVersion = useRef(0);
  // Peer status changes can race a successful edit. Only a change of host or access retires it.
  const endpointScope = useRef(0);
  const [identityAttempt, refreshIdentity] = useState(0);
  const [verifiedHosts, verifyHosts] = useState<EndpointsListResponse>();
  const verifiedPrimary = verifiedHosts?.local.nodeId;
  const verifiedPrimaryRef = useRef<string | undefined>(verifiedPrimary);
  verifiedPrimaryRef.current = verifiedPrimary;
  const peerKey = JSON.stringify(
    endpoints.map((e) => [e.id, e.nodeId, e.enabled]).sort(),
  );
  const currentPrimary = useRef(localNode?.nodeId);
  const signOutChannel = useRef<BroadcastChannel | null>(null);
  const resetFallbackTrackingStateRef = useRef<() => void>(() => undefined);
  useLayoutEffect(() => {
    if (
      currentPrimary.current &&
      localNode &&
      currentPrimary.current !== localNode.nodeId
    ) {
      resetFallbackTrackingStateRef.current();
      connectionVersion.current++;
      authResetVersionRef.current++;
      endpointScope.current++;
      pendingForkRef.current = null;
      pendingTunnelAuthFallbackRef.current = false;
      pendingTunnelAuthReadyRef.current = false;
      removedSessionReasonsRef.current.clear();
      setEndpointsModalOpen(false);
      setForkDialog(null);
      setDeleteDialog(null);
      setForkFallbackError(null);
      setSessionQueue(null);
      setChildStack([]);
      readingPositions.current.clear();
      activityMemory.current.clear();
      // Session IDs and sequence numbers can overlap on a replacement host.
      draftNavEpochRef.current++;
      createdSessionIdsRef.current.clear();
      setNewChatView("closed");
      setRestoredDraft(null);
      selectedSessionIdRef.current = null;
      setSelectedSessionId(null);
      setPendingTarget(undefined);
      setOptimisticUserMessage(null);
      setSessionConfigOptions(null);
      setSessionQueue(null);
      setSessionTaskSnapshot(null);
      setChildStack([]);
      if (verifiedPrimary !== localNode.nodeId) {
        verifiedPrimaryRef.current = undefined;
        verifyHosts(undefined);
        refreshIdentity((n) => n + 1);
      }
    }
    currentPrimary.current = localNode?.nodeId;
    drafts.reconcile(localNode?.nodeId, endpoints);
  }, [localNode, endpoints, drafts, verifiedPrimary]);
  const [history, setHistory] = useState<OutcomeHistory>({ outcomes: [] });
  const subscription = useRef<{
    generation?: string;
    outcomePages?: boolean;
    first?: number;
    reset?: () => void;
  }>({});
  const pageArrived = useCallback((facts: TurnOutcome[], first: number) => {
    const epoch = subscription.current;
    epoch.first = first;
    setHistory((h) =>
      subscription.current === epoch ? mergeOutcomes(h, facts, first) : h,
    );
  }, []);
  const retireStream = useCallback(() => subscription.current.reset?.(), []);
  const [events, setEvents] = useState<UnifiedEvent[]>([]);
  const [transcriptReplay, setTranscriptReplay] = useState<{
    id: string;
    complete: boolean;
  } | null>(null);
  const [replayEpoch, setReplayEpoch] = useState(0);
  const activityMemory = useRef<ActivityMemory>(new Map());
  const readingPositions = useRef(new Map<string, ReadingPosition>());
  const [pendingInteractions, setPendingInteractions] = useState<
    PendingInteraction[]
  >([]);
  const [sessionQueue, setSessionQueue] = useState<SessionQueueSnapshot | null>(
    null,
  );
  const [sessionTaskSnapshot, setSessionTaskSnapshot] =
    useState<SessionTaskSnapshot | null>(null);
  const [childStack, setChildStack] = useState<ChildTranscriptEntry[]>([]);
  const childStackRef = useRef<ChildTranscriptEntry[]>(childStack);
  childStackRef.current = childStack;
  const activeChild = childStack.at(-1) ?? null;
  const activeChildRef = useRef<ChildTranscriptEntry | null>(activeChild);
  activeChildRef.current = activeChild;
  const childViewKey = activeChild?.viewKey ?? null;
  const [childHistory, setChildHistory] = useState<OutcomeHistory>({
    outcomes: [],
  });
  const childSubscription = useRef<{
    generation?: string;
    outcomePages?: boolean;
    first?: number;
    reset?: () => void;
  }>({});
  const childPageArrived = useCallback(
    (facts: TurnOutcome[], first: number) => {
      const epoch = childSubscription.current;
      epoch.first = first;
      setChildHistory((h) =>
        childSubscription.current === epoch
          ? mergeOutcomes(h, facts, first)
          : h,
      );
    },
    [],
  );
  const retireChildStream = useCallback(
    () => childSubscription.current.reset?.(),
    [],
  );
  const [childEvents, setChildEvents] = useState<UnifiedEvent[]>([]);
  const [childReplay, setChildReplay] = useState<{
    viewKey: string;
    complete: boolean;
    replayHeadSeq?: number;
  } | null>(null);
  const [childReplayEpoch, setChildReplayEpoch] = useState(0);
  const [childEventsLoading, setChildEventsLoading] = useState(false);
  const [childConn, setChildConn] = useState<ConnectionState>("offline");
  const [childStreamError, setChildStreamError] = useState<{
    viewKey: string;
    code: string;
    message: string;
  } | null>(null);
  const [childTaskSnapshot, setChildTaskSnapshot] =
    useState<SessionTaskSnapshot | null>(null);
  const [childStreamRetryNonce, setChildStreamRetryNonce] = useState(0);
  const childHighestSeqRef = useRef(0);
  const prevChildViewKeyRef = useRef<string | null>(null);
  const childViewSeqRef = useRef(0);
  const retireChildViewKeys = useCallback(
    (entries: readonly ChildTranscriptEntry[]) => {
      for (const entry of entries) {
        readingPositions.current.delete(entry.viewKey);
        activityMemory.current.delete(entry.viewKey);
      }
    },
    [],
  );
  const applySessionQueue = useCallback(
    (incoming: SessionQueueSnapshot, source: "sse" | "http") => {
      if (incoming.sessionId !== selectedSessionIdRef.current) {
        return;
      }
      setSessionQueue((prev) =>
        mergeSessionQueueSnapshot(prev, incoming, source),
      );
    },
    [],
  );
  const applySessionTaskSnapshot = useCallback(
    (incoming: SessionTaskSnapshot) => {
      if (incoming.sessionId !== selectedSessionIdRef.current) {
        return;
      }
      setSessionTaskSnapshot((prev) =>
        mergeSessionTaskSnapshot(prev, incoming),
      );
    },
    [],
  );
  const resolveStreamRequest = useRef<
    ((request: PendingInteraction) => void) | null
  >(null);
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
  const [remoteModalInitialEndpointId, setRemoteModalInitialEndpointId] =
    useState<string | undefined>(undefined);
  const [remoteModalInitialFleetResults, setRemoteModalInitialFleetResults] =
    useState<FleetAwayModeHostResult[] | null>(null);
  const [remoteModalReturnFocusSelector, setRemoteModalReturnFocusSelector] =
    useState<string | undefined>(undefined);
  const [doctorModalOpen, setDoctorModalOpen] = useState(false);
  const [doctorInitialEndpointId, setDoctorInitialEndpointId] =
    useState<string>("local");
  const [notificationsModalOpen, setNotificationsModalOpen] = useState(false);
  const [currentPushSub, setCurrentPushSub] =
    useState<PushSubscriptionPublicView | null>(null);
  const [pushVapidMismatch, setPushVapidMismatch] = useState(false);
  const [pushNeedsReSync, setPushNeedsReSync] = useState(false);
  const [notifPermission, setNotifPermission] = useState<
    NotificationPermission | "unsupported"
  >(() => detectNotificationCapabilities().permission);
  const [fallbackEnabled, setFallbackEnabled] = useState<boolean>(() =>
    readBrowserFallbackEnabled(),
  );
  const [fallbackPrefs, setFallbackPrefs] = useState<NotificationPreferences>(
    () => readBrowserFallbackPrefs(),
  );
  const [bannerDismissed, setBannerDismissed] = useState(() => {
    try {
      return window.localStorage.getItem(BANNER_DISMISSED_KEY) === "1";
    } catch {
      return false;
    }
  });

  const highestSeqRef = useRef(0);
  const initialReplayComplete = useRef(false);
  const startupProgress = useRef<(() => void) | null>(null);
  const latestTurnId = useRef<string | undefined>(undefined);
  const awaitingTurnPrompt = useRef(false);
  const prevStreamSessionIdRef = useRef<string | null>(null);
  const envRefreshEpochRef = useRef(0);
  const sessionTitleVersionRef = useRef<Map<string, number>>(new Map());
  const sessionConfigVersionRef = useRef<Map<string, number>>(new Map());
  const inFlightTitleRenamesRef = useRef<Set<string>>(new Set());
  const inFlightConfigUpdatesRef = useRef<Set<string>>(new Set());
  const configFetchEpochRef = useRef(0);
  const draftNavEpochRef = useRef(0);
  const workspaceFetchEpochRef = useRef(0);
  const agentConfigCacheRef = useRef<
    Record<string, { options: SessionConfigOptions; fetchedAt: number }>
  >({});
  const agentConfigEpochRef = useRef<Record<string, number>>({});
  const endpointsRef = useRef<EndpointPublicView[]>(endpoints);
  endpointsRef.current = endpoints;
  const endpointAccessRef = useRef(endpointAccess);
  endpointAccessRef.current = endpointAccess;
  const globalConnRef = useRef(globalConn);
  globalConnRef.current = globalConn;
  const pendingVisibilityWakeRef = useRef(false);
  const lastVisibilityWakeAtRef = useRef(0);
  const newChatEndpointIdRef = useRef<string>(newChatEndpointId);
  newChatEndpointIdRef.current = newChatEndpointId;
  const deletedEndpointsRef = useRef<Set<string>>(new Set());
  const endpointListMutationVersionRef = useRef(0);
  const remoteAgentsEpochRef = useRef<Record<string, number>>({});
  const removedSessionReasonsRef = useRef<
    Map<string, { reason?: string; removedAt: number; deleted?: boolean }>
  >(new Map());
  const createdSessionIdsRef = useRef<Set<string>>(new Set());
  const forkingSessionIdRef = useRef<string | null>(null);
  const pendingForkRef = useRef<{
    sourceSessionId: string;
    normalizedTitle: string;
    navEpoch: number;
    clientRequestId: string;
    createdAt: number;
    uncertain?: boolean;
  } | null>(null);
  const optimisticUserMessageRef = useRef<OptimisticUserMessage | null>(null);
  optimisticUserMessageRef.current = optimisticUserMessage;
  const restoredDraftSeqRef = useRef(1);
  const currentPushSubRef = useRef<PushSubscriptionPublicView | null>(
    currentPushSub,
  );
  currentPushSubRef.current = currentPushSub;
  const pushVapidMismatchRef = useRef(pushVapidMismatch);
  pushVapidMismatchRef.current = pushVapidMismatch;
  const fallbackEnabledRef = useRef(fallbackEnabled);
  fallbackEnabledRef.current = fallbackEnabled;
  const fallbackPrefsRef = useRef(fallbackPrefs);
  fallbackPrefsRef.current = fallbackPrefs;
  const fallbackNotificationsRef = useRef<Map<string, Notification[]>>(
    new Map(),
  );
  const syncedFallbackPeers = useRef(new Set<string>());
  const fallbackNotifiedRequestsRef = useRef<Set<string>>(new Set());
  const fallbackCooldownsRef = useRef<Map<string, number>>(new Map());
  const fallbackLatestSessionsRef = useRef<Map<string, UnifiedSession>>(
    new Map(),
  );
  const fallbackTurnCompleteTimersRef = useRef<Map<string, number>>(new Map());
  /** True while local SSE has dropped/reconnected and its fresh `loadInitialData()` scan has not yet reconciled pre-disconnect baselines. */
  const fallbackLocalReconnectPendingRef = useRef(false);

  const cancelFallbackTurnCompleteTimer = useCallback((sessionId: string) => {
    const timer = fallbackTurnCompleteTimersRef.current.get(sessionId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      fallbackTurnCompleteTimersRef.current.delete(sessionId);
    }
  }, []);

  const clearAllFallbackTurnCompleteTimers = useCallback(() => {
    for (const timer of fallbackTurnCompleteTimersRef.current.values()) {
      window.clearTimeout(timer);
    }
    fallbackTurnCompleteTimersRef.current.clear();
  }, []);

  const resetFallbackTrackingState = useCallback(() => {
    fallbackLocalReconnectPendingRef.current = false;
    clearAllFallbackTurnCompleteTimers();
    fallbackLatestSessionsRef.current.clear();
  }, [clearAllFallbackTurnCompleteTimers]);
  resetFallbackTrackingStateRef.current = resetFallbackTrackingState;

  const cancelEndpointFallbackTimersOnly = useCallback((endpointId: string) => {
    const prefix = `ep:${endpointId}:`;
    for (const [key, timer] of fallbackTurnCompleteTimersRef.current) {
      if (key.startsWith(prefix)) {
        window.clearTimeout(timer);
        fallbackTurnCompleteTimersRef.current.delete(key);
      }
    }
  }, []);

  const recordFallbackLatestSession = useCallback(
    (session: UnifiedSession) => {
      const map = fallbackLatestSessionsRef.current;
      if (map.has(session.id)) {
        map.delete(session.id);
      }
      map.set(session.id, session);
      while (map.size > 1_000) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        cancelFallbackTurnCompleteTimer(oldest);
        map.delete(oldest);
      }
    },
    [cancelFallbackTurnCompleteTimer],
  );

  const cancelEndpointFallbackTurnCompleteTimers = useCallback(
    (endpointId: string) => {
      cancelEndpointFallbackTimersOnly(endpointId);
      const prefix = `ep:${endpointId}:`;
      for (const key of Array.from(fallbackLatestSessionsRef.current.keys())) {
        if (key.startsWith(prefix)) {
          fallbackLatestSessionsRef.current.delete(key);
        }
      }
    },
    [cancelEndpointFallbackTimersOnly],
  );

  useEffect(
    () => () => {
      clearAllFallbackTurnCompleteTimers();
    },
    [clearAllFallbackTurnCompleteTimers],
  );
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

  const authRetry = useRef<number | undefined>(undefined);
  const checkAuth = useCallback(
    async function refreshAuth(reconnecting = false) {
      window.clearTimeout(authRetry.current);
      const epoch = ++authEpoch.current;
      try {
        const status = await fetchAuthStatus();
        if (authEpoch.current === epoch) {
          if (!status.authenticated) {
            pendingForkRef.current = null;
            pendingTunnelAuthFallbackRef.current = false;
            pendingTunnelAuthReadyRef.current = false;
            removedSessionReasonsRef.current.clear();
            setEndpointsModalOpen(false);
            setForkDialog(null);
            setDeleteDialog(null);
            setForkFallbackError(null);
            setSessionQueue(null);
            setChildStack([]);
            readingPositions.current.clear();
            activityMemory.current.clear();
            connectionVersion.current++;
            authResetVersionRef.current++;
            drafts.clear();
            verifiedPrimaryRef.current = undefined;
            verifyHosts(undefined);
          }
          setAuthStatus(status);
        }
      } catch (error) {
        if (authEpoch.current !== epoch) return;
        // Only a previously verified view reconnects. Preserve its unsent work
        // through a transport or gateway outage. Auth and key-store errors lock it.
        if (
          reconnecting &&
          (error instanceof TypeError ||
            (error instanceof ApiError &&
              (error.status === 502 || error.status === 504)))
        )
          return;
        setAuthStatus("unavailable");
        authRetry.current = window.setTimeout(refreshAuth, 5000);
      }
    },
    [drafts],
  );

  useEffect(() => {
    void checkAuth();
    return () => {
      authEpoch.current++;
      window.clearTimeout(authRetry.current);
    };
  }, [checkAuth]);

  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel("podium:sign-out");
    signOutChannel.current = channel;
    channel.onmessage = () => {
      setAuthStatus(null);
      drafts.clear();
      pendingForkRef.current = null;
      pendingTunnelAuthFallbackRef.current = false;
      pendingTunnelAuthReadyRef.current = false;
      removedSessionReasonsRef.current.clear();
      setEndpointsModalOpen(false);
      setForkDialog(null);
      setDeleteDialog(null);
      setForkFallbackError(null);
      setSessionQueue(null);
      setChildStack([]);
      readingPositions.current.clear();
      activityMemory.current.clear();
      connectionVersion.current++;
      authResetVersionRef.current++;
      verifiedPrimaryRef.current = undefined;
      verifyHosts(undefined);
      refreshIdentity((n) => n + 1);
      void checkAuth();
    };
    return () => {
      signOutChannel.current = null;
      channel.close();
    };
  }, [checkAuth, drafts]);

  const isAuthorized =
    authStatus !== "unavailable" && authStatus?.authenticated === true;
  const signedOut =
    authStatus !== "unavailable" && authStatus?.authenticated === false;
  const { updateAvailable, checkForUpdate } = usePodiumUpdate(
    isAuthorized,
    doctorModalOpen,
  );

  const selectedSessionIdRef = useRef<string | null>(selectedSessionId);
  selectedSessionIdRef.current = selectedSessionId;

  const loadWorkspaces = useCallback(
    async (endpointId = "local") => {
      const epoch = ++workspaceFetchEpochRef.current;
      setWorkspacesLoading(true);
      setWorkspaces(null);
      try {
        const res = await fetchPodiumWorkspaces(
          endpointId !== "local" ? { endpointId } : undefined,
        );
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
    },
    [checkAuth],
  );

  const loadRemoteAgents = useCallback(
    async (endpointId: string, refresh = false) => {
      if (!endpointId || endpointId === "local") {
        setRemoteAgentsError(null);
        return;
      }
      const nextEpoch = (remoteAgentsEpochRef.current[endpointId] ?? 0) + 1;
      remoteAgentsEpochRef.current[endpointId] = nextEpoch;
      setRemoteAgentsError(null);
      try {
        const list = await fetchAgents({ endpointId, refresh });
        if (remoteAgentsEpochRef.current[endpointId] === nextEpoch) {
          setAgentsByEndpoint((prev) => ({ ...prev, [endpointId]: list }));
          setRemoteAgentsError(null);
        }
      } catch (err) {
        if (isAuthOrOriginError(err)) {
          void checkAuth();
        }
        if (remoteAgentsEpochRef.current[endpointId] === nextEpoch) {
          setRemoteAgentsError(
            err instanceof Error
              ? err.message
              : "Failed to load agents from remote endpoint",
          );
        }
        throw err;
      }
    },
    [checkAuth],
  );

  const clearDisabledEndpointSelections = useCallback(
    (endpointId: string) => {
      if (!endpointId || endpointId === "local") {
        return;
      }
      syncedFallbackPeers.current.delete(endpointId);
      cancelEndpointFallbackTurnCompleteTimers(endpointId);
      setSessions((prev) =>
        prev.filter((s) => getSessionEndpointId(s) !== endpointId),
      );
      setSelectedEndpointFilter((prev) => (prev === endpointId ? "all" : prev));
      // An open New Chat keeps its text and prompts for a replacement target.
      setOptimisticUserMessage((prev) =>
        prev &&
        (prev.endpointId === endpointId ||
          getEndpointIdFromSessionId(prev.sessionId) === endpointId)
          ? null
          : prev,
      );
      if (
        getEndpointIdFromSessionId(selectedSessionIdRef.current) === endpointId
      ) {
        if (childStackRef.current.length > 0) {
          retireChildViewKeys(childStackRef.current);
          setChildStack([]);
          announceStatus("Parent session is no longer available");
        }
        selectedSessionIdRef.current = null;
        setSelectedSessionId(null);
        setSessionQueue(null);
        setPeerStreamError(null);
      }
      setForkDialog((prev) =>
        prev && prev.owner.endpointId === endpointId ? null : prev,
      );
      setDeleteDialog((prev) =>
        prev && prev.owner.endpointId === endpointId ? null : prev,
      );
    },
    [
      announceStatus,
      cancelEndpointFallbackTurnCompleteTimers,
      retireChildViewKeys,
    ],
  );

  const purgeEndpointState = useCallback(
    (endpointId: string) => {
      if (!endpointId || endpointId === "local") {
        return;
      }
      syncedFallbackPeers.current.delete(endpointId);
      cancelEndpointFallbackTurnCompleteTimers(endpointId);
      deletedEndpointsRef.current.add(endpointId);
      drafts.dropWhere((id) => getEndpointIdFromSessionId(id) === endpointId);
      purgeEndpointDraftStorage(endpointId);
      for (const id of readingPositions.current.keys()) {
        if (getEndpointIdFromSessionId(id) === endpointId)
          readingPositions.current.delete(id);
      }
      for (const id of activityMemory.current.keys()) {
        if (getEndpointIdFromSessionId(id) === endpointId)
          activityMemory.current.delete(id);
      }
      for (const key of Object.keys(agentConfigCacheRef.current)) {
        if (key.startsWith(`${endpointId}:`)) {
          delete agentConfigCacheRef.current[key];
        }
      }
      setAgentsByEndpoint((prev) => {
        if (!(endpointId in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[endpointId];
        return next;
      });
      clearDisabledEndpointSelections(endpointId);
    },
    [
      cancelEndpointFallbackTurnCompleteTimers,
      clearDisabledEndpointSelections,
      drafts,
    ],
  );

  const restoreDesktopFocusAfterDelete = useCallback(
    (deletedId: string, nextId?: string | null, prevId?: string | null) => {
      if (
        typeof window === "undefined" ||
        typeof document === "undefined" ||
        (typeof window.matchMedia === "function" &&
          window.matchMedia("(width < 48rem)").matches)
      ) {
        return;
      }
      const escapeId = (id: string) =>
        typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(id)
          : id.replace(/["\\]/g, "\\$&");
      window.requestAnimationFrame(() => {
        for (const candidate of [nextId, prevId]) {
          if (!candidate || candidate === deletedId) continue;
          const row = document.querySelector<HTMLElement>(
            `[data-session-row="${escapeId(candidate)}"]`,
          );
          if (row && row.isConnected) {
            row.focus({ preventScroll: true });
            return;
          }
        }
        const firstRow =
          document.querySelector<HTMLElement>("[data-session-row]");
        if (firstRow && firstRow.isConnected) {
          firstRow.focus({ preventScroll: true });
          return;
        }
        const fallback =
          document.querySelector<HTMLElement>(
            'input[aria-label="Filter sessions"]',
          ) ??
          document.querySelector<HTMLElement>(
            'button[aria-label="Search sessions"]',
          );
        fallback?.focus({ preventScroll: true });
      });
    },
    [],
  );

  const dialogOwnerStillMatches = useCallback(
    (
      primaryNodeId: string,
      owner: ResolvedSessionOwner,
      options?: { requireApiKey?: boolean },
    ) => {
      if (primaryNodeId !== currentPrimary.current) {
        return false;
      }
      if (!owner.isRemote) {
        return true;
      }
      if (deletedEndpointsRef.current.has(owner.endpointId)) {
        return false;
      }
      return endpointsRef.current.some(
        (ep) =>
          ep.id === owner.endpointId &&
          ep.enabled &&
          (!options?.requireApiKey || ep.hasApiKey) &&
          ep.nodeId === owner.ownerNodeId,
      );
    },
    [],
  );

  const retireDialogsForConfirmedDelete = useCallback(
    (sessionId: string) => {
      const activeDelete = deleteDialogRef.current;
      if (
        activeDelete &&
        activeDelete.session.id === sessionId &&
        dialogOwnerStillMatches(
          activeDelete.primaryNodeId,
          activeDelete.owner,
          {
            requireApiKey: true,
          },
        )
      ) {
        deleteRequestSeqRef.current += 1;
        setDeleteDialog(null);
        if (activeDelete.submitting) {
          announceStatus("Session deleted");
          restoreDesktopFocusAfterDelete(
            activeDelete.session.id,
            activeDelete.focusFallbackNextId,
            activeDelete.focusFallbackPrevId,
          );
        }
      }
      const activeFork = forkDialogRef.current;
      if (
        activeFork &&
        !activeFork.submitting &&
        activeFork.session.id === sessionId &&
        dialogOwnerStillMatches(activeFork.primaryNodeId, activeFork.owner)
      ) {
        setForkDialog(null);
      }
    },
    [announceStatus, dialogOwnerStillMatches, restoreDesktopFocusAfterDelete],
  );

  const handleDeadSelectedSession = useCallback(
    (
      sessionId: string,
      reason?: string,
      options?: { explicitDelete?: boolean },
    ) => {
      const prevEntry = removedSessionReasonsRef.current.get(sessionId);
      const explicitDelete =
        options?.explicitDelete === true || prevEntry?.deleted === true;
      drafts.dropWhere((id) => id === sessionId);
      readingPositions.current.delete(sessionId);
      activityMemory.current.delete(sessionId);
      removedSessionReasonsRef.current.set(sessionId, {
        reason,
        removedAt: Date.now(),
        ...(explicitDelete ? { deleted: true } : {}),
      });
      createdSessionIdsRef.current.delete(sessionId);
      setSessions((prev) => prev.filter((s) => s.id !== sessionId));
      if (explicitDelete) {
        pruneDeletedPinsRef.current([sessionId]);
        dismissSessionOsNotificationsRef.current(sessionId);
        setPendingTarget((prev) =>
          prev?.sessionId === sessionId ? undefined : prev,
        );
        if (pendingForkRef.current?.sourceSessionId === sessionId) {
          pendingForkRef.current = null;
        }
        setForkFallbackError((prev) =>
          prev &&
          (prev.sessionId === sessionId || prev.forkedSessionId === sessionId)
            ? null
            : prev,
        );
        // Always clear optimisticUserMessageRef on explicit delete (even for non-selected rows).
        if (optimisticUserMessageRef.current?.sessionId === sessionId) {
          optimisticUserMessageRef.current = null;
          setOptimisticUserMessage(null);
        }
      }

      if (selectedSessionIdRef.current !== sessionId) {
        return;
      }
      if (childStackRef.current.length > 0) {
        retireChildViewKeys(childStackRef.current);
        setChildStack([]);
        announceStatus("Parent session is no longer available");
      }
      selectedSessionIdRef.current = null;
      setSelectedSessionId(null);
      setSessionQueue(null);

      const pendingOpt = optimisticUserMessageRef.current;
      if (pendingOpt && pendingOpt.sessionId === sessionId) {
        const targetEp =
          pendingOpt.endpointId ?? getEndpointIdFromSessionId(sessionId);
        optimisticUserMessageRef.current = null;
        setOptimisticUserMessage(null);
        if (explicitDelete) {
          return;
        }
        // Never restore draft onto an endpoint that was deleted or disabled.
        if (
          targetEp !== "local" &&
          !endpointsRef.current.some((ep) => ep.id === targetEp && ep.enabled)
        ) {
          return;
        }
        draftNavEpochRef.current += 1;
        setNewChatEndpointId(targetEp);
        setNewChatView("form");
        setRestoredDraft({
          id: restoredDraftSeqRef.current++,
          endpointId: targetEp,
          agentId: pendingOpt.agentId,
          cwd: pendingOpt.cwd,
          text: pendingOpt.text,
          config: pendingOpt.config,
          error: reason || "Session failed to start before writing history",
        });
        void loadWorkspaces(targetEp);
      }
    },
    [loadWorkspaces, drafts, announceStatus, retireChildViewKeys],
  );

  const requestAgentConfigOptions = useCallback(
    (agentId: AgentId, endpointId = "local") => {
      const cacheKey = `${endpointId}:${agentId}`;
      const cached = agentConfigCacheRef.current[cacheKey];
      if (cached && Date.now() - cached.fetchedAt < AGENT_CONFIG_CACHE_TTL_MS) {
        if (newChatEndpointIdRef.current === endpointId) {
          setAgentConfigOptions((prev) =>
            prev[agentId] === cached.options
              ? prev
              : { ...prev, [agentId]: cached.options },
          );
        }
        return;
      }
      const nextEpoch = (agentConfigEpochRef.current[cacheKey] ?? 0) + 1;
      agentConfigEpochRef.current[cacheKey] = nextEpoch;
      if (cached && newChatEndpointIdRef.current === endpointId) {
        setAgentConfigOptions((prev) => {
          if (!(agentId in prev)) {
            return prev;
          }
          const next = { ...prev };
          delete next[agentId];
          return next;
        });
      }
      if (newChatEndpointIdRef.current === endpointId) {
        setAgentConfigLoading(agentId);
      }
      void fetchAgentConfigOptions(
        agentId,
        endpointId !== "local" ? { endpointId } : undefined,
      )
        .then((opts) => {
          if (agentConfigEpochRef.current[cacheKey] !== nextEpoch) {
            return;
          }
          agentConfigCacheRef.current[cacheKey] = {
            options: opts,
            fetchedAt: Date.now(),
          };
          if (newChatEndpointIdRef.current === endpointId) {
            setAgentConfigOptions((prev) => ({ ...prev, [agentId]: opts }));
          }
        })
        .catch((err) => {
          if (isAuthOrOriginError(err)) {
            void checkAuth();
          }
        })
        .finally(() => {
          if (
            agentConfigEpochRef.current[cacheKey] === nextEpoch &&
            newChatEndpointIdRef.current === endpointId
          ) {
            setAgentConfigLoading((prev) => (prev === agentId ? null : prev));
          }
        });
    },
    [checkAuth],
  );

  const loadInitialData = useCallback(async () => {
    const changes = startSessionScan();
    scan.current = changes;
    const scanStartedAt = Date.now();
    const epoch = ++envRefreshEpochRef.current;
    const originalEndpoints = new Map(
      endpointsRef.current.map((ep) => [ep.id, ep]),
    );
    setSessionsLoading(true);
    try {
      const [agentList, sessionList, settings, endpointsResp] =
        await Promise.all([
          fetchAgents(),
          fetchSessions(50, { includeSubagents: showSubagentsRef.current }),
          fetchPodiumSettings().catch(() => null),
          fetchEndpoints().catch(() => null),
        ]);
      if (envRefreshEpochRef.current !== epoch) {
        return;
      }
      setAgents(agentList);
      if (settings) {
        applyPodiumSettings(settings);
      }

      let machines = endpointsRef.current;
      if (endpointsResp) {
        setLocalNode(endpointsResp.local);
        setEndpointAccess(endpointsResp);
        const reconcile = (live: EndpointPublicView[]) =>
          mergeEndpointSnapshot(
            originalEndpoints,
            live,
            endpointsResp.endpoints,
            deletedEndpointsRef.current,
          );
        machines = reconcile(machines);
        setEndpoints(reconcile);
      }
      const excluded = excludedEndpoints(machines, deletedEndpointsRef.current);
      const changedHost =
        !!currentPrimary.current &&
        !!endpointsResp &&
        endpointsResp.local.nodeId !== currentPrimary.current;
      for (const row of sessionList) {
        const removed = removedSessionReasonsRef.current.get(row.id);
        if (!removed || removed.removedAt < scanStartedAt) {
          removedSessionReasonsRef.current.delete(row.id);
          clearPrunedSessionIdRef.current(row.id);
        }
      }
      setSessions((prev) =>
        mergeSessionSnapshot(prev, sessionList, {
          selected: changedHost ? null : selectedSessionIdRef.current,
          created: changedHost ? new Set() : createdSessionIdsRef.current,
          removed: removedSessionReasonsRef.current,
          excluded,
          changes,
        }),
      );
      const currentSelected = selectedSessionIdRef.current;
      const pendingSelectedLookup =
        Boolean(currentSelected) &&
        !changedHost &&
        !excluded.has(getEndpointIdFromSessionId(currentSelected!)) &&
        !sessionList.some((s) => s.id === currentSelected);
      // Reconcile the synchronous fallback snapshot cache with this fresh scan
      // so a session that transitioned while disconnected cannot compare against
      // a stale pre-disconnect row, while preserving deltas arrived mid-scan.
      if (changedHost) {
        resetFallbackTrackingState();
      } else {
        for (const [id, cached] of Array.from(
          fallbackLatestSessionsRef.current.entries(),
        )) {
          const owner = getSessionEndpointId(cached);
          if (
            !changes.updated.has(id) &&
            !changes.synced.has(owner) &&
            (excluded.has(owner) ||
              removedSessionReasonsRef.current.has(id) ||
              !sessionList.some((row) => row.id === id))
          ) {
            cancelFallbackTurnCompleteTimer(id);
            fallbackLatestSessionsRef.current.delete(id);
          }
        }
        for (const row of sessionList) {
          const owner = getSessionEndpointId(row);
          if (
            !changes.updated.has(row.id) &&
            !changes.synced.has(owner) &&
            !excluded.has(owner) &&
            !removedSessionReasonsRef.current.has(row.id)
          ) {
            if (row.status !== "idle" || isNotificationExcludedSession(row)) {
              cancelFallbackTurnCompleteTimer(row.id);
            }
            recordFallbackLatestSession(row);
          }
        }
        if (!pendingSelectedLookup) {
          fallbackLocalReconnectPendingRef.current = false;
        }
      }
      if (pendingSelectedLookup && currentSelected) {
        try {
          const fetched = await fetchSession(currentSelected);
          if (envRefreshEpochRef.current !== epoch) {
            return;
          }
          if (
            selectedSessionIdRef.current === currentSelected &&
            !excludedEndpoints(
              endpointsRef.current,
              deletedEndpointsRef.current,
            ).has(getEndpointIdFromSessionId(currentSelected)) &&
            !removedSessionReasonsRef.current.has(fetched.id)
          ) {
            if (!changes.updated.has(currentSelected)) {
              recordFallbackLatestSession(fetched);
            }
            setSessions((prev) => {
              const live = prev.find((s) => s.id === currentSelected);
              if (
                fetched.id !== currentSelected ||
                changes.updated.has(currentSelected)
              )
                return prev;
              return upsertSession(
                prev,
                mergeSessionFields(fetched, live, changes),
              );
            });
          }
          fallbackLocalReconnectPendingRef.current = false;
        } catch (err) {
          if (envRefreshEpochRef.current !== epoch) {
            return;
          }
          if (isAuthOrOriginError(err)) {
            void checkAuth();
          } else if (
            err instanceof ApiError &&
            err.status === 404 &&
            err.code !== "endpoint_feature_unsupported" &&
            selectedSessionIdRef.current === currentSelected &&
            !changes.updated.has(currentSelected)
          ) {
            handleDeadSelectedSession(currentSelected);
            fallbackLocalReconnectPendingRef.current = false;
          }
        }
      }
    } catch (err) {
      if (isAuthOrOriginError(err)) {
        void checkAuth();
      }
    } finally {
      if (scan.current === changes) {
        scan.current = null;
        setSessionsLoading(false);
      }
    }
  }, [
    checkAuth,
    applyPodiumSettings,
    cancelFallbackTurnCompleteTimer,
    handleDeadSelectedSession,
    recordFallbackLatestSession,
    resetFallbackTrackingState,
  ]);

  // A suspended tab can miss a terminal event without EventSource reporting an error.
  // Recreate both subscriptions, keeping the transcript cursor and draft receipts.
  const refreshLiveSession = useCallback(() => {
    fallbackLocalReconnectPendingRef.current = true;
    clearAllFallbackTurnCompleteTimers();
    fallbackLatestSessionsRef.current.clear();
    connectionVersion.current++;
    verifiedPrimaryRef.current = undefined;
    verifyHosts(undefined);
    setGlobalConn("reconnecting");
    setLiveRetryNonce((n) => n + 1);
  }, [clearAllFallbackTurnCompleteTimers]);

  // Initial fetch + global SSE stream for session list updates.
  useEffect(() => {
    if (!isAuthorized) {
      resetFallbackTrackingState();
      envRefreshEpochRef.current++;
      setEndpointAccess(undefined);
      setLiveRetryNonce(0);
      setNewChatView("closed");
      setRestoredDraft(null);
      verifiedPrimaryRef.current = undefined;
      verifyHosts(undefined);
      setGlobalConn("offline");
      lastSettingsRef.current = null;
      setPodiumSettings(null);
      return;
    }

    // On deliberate recovery, subscribe before scanning to avoid missing local deltas.
    if (liveRetryNonce === 0) void loadInitialData();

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
          connectionVersion.current++;
          verifiedPrimaryRef.current = undefined;
          verifyHosts(undefined);
          refreshIdentity((n) => n + 1);
          setGlobalConn("connected");
          reloadPins((n) => n + 1);
          if (hasConnectedOnce || liveRetryNonce > 0) {
            void loadInitialData();
            // Defer fallback retry until the identity probe verifies this stream
            // still belongs to the same Primary (avoiding auto-retries against a
            // replacement host after port handoff).
            pendingTunnelAuthFallbackRef.current = true;
          }
          void checkForUpdate();
          hasConnectedOnce = true;
        }
      };

      const handleDelta = (raw: MessageEvent) => {
        try {
          const delta = JSON.parse(raw.data) as SessionDelta;
          if (delta.type === "session_upsert" && delta.session) {
            const incoming = delta.session;
            const epId = getSessionEndpointId(incoming);
            if (epId !== "local" && deletedEndpointsRef.current.has(epId)) {
              return;
            }
            scan.current?.updated.add(incoming.id);
            streamObserver.current?.(incoming);
            removedSessionReasonsRef.current.delete(incoming.id);
            clearPrunedSessionIdRef.current(incoming.id);
            const cachedPrev = fallbackLatestSessionsRef.current.get(
              incoming.id,
            );
            const prevSession =
              cachedPrev ??
              sessionsRef.current.find((s) => s.id === incoming.id);
            // If local SSE dropped and the post-reconnect HTTP snapshot has not
            // finished yet, a pre-disconnect `sessionsRef` row cannot safely serve
            // as a completion baseline until either a fresh snapshot or a live
            // delta on this connection re-establishes it in `fallbackLatestSessionsRef`.
            const fallbackPrev =
              epId === "local" &&
              fallbackLocalReconnectPendingRef.current &&
              !cachedPrev
                ? undefined
                : prevSession;
            recordFallbackLatestSession(incoming);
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
            setSessions((prev) => upsertSession(prev, incoming));
            maybeShowForegroundFallbackAlertRef.current(fallbackPrev, incoming);
          } else if (delta.type === "session_removed") {
            sessionTitleVersionRef.current.set(
              delta.sessionId,
              (sessionTitleVersionRef.current.get(delta.sessionId) ?? 0) + 1,
            );
            sessionConfigVersionRef.current.set(
              delta.sessionId,
              (sessionConfigVersionRef.current.get(delta.sessionId) ?? 0) + 1,
            );
            cancelFallbackTurnCompleteTimer(delta.sessionId);
            const prevRemoved =
              fallbackLatestSessionsRef.current.get(delta.sessionId) ??
              sessionsRef.current.find((s) => s.id === delta.sessionId);
            fallbackLatestSessionsRef.current.delete(delta.sessionId);
            if (delta.reason) {
              maybeShowForegroundFallbackRemovedErrorRef.current(
                delta.sessionId,
                prevRemoved,
              );
            }
            const explicitDelete =
              delta.deleted === true ||
              removedSessionReasonsRef.current.get(delta.sessionId)?.deleted ===
                true;
            if (explicitDelete) {
              retireDialogsForConfirmedDelete(delta.sessionId);
            }
            handleDeadSelectedSession(delta.sessionId, delta.reason, {
              explicitDelete,
            });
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

      const handleEndpointStatus = (raw: MessageEvent) => {
        try {
          const ev = JSON.parse(raw.data) as EndpointStatusEvent;
          if (ev.endpointId === "*" && ev.status === "federation_unavailable") {
            setEndpointAccess({
              federationAllowed: false,
              federationReason: "admin_key_required",
            });
            return;
          }
          if (deletedEndpointsRef.current.has(ev.endpointId)) {
            return;
          }
          if (ev.status !== "connected" && ev.status !== "disabled") {
            cancelEndpointFallbackTimersOnly(ev.endpointId);
          }
          const known = endpointsRef.current.some(
            (ep) => ep.id === ev.endpointId,
          );
          if (!known) {
            if (ev.status === "disabled") {
              clearDisabledEndpointSelections(ev.endpointId);
            }
            // Endpoint was added or replaced in another tab — fetch and merge
            // ONLY the missing endpoint so concurrent status updates for other
            // endpoints are never rolled back.
            const hydrateEpoch = envRefreshEpochRef.current;
            const targetId = ev.endpointId;
            void fetchEndpoints()
              .then((resp) => {
                if (
                  closed ||
                  envRefreshEpochRef.current !== hydrateEpoch ||
                  deletedEndpointsRef.current.has(targetId)
                ) {
                  return;
                }
                const missing = resp.endpoints.find((ep) => ep.id === targetId);
                if (!missing) {
                  return;
                }
                endpointListMutationVersionRef.current += 1;
                setLocalNode(resp.local);
                setEndpointAccess(resp);
                setEndpoints((prev) =>
                  prev.some((ep) => ep.id === targetId)
                    ? prev
                    : [...prev, missing],
                );
              })
              .catch(() => undefined);
            return;
          }
          endpointListMutationVersionRef.current += 1;
          setEndpoints((prev) =>
            prev.map((ep) =>
              ep.id === ev.endpointId
                ? {
                    ...ep,
                    enabled: ev.status !== "disabled",
                    ...(ev.privateTunnel !== undefined
                      ? { privateTunnel: ev.privateTunnel }
                      : {}),
                    ...(ev.hasApiKey !== undefined
                      ? { hasApiKey: ev.hasApiKey }
                      : {}),
                    ...(ev.pendingVerification !== undefined
                      ? {
                          pendingVerification: ev.pendingVerification
                            ? true
                            : undefined,
                        }
                      : {}),
                    status: ev.status,
                    lastError: ev.lastError,
                    lastErrorCode: ev.lastErrorCode,
                    ...(ev.latencyMs !== undefined
                      ? { latencyMs: ev.latencyMs }
                      : {}),
                    ...(ev.node?.hostname
                      ? { hostname: ev.node.hostname }
                      : {}),
                    ...(ev.node?.version ? { version: ev.node.version } : {}),
                    ...(ev.node?.platform
                      ? { platform: ev.node.platform }
                      : {}),
                    ...(ev.node?.pathSeparator
                      ? { pathSeparator: ev.node.pathSeparator }
                      : {}),
                    ...(ev.node?.nodeId ? { nodeId: ev.node.nodeId } : {}),
                    ...(ev.node ? { features: ev.node.features } : {}),
                  }
                : ep,
            ),
          );
          if (ev.status === "disabled") {
            clearDisabledEndpointSelections(ev.endpointId);
          }
        } catch {
          // Ignore malformed endpoint_status payload.
        }
      };

      const handleEndpointSessionsSync = (raw: MessageEvent) => {
        try {
          const ev = JSON.parse(raw.data) as EndpointSessionsSyncEvent;
          const excluded = excludedEndpoints(
            endpointsRef.current,
            deletedEndpointsRef.current,
          );
          if (excluded.has(ev.endpointId)) return;
          // Only a current peer snapshot establishes a baseline. A cached offline replay cannot.
          const reconnect = syncedFallbackPeers.current.has(ev.endpointId);
          if (!ev.stale) syncedFallbackPeers.current.add(ev.endpointId);
          const previous = new Map(sessionsRef.current.map((s) => [s.id, s]));
          for (const [id, s] of fallbackLatestSessionsRef.current) {
            previous.set(id, s);
          }
          if (!ev.stale) {
            const presentIds = new Set(ev.sessions.map((row) => row.id));
            const epPrefix = `ep:${ev.endpointId}:`;
            for (const key of Array.from(
              fallbackLatestSessionsRef.current.keys(),
            )) {
              if (key.startsWith(epPrefix) && !presentIds.has(key)) {
                fallbackLatestSessionsRef.current.delete(key);
                cancelFallbackTurnCompleteTimer(key);
              }
            }
            for (const row of ev.sessions) {
              cancelFallbackTurnCompleteTimer(row.id);
              recordFallbackLatestSession(row);
            }
          }
          if (!ev.stale && (reconnect || ev.liveRequestKeys?.length)) {
            const live = reconnect ? "reconnect" : new Set(ev.liveRequestKeys);
            for (const row of ev.sessions) {
              maybeShowForegroundFallbackAlertRef.current(
                previous.get(row.id),
                row,
                live,
              );
            }
          }
          if (scan.current) {
            scan.current.synced.add(ev.endpointId);
            // A peer may confirm the selected session while its detail lookup is still in flight.
            for (const row of ev.sessions) scan.current.updated.add(row.id);
          }
          // Run explicit-delete cleanup BEFORE mergeSessionSnapshot so
          // sessionList.ts never preserves a deleted selected or newly created row.
          if (!ev.stale && ev.bufferedDeletedIds?.length) {
            for (const deletedId of ev.bufferedDeletedIds) {
              retireDialogsForConfirmedDelete(deletedId);
              handleDeadSelectedSession(deletedId, undefined, {
                explicitDelete: true,
              });
            }
          }
          // A non-stale peer snapshot is authoritative for live rows: if a
          // deleted ID was recreated during the sync window, clear stale local
          // removal/pin markers so mergeSessionSnapshot accepts the recreated row.
          if (!ev.stale) {
            for (const row of ev.sessions) {
              removedSessionReasonsRef.current.delete(row.id);
              clearPrunedSessionIdRef.current(row.id);
            }
          }
          const keepTitles = new Set(inFlightTitleRenamesRef.current);
          const keepConfigs = new Set(inFlightConfigUpdatesRef.current);
          setSessions((prev) =>
            mergeSessionSnapshot(prev, ev.sessions, {
              endpointId: ev.endpointId,
              selected: selectedSessionIdRef.current,
              created: createdSessionIdsRef.current,
              removed: removedSessionReasonsRef.current,
              excluded,
              preserveSubagents: showSubagentsRef.current,
              titles: keepTitles,
              configs: keepConfigs,
            }),
          );
        } catch {
          // Ignore malformed endpoint_sessions_sync payload.
        }
      };

      const handleEndpointRemoved = (raw: MessageEvent) => {
        try {
          const ev = JSON.parse(raw.data) as EndpointRemovedEvent;
          endpointListMutationVersionRef.current += 1;
          setEndpoints((prev) => prev.filter((ep) => ep.id !== ev.endpointId));
          purgeEndpointState(ev.endpointId);
        } catch {
          // Ignore malformed endpoint_removed payload.
        }
      };

      const handleTunnelAuthReady = () => {
        if (closed) {
          return;
        }
        if (
          verifiedPrimaryRef.current &&
          verifiedPrimaryRef.current === currentPrimary.current
        ) {
          setTunnelAuthVersion((n) => n + 1);
        } else {
          pendingTunnelAuthReadyRef.current = true;
        }
      };

      source.addEventListener("pins_changed", () => {
        if (!closed) reloadPins((n) => n + 1);
      });
      source.addEventListener("session_upsert", handleDelta as EventListener);
      source.addEventListener("session_removed", handleDelta as EventListener);
      source.addEventListener(
        "podium_state",
        handlePodiumState as EventListener,
      );
      source.addEventListener(
        "endpoint_status",
        handleEndpointStatus as EventListener,
      );
      source.addEventListener(
        "endpoint_sessions_sync",
        handleEndpointSessionsSync as EventListener,
      );
      source.addEventListener(
        "endpoint_removed",
        handleEndpointRemoved as EventListener,
      );
      source.addEventListener(
        "tunnel_auth_ready",
        handleTunnelAuthReady as EventListener,
      );

      source.onerror = () => {
        if (closed) {
          return;
        }
        // Do not release drafts to a new connection until its own node is known.
        envRefreshEpochRef.current++;
        verifiedPrimaryRef.current = undefined;
        verifyHosts(undefined);
        connectionVersion.current++;
        hasConnectedOnce = true;
        setGlobalConn("reconnecting");
        // Reset settings version cursor before reconnect so a replacement
        // server instance with a lower version is never discarded.
        lastSettingsRef.current = null;
        clearAllFallbackTurnCompleteTimers();
        fallbackLatestSessionsRef.current.clear();
        fallbackLocalReconnectPendingRef.current = true;
        source?.close();
        source = null;
        reconnectTimer = window.setTimeout(() => {
          void checkAuth(true);
          connect();
        }, 2500);
      };
    };

    connect();

    return () => {
      closed = true;
      clearAllFallbackTurnCompleteTimers();
      if (reconnectTimer !== undefined) {
        window.clearTimeout(reconnectTimer);
      }
      source?.close();
    };
  }, [
    isAuthorized,
    liveRetryNonce,
    loadInitialData,
    checkForUpdate,
    checkAuth,
    applyPodiumSettings,
    cancelEndpointFallbackTimersOnly,
    cancelFallbackTurnCompleteTimer,
    clearAllFallbackTurnCompleteTimers,
    handleDeadSelectedSession,
    purgeEndpointState,
    clearDisabledEndpointSelections,
    recordFallbackLatestSession,
    resetFallbackTrackingState,
    retireDialogsForConfirmedDelete,
  ]);

  // Only this stream's own identity probe may unlock a reply. Manual list
  // refreshes can complete while the browser is still between connections.
  useEffect(() => {
    if (!isAuthorized || globalConn !== "connected") return;
    const version = connectionVersion.current;
    const ctrl = new AbortController();
    let retry: number | undefined;
    const valid = () =>
      !ctrl.signal.aborted && version === connectionVersion.current;
    const probe = async () => {
      const originalEndpoints = new Map(
        endpointsRef.current.map((ep) => [ep.id, ep]),
      );
      try {
        const hosts = await fetchEndpoints(ctrl.signal);
        if (valid()) {
          const samePrimary =
            !currentPrimary.current ||
            currentPrimary.current === hosts.local.nodeId;
          setLocalNode(hosts.local);
          setEndpoints((live) =>
            samePrimary
              ? mergeEndpointSnapshot(
                  originalEndpoints,
                  live,
                  hosts.endpoints,
                  deletedEndpointsRef.current,
                )
              : hosts.endpoints.filter(
                  (ep) => !deletedEndpointsRef.current.has(ep.id),
                ),
          );
          setEndpointAccess(hosts);
          verifiedPrimaryRef.current = hosts.local.nodeId;
          verifyHosts(hosts);
          if (
            pendingTunnelAuthReadyRef.current ||
            pendingTunnelAuthFallbackRef.current
          ) {
            const directReady = pendingTunnelAuthReadyRef.current;
            pendingTunnelAuthReadyRef.current = false;
            pendingTunnelAuthFallbackRef.current = false;
            if (samePrimary) {
              if (directReady) {
                setTunnelAuthVersion((n) => n + 1);
              } else {
                bumpTunnelAuthFallback();
              }
            }
          }
        }
      } catch (err) {
        if (!valid()) return;
        if (isAuthOrOriginError(err)) void checkAuth();
        retry = window.setTimeout(probe, 3000);
      }
    };
    void probe();
    return () => {
      ctrl.abort();
      window.clearTimeout(retry);
    };
  }, [
    isAuthorized,
    globalConn,
    identityAttempt,
    peerKey,
    checkAuth,
    bumpTunnelAuthFallback,
  ]);

  const sessionsRef = useRef<UnifiedSession[]>(sessions);
  sessionsRef.current = sessions;
  // A positive sync can replace the same ID while a detail request is pending.
  const readSessionRow = useCallback(
    (id: string) => sessionsRef.current.find((row) => row.id === id),
    [],
  );

  // Hydrate deep-linked sessions that fall outside the initial top-50 sidebar list.
  useEffect(() => {
    if (!isAuthorized || !selectedSessionId) {
      return;
    }
    if (sessionsRef.current.some((s) => s.id === selectedSessionId)) {
      return;
    }
    const controller = new AbortController();
    void fetchSession(selectedSessionId, false, controller.signal)
      .then((session) => {
        if (controller.signal.aborted) {
          return;
        }
        if (removedSessionReasonsRef.current.has(session.id)) return;
        setSessions((prev) =>
          prev.some((s) => s.id === session.id)
            ? prev
            : upsertSession(prev, session),
        );
      })
      .catch((err) => {
        if (controller.signal.aborted) {
          return;
        }
        if (isAuthOrOriginError(err)) {
          void checkAuth();
        } else if (
          err instanceof ApiError &&
          err.status === 404 &&
          err.code !== "endpoint_feature_unsupported" &&
          selectedSessionIdRef.current === selectedSessionId &&
          !sessionsRef.current.some((row) => row.id === selectedSessionId) &&
          !scan.current?.updated.has(selectedSessionId)
        ) {
          handleDeadSelectedSession(selectedSessionId);
        }
      });
    return () => {
      controller.abort();
    };
  }, [
    isAuthorized,
    selectedSessionId,
    liveRetryNonce,
    checkAuth,
    handleDeadSelectedSession,
  ]);

  const resolveOwnerForSession = useCallback(
    (sessionId: string): ResolvedSessionOwner =>
      resolveSessionOwner(
        sessionId,
        localNode,
        endpoints,
        verifiedPrimary,
        verifiedHosts,
      ),
    [localNode, endpoints, verifiedPrimary, verifiedHosts],
  );
  // Retire any open dialog whose remote endpoint was replaced, disabled, or had its nodeId change.
  useLayoutEffect(() => {
    setForkDialog((prev) => {
      if (!prev) return null;
      if (prev.primaryNodeId !== localNode?.nodeId) return null;
      if (!prev.owner.isRemote) return prev;
      const peer = endpoints.find((ep) => ep.id === prev.owner.endpointId);
      if (!peer || !peer.enabled || peer.nodeId !== prev.owner.ownerNodeId) {
        return null;
      }
      return prev;
    });
    setDeleteDialog((prev) => {
      if (!prev) return null;
      if (prev.primaryNodeId !== localNode?.nodeId) return null;
      if (!prev.owner.isRemote) return prev;
      const peer = endpoints.find((ep) => ep.id === prev.owner.endpointId);
      if (
        !peer ||
        !peer.enabled ||
        !peer.hasApiKey ||
        peer.nodeId !== prev.owner.ownerNodeId
      ) {
        return null;
      }
      return prev;
    });
  }, [localNode?.nodeId, endpoints]);

  const selectedSessionEndpointId =
    getEndpointIdFromSessionId(selectedSessionId);
  const selectedPeer = endpoints.find(
    (ep) => ep.id === selectedSessionEndpointId,
  );
  const ownerReady =
    !!verifiedPrimary &&
    verifiedPrimary === localNode?.nodeId &&
    (selectedSessionEndpointId === "local" ||
      (!!selectedPeer?.enabled &&
        !!selectedPeer.nodeId &&
        selectedPeer.status === "connected" &&
        !!verifiedHosts?.endpoints.some(
          (ep) =>
            ep.id === selectedPeer.id &&
            ep.enabled &&
            ep.nodeId === selectedPeer.nodeId,
        )));
  // After sign-out or rollback to a pre-GA host without federation, clear peer state.
  useLayoutEffect(() => {
    if (!hostFederationUnsupported && !signedOut) return;
    endpointScope.current++;
    endpointListMutationVersionRef.current++;
    remoteAgentsEpochRef.current = {};
    setEndpointsModalOpen(false);
    setEndpoints([]);
    setAgentsByEndpoint({});
    setSessions((rows) =>
      rows.filter((row) => getSessionEndpointId(row) === "local"),
    );
    setSelectedEndpointFilter("all");
  }, [hostFederationUnsupported, signedOut]);
  useLayoutEffect(() => {
    if (hostFederationUnsupported || (selectedPeer && !selectedPeer.enabled))
      clearDisabledEndpointSelections(selectedSessionEndpointId);
  }, [
    hostFederationUnsupported,
    selectedSessionEndpointId,
    selectedPeer,
    clearDisabledEndpointSelections,
  ]);
  const selectedEndpointDegraded = isEndpointStatusDegraded(
    selectedPeer?.status,
  );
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

  const handleSessionError = useCallback(
    (sessionId: string, error: unknown) => {
      if (sessionId !== selectedSessionIdRef.current) return;
      if (
        error instanceof ApiError &&
        error.status === 404 &&
        error.code !== "endpoint_feature_unsupported"
      )
        handleDeadSelectedSession(sessionId, error.message);
      else handleControlError(error);
    },
    [handleControlError, handleDeadSelectedSession],
  );
  const selectedRow = sessions.find((s) => s.id === selectedSessionId) ?? null;
  const {
    session: selectedSession,
    ready: replyReady,
    refresh: refreshReply,
    retry: retryReply,
  } = useExternalReply(selectedRow, {
    enabled:
      isAuthorized &&
      ownerReady &&
      globalConn === "connected" &&
      !selectedEndpointDegraded,
    connection: identityAttempt,
    primary: verifiedPrimary,
    peer: selectedPeer?.nodeId,
    onError: handleSessionError,
    readSessionRow,
  });
  const selectedEndpointDegradedRef = useRef(selectedEndpointDegraded);
  selectedEndpointDegradedRef.current = selectedEndpointDegraded;

  const prevSelectedQueueEligibilityRef = useRef<string | null>(null);
  // Refresh queue snapshot when the selected session's lock state or queue/send
  // capabilities change (e.g. an externally locked Host session unlocks via
  // manual Refresh or live delta), so lock-derived `writable`/`canEnqueue`/
  // `canResume` flags update without waiting for an SSE reconnect.
  const selectedQueueEligibilityKey = selectedSession
    ? [
        selectedSession.id,
        selectedSession.lockState ?? "",
        selectedSession.capabilities.queueMessage ? "1" : "0",
        selectedSession.capabilities.sendMessage ? "1" : "0",
      ].join("|")
    : null;
  useEffect(() => {
    const prevKey = prevSelectedQueueEligibilityRef.current;
    prevSelectedQueueEligibilityRef.current = selectedQueueEligibilityKey;
    if (
      !isAuthorized ||
      !selectedSessionId ||
      !selectedQueueEligibilityKey ||
      !prevKey ||
      prevKey === selectedQueueEligibilityKey ||
      selectedEndpointDegraded
    ) {
      return;
    }
    const prevSessionId = prevKey.split("|")[0];
    if (prevSessionId !== selectedSessionId) {
      return;
    }
    let cancelled = false;
    const targetId = selectedSessionId;
    void fetchSessionQueue(targetId)
      .then((snap) => {
        if (!cancelled) {
          applySessionQueue(snap, "http");
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [
    isAuthorized,
    selectedSessionId,
    selectedQueueEligibilityKey,
    selectedEndpointDegraded,
    applySessionQueue,
  ]);

  // Per-session SSE stream with automatic reconnect from highest received seq.
  // Suspended (closing the EventSource without wiping parent state) while a
  // nested child subagent transcript is open, keeping at most 1 transcript SSE
  // stream open per tab.
  const parentStreamPausedForChild = Boolean(activeChild);
  useEffect(() => {
    if (!isAuthorized || !selectedSessionId) {
      prevStreamSessionIdRef.current = null;
      if (!isAuthorized) {
        readingPositions.current.clear();
        activityMemory.current.clear();
        setPendingTarget(undefined);
        setPendingTargets([]);
        setChildStack([]);
      }
      setTranscriptReplay(null);
      setEvents([]);
      setPendingInteractions([]);
      setSessionQueue(null);
      setSessionTaskSnapshot(null);
      setPeerStreamError(null);
      highestSeqRef.current = 0;
      setSessionConn("offline");
      return;
    }

    const sessionChanged = prevStreamSessionIdRef.current !== selectedSessionId;
    if (sessionChanged) {
      subscription.current = {};
      setHistory({ outcomes: [] });
      setSessionQueue(null);
      setSessionTaskSnapshot(null);
    }
    if (parentStreamPausedForChild) {
      if (sessionChanged) {
        prevStreamSessionIdRef.current = selectedSessionId;
        setEvents([]);
        const initialSnapshot = sessionsRef.current.find(
          (s) => s.id === selectedSessionId,
        );
        setPendingInteractions(initialSnapshot?.pendingInteractions ?? []);
        highestSeqRef.current = 0;
      }
      return;
    }
    if (selectedEndpointDegraded) {
      if (sessionChanged) {
        setTranscriptReplay({ id: selectedSessionId, complete: false });
        prevStreamSessionIdRef.current = selectedSessionId;
        setEvents([]);
        setPendingInteractions([]);
        setSessionQueue(null);
        setSessionTaskSnapshot(null);
        highestSeqRef.current = 0;
      } else {
        setSessionTaskSnapshot((prev) =>
          downgradeTaskSnapshotOnDisconnect(prev),
        );
      }
      setSessionConn("offline");
      setEventsLoading(false);
      return;
    }

    let closed = false;
    let source: EventSource | null = null;
    let reconnectTimer: number | undefined;
    let dropRetryAttempt = 0;
    let errorRetryAttempt = 0;
    const isRemote = selectedSessionId.startsWith("ep:");

    if (sessionChanged) {
      prevStreamSessionIdRef.current = selectedSessionId;
      setEvents([]);
      const initialSnapshot = sessionsRef.current.find(
        (s) => s.id === selectedSessionId,
      );
      setPendingInteractions(initialSnapshot?.pendingInteractions ?? []);
      highestSeqRef.current = 0;
      setEventsLoading(true);
    } else if (highestSeqRef.current === 0) {
      setEventsLoading(true);
    }
    setPeerStreamError(null);
    setSessionConn("reconnecting");

    // Opening history arrives as individual SSE frames. Render it together so
    // incomplete steps don't repeatedly expand, collapse and move the viewport.
    let batch: UnifiedEvent[] = [];
    let batchTimer: number | undefined;
    const flush = () => {
      window.clearTimeout(batchTimer);
      if (!batch.length) return;
      const incoming = batch;
      batch = [];
      setEvents((prev) => prev.concat(incoming));
      setEventsLoading(false);
    };

    const openStream = (afterSeq: number) => {
      if (closed) {
        return;
      }
      if (!afterSeq) {
        initialReplayComplete.current = false;
        latestTurnId.current = undefined;
        awaitingTurnPrompt.current = false;
      }
      setTranscriptReplay({ id: selectedSessionId, complete: false });
      let replayComplete = false;
      let sawTaskStateDuringReplay = false;
      const epoch = subscription.current;
      const staged: UnifiedEvent[] = [];
      const facts: TurnOutcome[] = [];
      const replayedCards = new Map<string, PendingInteraction>();
      let terminalPeerError = false;
      let handledPeerError = false;
      const updateProgress = (changes: Partial<SessionProgress>) => {
        const progress = scan.current?.progress;
        progress?.set(selectedSessionId, {
          ...progress.get(selectedSessionId),
          ...changes,
        });
        setSessions((prev) =>
          prev.map((s) =>
            s.id === selectedSessionId ? applyProgress(s, changes) : s,
          ),
        );
      };
      const syncCards = () => {
        const pendingInteractions = [...replayedCards.values()];
        setPendingInteractions(pendingInteractions);
        updateProgress({ pendingInteractions });
      };
      // HTTP can confirm resolution before the stream publishes its next snapshot.
      resolveStreamRequest.current = (request) => {
        if (closed || replayedCards.get(request.requestId) !== request) return;
        replayedCards.delete(request.requestId);
        syncCards();
      };
      const position = readingPositions.current.get(selectedSessionId);
      source = new EventSource(
        getSessionEventsStreamUrl(
          selectedSessionId,
          afterSeq,
          position?.seq,
          position?.key,
          epoch.generation ? epoch.first : undefined,
        ),
        { withCredentials: true },
      );

      const stream = source;
      source.onopen = () => {
        if (!closed && stream === source) {
          streamOpenEpochRef.current += 1;
          if (!isRemote) {
            dropRetryAttempt = 0;
            errorRetryAttempt = 0;
          }
          setPeerStreamError(null);
          setSessionConn("connected");
        }
      };

      source.addEventListener("peer_error", (raw: MessageEvent) => {
        if (closed || source !== stream) {
          return;
        }
        try {
          const payload = JSON.parse(raw.data) as PeerStreamErrorEvent;
          handledPeerError = true;
          flush();
          setSessionTaskSnapshot((prev) =>
            downgradeTaskSnapshotOnDisconnect(prev),
          );
          source?.close();
          source = null;

          if (
            payload.code === "session_not_found" ||
            payload.code === "endpoint_not_found"
          ) {
            terminalPeerError = true;
            setSessionConn("offline");
            handleDeadSelectedSession(selectedSessionId, payload.message);
            return;
          }

          if (payload.code === "stream_dropped") {
            if (selectedEndpointDegradedRef.current) {
              setSessionConn("offline");
              setPeerStreamError({
                sessionId: selectedSessionId,
                code: payload.code,
                message: payload.message,
              });
              return;
            }
            const delay = Math.min(
              15_000,
              2_000 * Math.pow(2, dropRetryAttempt++),
            );
            setPeerStreamError(null);
            setSessionConn("reconnecting");
            reconnectTimer = window.setTimeout(() => {
              openStream(highestSeqRef.current);
            }, delay);
            return;
          }

          // Endpoint-degraded / too_many_streams: pause reconnect spin until
          // endpoint returns to `connected` or user clicks Retry.
          terminalPeerError = true;
          setSessionConn("offline");
          setEventsLoading(false);
          setPeerStreamError({
            sessionId: selectedSessionId,
            code: payload.code,
            message: payload.message,
          });
        } catch {
          // Ignore malformed peer_error payload.
        }
      });

      const reset = () => {
        if (closed || source !== stream) {
          return;
        }
        // A reset starts a new sequence space. Subscribe again from the latest
        // window instead of merging a full JSON snapshot with the retired stream.
        closed = true;
        activityMemory.current.delete(selectedSessionId);
        subscription.current = {};
        setHistory({ outcomes: [] });
        window.clearTimeout(batchTimer);
        batch = [];
        source?.close();
        drafts.resetPreview(selectedSessionId);
        if (highestSeqRef.current > 0) startupProgress.current?.();
        highestSeqRef.current = 0;
        setTranscriptReplay({ id: selectedSessionId, complete: false });
        setReplayEpoch((n) => n + 1);
        setEvents([]);
        setPendingInteractions([]);
        setSessionTaskSnapshot((prev) =>
          downgradeTaskSnapshotOnDisconnect(prev),
        );
        setEventsLoading(true);
        setStreamRetryNonce((n) => n + 1);
      };
      epoch.reset = reset;
      source.addEventListener("reset", reset);
      source.addEventListener("turn_outcome", (raw: MessageEvent) => {
        if (closed || stream !== source) return;
        try {
          const fact = JSON.parse(raw.data) as TurnOutcome;
          if (!replayComplete) facts.push(fact);
          else
            setHistory((h) =>
              subscription.current === epoch
                ? mergeOutcomes(h, [fact], epoch.first)
                : h,
            );
        } catch {
          /* Ignore incomplete notifications from a peer. */
        }
      });
      source.addEventListener("replay_complete", (raw: MessageEvent) => {
        if (!closed && source === stream) {
          let marker: {
            sessionId?: string;
            generation?: string;
            outcomePages?: boolean;
          };
          try {
            marker = JSON.parse(raw.data) ?? {};
          } catch {
            return;
          }
          if (marker.sessionId && marker.sessionId !== selectedSessionId)
            return;
          const gen =
            (typeof marker.generation === "string" &&
              marker.generation.length <= 128 &&
              marker.generation) ||
            undefined;
          if (
            afterSeq &&
            (gen !== epoch.generation ||
              (gen && !epoch.first) ||
              (epoch.outcomePages && marker.outcomePages !== true))
          ) {
            reset();
            return;
          }
          epoch.generation = gen;
          epoch.outcomePages = marker.outcomePages === true;
          replayComplete = true;
          for (const item of staged) receive(item);
          staged.length = 0;
          setHistory((h) =>
            subscription.current === epoch
              ? mergeOutcomes(
                  {
                    generation: gen,
                    outcomePages: !!gen && marker.outcomePages === true,
                    outcomes:
                      afterSeq && h.generation === gen ? h.outcomes : [],
                  },
                  facts,
                  epoch.first,
                )
              : h,
          );
          flush();
          initialReplayComplete.current = true;
          // Replace even the first snapshot. Cards can resolve before subscribe.
          syncCards();
          if (!sawTaskStateDuringReplay) {
            setSessionTaskSnapshot(null);
          }
          setEventsLoading(false);
          setTranscriptReplay({ id: selectedSessionId, complete: true });
          dropRetryAttempt = 0;
          errorRetryAttempt = 0;
        }
      });

      const receive = (ev: UnifiedEvent) => {
        try {
          epoch.first ??= ev.seq;
          highestSeqRef.current = ev.seq;
          if (initialReplayComplete.current) {
            setEvents((prev) => [...prev, ev]);
          } else {
            batch.push(ev);
            // A slow peer must still make visible progress before replay_complete.
            if (batch.length === 1) batchTimer = window.setTimeout(flush, 1500);
          }
          // Keep delayed events in history, but don't let a previous turn's
          // completion settle the current work log or create an unread result.
          if (ev.type === "turn_status" && ev.status === "running") {
            latestTurnId.current = ev.turnId;
            awaitingTurnPrompt.current = true;
          } else if (isTurnOpener(ev)) {
            if (
              ev.type === "user_message" &&
              optimisticUserMessageRef.current?.sessionId === selectedSessionId
            ) {
              // A removal may arrive before React paints the recorded prompt.
              optimisticUserMessageRef.current = null;
              setOptimisticUserMessage(null);
              flush();
            }
            if (ev.turnId || !awaitingTurnPrompt.current)
              latestTurnId.current = ev.turnId;
            awaitingTurnPrompt.current = false;
          } else if (ev.type === "tool_call" && !latestTurnId.current) {
            latestTurnId.current = ev.turnId;
          }
          // A positive cursor can resume a partial first replay, still containing old turns.
          if (ev.type === "turn_status" && initialReplayComplete.current) {
            if (
              ev.turnId &&
              latestTurnId.current &&
              ev.turnId !== latestTurnId.current
            )
              return;
            const row = sessionsRef.current.find(
              (s) => s.id === selectedSessionId,
            );
            if (
              row?.controlMode !== "discovered" ||
              (row.agentId === "codex" &&
                awaitingTurnPrompt.current &&
                ev.status === "idle" &&
                !ev.turnId &&
                !ev.completion) ||
              // Copilot steps can overlap and arrive after a newer session
              // snapshot. The owner reports session activity across all steps.
              (row.agentId === "copilot" &&
                !ev.sessionEnded &&
                !ev.completion &&
                (ev.status === "running" || ev.status === "idle"))
            )
              return;
            streamObserver.current?.({
              ...row,
              status: ev.status,
              pendingInteractions: [...replayedCards.values()],
            });
            // Legacy peers emit turn IDs in transcripts but cannot check
            // expectedTurnId on dispatch. Only owner rows can enable Steer.
            updateProgress({
              status: ev.status,
              ...(ev.status !== "running" || ev.turnId !== row.activeTurnId
                ? { activeTurnId: undefined }
                : {}),
            });
          }
        } catch {
          // Ignore malformed event.
        }
      };
      source.addEventListener("event", (raw: MessageEvent) => {
        if (closed || source !== stream) return;
        let ev: UnifiedEvent;
        try {
          ev = JSON.parse(raw.data);
        } catch {
          return;
        }
        if (
          !Number.isSafeInteger(ev?.seq) ||
          ev.seq <= (staged.at(-1)?.seq ?? highestSeqRef.current)
        )
          return;
        // A partial first replay can have a cursor before its version is known.
        // Count progress immediately, but only commit verified resume records.
        startupProgress.current?.();
        if (afterSeq && !replayComplete) staged.push(ev);
        else receive(ev);
      });
      source.addEventListener("interaction_request", (raw: MessageEvent) => {
        if (closed || source !== stream) {
          return;
        }
        try {
          const interaction = JSON.parse(raw.data) as PendingInteraction;
          replayedCards.set(interaction.requestId, interaction);
          if (replayComplete) syncCards();
        } catch {
          // Ignore malformed interaction payload.
        }
      });

      source.addEventListener("interaction_resolved", (raw: MessageEvent) => {
        if (closed || source !== stream) {
          return;
        }
        try {
          const resolution = JSON.parse(raw.data) as InteractionResolution;
          replayedCards.delete(resolution.requestId);
          if (replayComplete) syncCards();
        } catch {
          // Ignore malformed interaction resolution payload.
        }
      });

      source.addEventListener("queue_state", (raw: MessageEvent) => {
        if (closed || source !== stream) {
          return;
        }
        try {
          const snapshot = JSON.parse(raw.data) as SessionQueueSnapshot;
          if (
            snapshot &&
            typeof snapshot.sessionId === "string" &&
            snapshot.sessionId === selectedSessionId &&
            typeof snapshot.generation === "string" &&
            typeof snapshot.revision === "number" &&
            Array.isArray(snapshot.items)
          ) {
            applySessionQueue(snapshot, "sse");
          }
        } catch {
          // Ignore malformed queue_state payload.
        }
      });

      source.addEventListener("task_state", (raw: MessageEvent) => {
        if (closed || source !== stream) {
          return;
        }
        try {
          const snapshot = JSON.parse(raw.data) as SessionTaskSnapshot;
          if (
            snapshot &&
            typeof snapshot.sessionId === "string" &&
            snapshot.sessionId === selectedSessionId &&
            typeof snapshot.generation === "string" &&
            typeof snapshot.revision === "number" &&
            snapshot.counts &&
            Array.isArray(snapshot.tasks)
          ) {
            sawTaskStateDuringReplay = true;
            applySessionTaskSnapshot(snapshot);
          }
        } catch {
          // Ignore malformed task_state payload.
        }
      });

      source.onerror = () => {
        if (
          closed ||
          source !== stream ||
          terminalPeerError ||
          handledPeerError
        ) {
          return;
        }
        flush();
        setSessionTaskSnapshot((prev) =>
          downgradeTaskSnapshotOnDisconnect(prev),
        );
        if (selectedEndpointDegradedRef.current) {
          setSessionConn("offline");
          setEventsLoading(false);
          source?.close();
          source = null;
          return;
        }
        source?.close();
        source = null;

        const scheduleRetry = () => {
          if (
            closed ||
            terminalPeerError ||
            selectedEndpointDegradedRef.current
          ) {
            return;
          }
          const delay = isRemote
            ? Math.min(15_000, 2_000 * Math.pow(2, errorRetryAttempt++))
            : 2_000;
          setSessionConn("reconnecting");
          reconnectTimer = window.setTimeout(() => {
            openStream(highestSeqRef.current);
          }, delay);
        };

        if (!isRemote) {
          scheduleRetry();
          return;
        }

        // Probe once via JSON GET to classify non-200 SSE rejections (404/403/502/503)
        // that EventSource masks behind a generic onerror callback.
        const startRow = readSessionRow(selectedSessionId);
        void fetchSession(selectedSessionId)
          .then(() => {
            scheduleRetry();
          })
          .catch((err) => {
            if (closed) {
              return;
            }
            if (isAuthOrOriginError(err)) {
              void checkAuth();
              return;
            }
            if (
              err instanceof ApiError &&
              err.status === 404 &&
              err.code !== "endpoint_feature_unsupported"
            ) {
              if (startRow !== readSessionRow(selectedSessionId))
                return scheduleRetry();
              terminalPeerError = true;
              setSessionConn("offline");
              setEventsLoading(false);
              handleDeadSelectedSession(selectedSessionId, err.message);
              return;
            }
            if (
              err instanceof ApiError &&
              (err.status === 403 || err.status === 502 || err.status === 503)
            ) {
              terminalPeerError = true;
              setSessionConn("offline");
              setEventsLoading(false);
              setPeerStreamError({
                sessionId: selectedSessionId,
                code: err.code ?? "endpoint_unreachable",
                message: err.message,
              });
              return;
            }
            scheduleRetry();
          });
      };
    };

    openStream(highestSeqRef.current);

    return () => {
      // A same-session retry resumes after the last accepted sequence.
      resolveStreamRequest.current = null;
      if (!closed && selectedSessionIdRef.current === selectedSessionId)
        flush();
      else window.clearTimeout(batchTimer);
      closed = true;
      if (reconnectTimer !== undefined) {
        window.clearTimeout(reconnectTimer);
      }
      source?.close();
    };
  }, [
    isAuthorized,
    selectedSessionId,
    selectedEndpointDegraded,
    parentStreamPausedForChild,
    liveRetryNonce,
    streamRetryNonce,
    readSessionRow,
    drafts,
    checkAuth,
    handleDeadSelectedSession,
    applySessionQueue,
    applySessionTaskSnapshot,
  ]);

  // Clear child navigation stack whenever the parent session or its verified
  // owner changes (e.g. peer nodeId replacement or switching sessions).
  const activeChildOwnerKey =
    selectedSessionEndpointId === "local"
      ? localNode?.nodeId
      : selectedPeer?.nodeId;
  useLayoutEffect(() => {
    setChildStack((prev) => {
      if (!prev.length) return prev;
      const top = prev[0];
      if (!isAuthorized || !selectedSessionId) {
        retireChildViewKeys(prev);
        return [];
      }
      if (top.parentSessionId !== selectedSessionId) {
        retireChildViewKeys(prev);
        return [];
      }
      if (
        top.ownerNodeId &&
        activeChildOwnerKey &&
        top.ownerNodeId !== activeChildOwnerKey
      ) {
        retireChildViewKeys(prev);
        announceStatus("Parent session is no longer available");
        return [];
      }
      return prev;
    });
  }, [
    isAuthorized,
    selectedSessionId,
    activeChildOwnerKey,
    announceStatus,
    retireChildViewKeys,
  ]);

  // Dedicated read-only SSE stream for the top entry of `childStack`.
  // Active strictly while a child transcript is open; closes automatically on
  // pop so parent SSE can resume from `highestSeqRef.current`.
  const activeChildOwnerSessionId = activeChild?.ownerSessionId ?? null;
  const activeChildTaskId = activeChild?.taskId ?? null;
  useEffect(() => {
    if (
      !isAuthorized ||
      !selectedSessionId ||
      !childViewKey ||
      !activeChildOwnerSessionId ||
      !activeChildTaskId
    ) {
      prevChildViewKeyRef.current = null;
      childHighestSeqRef.current = 0;
      childSubscription.current = {};
      setChildHistory({ outcomes: [] });
      setChildReplay(null);
      setChildEvents([]);
      setChildTaskSnapshot(null);
      setChildStreamError(null);
      setChildEventsLoading(false);
      setChildConn("offline");
      return;
    }

    const viewChanged = prevChildViewKeyRef.current !== childViewKey;
    if (viewChanged) {
      prevChildViewKeyRef.current = childViewKey;
      childHighestSeqRef.current = 0;
      childSubscription.current = {};
      setChildHistory({ outcomes: [] });
      setChildEvents([]);
      setChildTaskSnapshot(null);
      setChildReplay({ viewKey: childViewKey, complete: false });
      setChildEventsLoading(true);
    }
    if (selectedEndpointDegraded) {
      setChildTaskSnapshot((prev) => downgradeTaskSnapshotOnDisconnect(prev));
      setChildConn("offline");
      setChildEventsLoading(false);
      return;
    }

    let closed = false;
    let source: EventSource | null = null;
    let reconnectTimer: number | undefined;
    let dropRetryAttempt = 0;
    let errorRetryAttempt = 0;
    let initialReplayDone = !viewChanged && childHighestSeqRef.current > 0;
    const isRemote = activeChildOwnerSessionId.startsWith("ep:");

    setChildStreamError(null);
    setChildConn("reconnecting");

    let batch: UnifiedEvent[] = [];
    let batchTimer: number | undefined;
    const flush = () => {
      window.clearTimeout(batchTimer);
      if (!batch.length) return;
      const incoming = batch;
      batch = [];
      setChildEvents((prev) => prev.concat(incoming));
      setChildEventsLoading(false);
    };

    const openChildStream = (afterSeq: number) => {
      if (closed) return;
      if (!afterSeq) {
        initialReplayDone = false;
      }
      setChildReplay((prev) => ({
        viewKey: childViewKey,
        complete: false,
        ...(afterSeq > 0 && prev?.viewKey === childViewKey
          ? { replayHeadSeq: prev.replayHeadSeq }
          : {}),
      }));
      let replayComplete = false;
      let sawTaskState = false;
      const epoch = childSubscription.current;
      const staged: UnifiedEvent[] = [];
      const facts: TurnOutcome[] = [];
      let terminalPeerError = false;
      let handledPeerError = false;

      const position = readingPositions.current.get(childViewKey);
      source = new EventSource(
        getTaskEventsStreamUrl(
          activeChildOwnerSessionId,
          activeChildTaskId,
          afterSeq,
          position?.seq,
          position?.key,
          epoch.generation ? epoch.first : undefined,
        ),
        { withCredentials: true },
      );

      const stream = source;
      source.onopen = () => {
        if (!closed && stream === source) {
          if (!isRemote) {
            dropRetryAttempt = 0;
            errorRetryAttempt = 0;
          }
          setChildStreamError(null);
          setChildConn("connected");
        }
      };

      const resetChild = () => {
        if (closed || source !== stream) return;
        closed = true;
        activityMemory.current.delete(childViewKey);
        childSubscription.current = {};
        setChildHistory({ outcomes: [] });
        window.clearTimeout(batchTimer);
        batch = [];
        source?.close();
        childHighestSeqRef.current = 0;
        setChildReplay({ viewKey: childViewKey, complete: false });
        setChildReplayEpoch((n) => n + 1);
        setChildEvents([]);
        setChildTaskSnapshot((prev) => downgradeTaskSnapshotOnDisconnect(prev));
        setChildEventsLoading(true);
        setChildStreamRetryNonce((n) => n + 1);
      };
      epoch.reset = resetChild;

      source.addEventListener("reset", resetChild);
      source.addEventListener("turn_outcome", (raw: MessageEvent) => {
        if (closed || stream !== source) return;
        try {
          const fact = JSON.parse(raw.data) as TurnOutcome;
          if (!replayComplete) facts.push(fact);
          else
            setChildHistory((h) =>
              childSubscription.current === epoch
                ? mergeOutcomes(h, [fact], epoch.first)
                : h,
            );
        } catch {
          /* Ignore malformed turn_outcome payload. */
        }
      });
      source.addEventListener("peer_error", (raw: MessageEvent) => {
        if (closed || source !== stream) return;
        try {
          const payload = JSON.parse(raw.data) as PeerStreamErrorEvent;
          handledPeerError = true;
          flush();
          setChildTaskSnapshot((prev) =>
            downgradeTaskSnapshotOnDisconnect(prev),
          );
          source?.close();
          source = null;

          if (payload.code === "stream_dropped") {
            if (selectedEndpointDegradedRef.current) {
              setChildConn("offline");
              setChildStreamError({
                viewKey: childViewKey,
                code: payload.code,
                message: payload.message,
              });
              return;
            }
            const delay = Math.min(
              15_000,
              2_000 * Math.pow(2, dropRetryAttempt++),
            );
            setChildStreamError(null);
            setChildConn("reconnecting");
            reconnectTimer = window.setTimeout(() => {
              openChildStream(childHighestSeqRef.current);
            }, delay);
            return;
          }

          terminalPeerError = true;
          setChildConn("offline");
          setChildEventsLoading(false);
          setChildStreamError({
            viewKey: childViewKey,
            code: payload.code,
            message: payload.message,
          });
        } catch {
          // Ignore malformed peer_error payload.
        }
      });

      const receive = (ev: UnifiedEvent) => {
        epoch.first ??= ev.seq;
        childHighestSeqRef.current = ev.seq;
        if (initialReplayDone) {
          setChildEvents((prev) => [...prev, ev]);
        } else {
          batch.push(ev);
          if (batch.length === 1) {
            batchTimer = window.setTimeout(flush, 1500);
          }
        }
      };

      source.addEventListener("event", (raw: MessageEvent) => {
        if (closed || source !== stream) return;
        let ev: UnifiedEvent;
        try {
          ev = JSON.parse(raw.data);
        } catch {
          return;
        }
        if (
          !Number.isSafeInteger(ev?.seq) ||
          ev.seq <= (staged.at(-1)?.seq ?? childHighestSeqRef.current)
        ) {
          return;
        }
        if (afterSeq && !replayComplete) staged.push(ev);
        else receive(ev);
      });

      source.addEventListener("task_state", (raw: MessageEvent) => {
        if (closed || source !== stream) return;
        try {
          const snapshot = JSON.parse(raw.data) as SessionTaskSnapshot;
          if (
            snapshot &&
            typeof snapshot.sessionId === "string" &&
            typeof snapshot.generation === "string" &&
            typeof snapshot.revision === "number" &&
            snapshot.counts &&
            Array.isArray(snapshot.tasks)
          ) {
            sawTaskState = true;
            setChildTaskSnapshot((prev) =>
              mergeSessionTaskSnapshot(prev, snapshot),
            );
          }
        } catch {
          // Ignore malformed task_state payload.
        }
      });

      source.addEventListener("replay_complete", (raw: MessageEvent) => {
        if (closed || source !== stream) return;
        let marker: {
          sessionId?: string;
          generation?: string;
          outcomePages?: boolean;
        };
        try {
          marker = raw.data ? (JSON.parse(raw.data) ?? {}) : {};
        } catch {
          return;
        }
        const gen =
          (typeof marker.generation === "string" &&
            marker.generation.length <= 128 &&
            marker.generation) ||
          undefined;
        if (
          afterSeq &&
          (gen !== epoch.generation ||
            (gen && !epoch.first) ||
            (epoch.outcomePages && marker.outcomePages !== true))
        ) {
          resetChild();
          return;
        }
        epoch.generation = gen;
        epoch.outcomePages = marker.outcomePages === true;
        replayComplete = true;
        for (const item of staged) receive(item);
        staged.length = 0;
        setChildHistory((h) =>
          childSubscription.current === epoch
            ? mergeOutcomes(
                {
                  generation: gen,
                  outcomePages: !!gen && marker.outcomePages === true,
                  outcomes: afterSeq && h.generation === gen ? h.outcomes : [],
                },
                facts,
                epoch.first,
              )
            : h,
        );
        flush();
        const wasInitialReplay = !initialReplayDone;
        initialReplayDone = true;
        if (!sawTaskState) {
          setChildTaskSnapshot(null);
        }
        setChildEventsLoading(false);
        const replayHead = childHighestSeqRef.current;
        setChildReplay((prev) => ({
          viewKey: childViewKey,
          complete: true,
          replayHeadSeq:
            !wasInitialReplay && prev?.viewKey === childViewKey
              ? (prev.replayHeadSeq ?? replayHead)
              : replayHead,
        }));
        dropRetryAttempt = 0;
        errorRetryAttempt = 0;
      });

      source.onerror = () => {
        if (
          closed ||
          source !== stream ||
          terminalPeerError ||
          handledPeerError
        ) {
          return;
        }
        flush();
        setChildTaskSnapshot((prev) => downgradeTaskSnapshotOnDisconnect(prev));
        if (selectedEndpointDegradedRef.current) {
          setChildConn("offline");
          setChildEventsLoading(false);
          source?.close();
          source = null;
          return;
        }
        source?.close();
        source = null;

        const scheduleRetry = () => {
          if (
            closed ||
            terminalPeerError ||
            selectedEndpointDegradedRef.current
          ) {
            return;
          }
          const delay = isRemote
            ? Math.min(15_000, 2_000 * Math.pow(2, errorRetryAttempt++))
            : 2_000;
          setChildConn("reconnecting");
          reconnectTimer = window.setTimeout(() => {
            openChildStream(childHighestSeqRef.current);
          }, delay);
        };

        // Probe once via JSON GET to surface 404/501/403 instead of spinning forever.
        const probeUrl = `/api/v1/sessions/${encodeURIComponent(activeChildOwnerSessionId)}/tasks/${encodeURIComponent(activeChildTaskId)}/events?turnLimit=1&includeNotices=1`;
        void fetch(probeUrl, {
          credentials: "same-origin",
          headers: { Accept: "application/json" },
        })
          .then(async (res) => {
            if (closed) return;
            if (res.ok) {
              scheduleRetry();
              return;
            }
            let message = `Request failed (${res.status})`;
            let code: string | undefined;
            try {
              const body = (await res.json()) as {
                message?: string;
                code?: string;
              };
              if (body.message) message = body.message;
              if (body.code) code = body.code;
            } catch {
              // Ignore body parse failure.
            }
            if (res.status === 401) {
              void checkAuth();
              return;
            }
            if (
              res.status === 404 ||
              res.status === 501 ||
              res.status === 403 ||
              res.status === 502 ||
              res.status === 503
            ) {
              terminalPeerError = true;
              setChildConn("offline");
              setChildEventsLoading(false);
              setChildStreamError({
                viewKey: childViewKey,
                code:
                  code ??
                  (res.status === 501
                    ? "endpoint_feature_unsupported"
                    : res.status === 404
                      ? "task_not_found"
                      : "endpoint_unreachable"),
                message,
              });
              return;
            }
            scheduleRetry();
          })
          .catch(() => {
            scheduleRetry();
          });
      };
    };

    openChildStream(childHighestSeqRef.current);

    return () => {
      if (!closed && activeChildRef.current?.viewKey === childViewKey) flush();
      else window.clearTimeout(batchTimer);
      closed = true;
      if (reconnectTimer !== undefined) {
        window.clearTimeout(reconnectTimer);
      }
      source?.close();
    };
  }, [
    isAuthorized,
    selectedSessionId,
    childViewKey,
    activeChildOwnerSessionId,
    activeChildTaskId,
    selectedEndpointDegraded,
    liveRetryNonce,
    childStreamRetryNonce,
    checkAuth,
  ]);

  const handleSelectNewChatEndpoint = useCallback(
    (endpointId: string) => {
      setNewChatEndpointId(endpointId);
      setAgentConfigOptions({});
      setAgentConfigLoading(null);
      setRemoteAgentsError(null);
      void loadWorkspaces(endpointId);
      if (endpointId !== "local") {
        void loadRemoteAgents(endpointId).catch(() => undefined);
      }
    },
    [loadWorkspaces, loadRemoteAgents],
  );

  const handleStartNewChat = useCallback(() => {
    setPendingTarget(undefined);
    setJumpToCallRequest(null);
    // Keep the original form and request ID through a detour into another session.
    if (newChatView !== "closed") {
      if (selectedSessionIdRef.current) {
        draftNavEpochRef.current++;
        pendingForkRef.current = null;
        selectedSessionIdRef.current = null;
        setSelectedSessionId(null);
        setSessionConfigOptions(null);
        setOptimisticUserMessage(null);
      }
      setNewChatView("form");
      window.requestAnimationFrame(() => {
        document
          .querySelector<HTMLTextAreaElement>("[data-draft-prompt]")
          ?.focus();
      });
      return;
    }
    const defaultTarget =
      selectedEndpointFilter !== "all" &&
      selectedEndpointFilter !== "local" &&
      endpointsRef.current.some(
        (ep) => ep.id === selectedEndpointFilter && ep.enabled,
      )
        ? selectedEndpointFilter
        : "local";
    draftNavEpochRef.current += 1;
    pendingForkRef.current = null;
    selectedSessionIdRef.current = null;
    setSelectedSessionId(null);
    setSessionConfigOptions(null);
    setOptimisticUserMessage(null);
    setRestoredDraft(null);
    setNewChatEndpointId(defaultTarget);
    setAgentConfigOptions({});
    setRemoteAgentsError(null);
    setNewChatView("form");
    void loadWorkspaces(defaultTarget);
    if (defaultTarget !== "local") {
      void loadRemoteAgents(defaultTarget).catch(() => undefined);
    }
  }, [newChatView, selectedEndpointFilter, loadWorkspaces, loadRemoteAgents]);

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
        endpointsModalOpen ||
        notificationsModalOpen ||
        document.querySelector(
          'dialog[open], [role="dialog"][aria-modal="true"]',
        ) !== null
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
  }, [
    isAuthorized,
    doctorModalOpen,
    remoteModalOpen,
    endpointsModalOpen,
    notificationsModalOpen,
    handleStartNewChat,
  ]);

  const dismissSessionOsNotifications = useCallback(
    (sessionId: string | null) => {
      const mapKey = sessionId ?? "__generic__";
      const active = fallbackNotificationsRef.current.get(mapKey);
      if (active) {
        for (const n of active) {
          try {
            n.close();
          } catch {
            // Ignore close errors.
          }
        }
        fallbackNotificationsRef.current.delete(mapKey);
      }
      void getExistingPodiumSwRegistration().then(async (reg) => {
        if (!reg || typeof reg.getNotifications !== "function") {
          return;
        }
        try {
          const list = await reg.getNotifications();
          for (const n of list) {
            const data = n.data as { sessionId?: string | null } | undefined;
            if (sessionId === null) {
              if (data?.sessionId === null || data?.sessionId === undefined) {
                n.close();
              }
            } else if (data?.sessionId === sessionId) {
              n.close();
            }
          }
        } catch {
          // Ignore browser notification query failures.
        }
      });
    },
    [],
  );
  dismissSessionOsNotificationsRef.current = dismissSessionOsNotifications;

  const handleSelectSession = useCallback(
    (sessionId: string) => {
      setPendingTarget(undefined);
      draftNavEpochRef.current += 1;
      pendingForkRef.current = null;
      setNewChatView(hasNewChatPrompt.current ? "list" : "closed");
      if (!hasNewChatPrompt.current) setRestoredDraft(null);
      if (sessionId !== selectedSessionIdRef.current) {
        setSessionConfigOptions(null);
        setOptimisticUserMessage((prev) =>
          prev && prev.sessionId === sessionId ? prev : null,
        );
      }
      if (childStackRef.current.length > 0) {
        retireChildViewKeys(childStackRef.current);
        childStackRef.current = [];
        setChildStack([]);
        if (
          sessionId === selectedSessionIdRef.current &&
          window.history.state?.podiumChild
        ) {
          window.history.back();
        }
      }
      selectedSessionIdRef.current = sessionId;
      setSelectedSessionId(sessionId);
      dismissSessionOsNotifications(sessionId);
    },
    [dismissSessionOsNotifications, retireChildViewKeys],
  );

  const handleToggleShowSubagents = useCallback(() => {
    const next = !showSubagentsRef.current;
    showSubagentsRef.current = next;
    setShowSubagents(next);
    if (!next) {
      setSessions((prev) =>
        prev.filter(
          (s) =>
            !isConfirmedSubagentSession(s) ||
            s.id === selectedSessionIdRef.current,
        ),
      );
      return;
    }
    void loadInitialData();
  }, [loadInitialData]);

  const handleSelectSubagentSession = useCallback(
    (child: UnifiedSession) => {
      const parentId = child.lineage?.parentSessionId;
      if (!parentId) {
        handleSelectSession(child.id);
        return;
      }
      setPendingTarget(undefined);
      draftNavEpochRef.current += 1;
      pendingForkRef.current = null;
      setNewChatView(hasNewChatPrompt.current ? "list" : "closed");
      if (!hasNewChatPrompt.current) setRestoredDraft(null);
      if (parentId !== selectedSessionIdRef.current) {
        setSessionConfigOptions(null);
        setOptimisticUserMessage((prev) =>
          prev && prev.sessionId === parentId ? prev : null,
        );
      }
      if (childStackRef.current.length > 0) {
        retireChildViewKeys(childStackRef.current);
      }
      selectedSessionIdRef.current = parentId;
      setSelectedSessionId(parentId);
      dismissSessionOsNotifications(parentId);
      const taskId =
        child.lineage?.taskId || safeChildTaskIdFallback(child.nativeId);
      const owner = resolveOwnerForSession(parentId);
      const viewKey = `${parentId}::task:${taskId}:${++childViewSeqRef.current}`;
      setChildStack([
        {
          viewKey,
          parentSessionId: parentId,
          ownerNodeId: owner.ownerNodeId,
          ownerSessionId: parentId,
          taskId,
          label: child.lineage?.label?.trim() || child.title,
          ...(child.title &&
          child.lineage?.label &&
          child.title !== child.lineage.label
            ? { detail: child.title }
            : {}),
          childSessionId: child.id,
          ...(child.lineage?.spawnCallId
            ? { originCallId: child.lineage.spawnCallId }
            : {}),
          fallbackJumpToOriginCall: true,
        },
      ]);
    },
    [
      handleSelectSession,
      dismissSessionOsNotifications,
      resolveOwnerForSession,
      retireChildViewKeys,
    ],
  );

  const goToPending = () => {
    const target = nextPending(
      pendingTargets,
      selectedSessionId,
      pendingTarget,
    );
    if (!target) return;
    handleSelectSession(target.sessionId);
    setPendingTarget({ ...target });
  };

  const showSessionList = useCallback(() => {
    setPendingTarget(undefined);
    if (newChatView === "list" && !selectedSessionIdRef.current) return;
    if (newChatView === "form") {
      setNewChatView("list");
      window.requestAnimationFrame(() => {
        document.querySelector<HTMLElement>("[data-new-chat-trigger]")?.focus();
      });
      return;
    }
    draftNavEpochRef.current += 1;
    pendingForkRef.current = null;
    if (newChatView === "closed") setRestoredDraft(null);
    setSessionConfigOptions(null);
    setOptimisticUserMessage(null);
    selectedSessionIdRef.current = null;
    setSelectedSessionId(null);
  }, [newChatView]);

  const previewOwner =
    selectedSessionEndpointId === "local" ? localNode : selectedPeer;
  // Preserve a loaded document across transport outages only while its owner is still trusted.
  const keepPreview =
    selectedSessionEndpointId === "local" ||
    (selectedPeer?.enabled &&
      (selectedPeer.status === "connected" ||
        selectedPeer.status === "connecting" ||
        selectedPeer.status === "unreachable"));
  const preview = useResourcePreview(
    isAuthorized &&
      keepPreview &&
      localNode?.nodeId &&
      selectedSession &&
      previewOwner?.nodeId
      ? JSON.stringify([
          localNode?.nodeId,
          previewOwner.nodeId,
          selectedSession.id,
        ])
      : undefined,
  );
  const [activityDrawer, setActivityDrawer] = useState<{
    sessionId: string;
    triggerEl: HTMLElement | null;
  } | null>(null);
  const [jumpToCallRequest, setJumpToCallRequest] = useState<{
    id: number;
    sessionId: string;
    callId: string;
  } | null>(null);
  const jumpToCallSeqRef = useRef(0);
  const activityDrawerOpen = Boolean(
    selectedSession &&
    activityDrawer &&
    activityDrawer.sessionId === selectedSession.id &&
    !preview.current,
  );
  useLayoutEffect(() => {
    setActivityDrawer((prev) =>
      isAuthorized &&
      prev &&
      selectedSession &&
      prev.sessionId === selectedSession.id
        ? prev
        : null,
    );
    setJumpToCallRequest((prev) =>
      isAuthorized &&
      prev &&
      selectedSession &&
      prev.sessionId === selectedSession.id
        ? prev
        : null,
    );
  }, [selectedSession?.id, isAuthorized]);
  const openPreviewExclusive = useCallback(
    (link: PreviewLink, scroll?: number) => {
      setActivityDrawer(null);
      preview.open(link, scroll);
    },
    [preview.open],
  );
  const handleOpenActivityDrawer = useCallback(
    (triggerEl?: HTMLElement | null) => {
      if (!selectedSession) return;
      if (preview.current) {
        preview.close(false);
      }
      setActivityDrawer({
        sessionId: selectedSession.id,
        triggerEl: triggerEl ?? null,
      });
    },
    [selectedSession, preview],
  );
  const handleToggleActivityDrawer = useCallback(
    (triggerEl?: HTMLElement | null) => {
      if (!selectedSession) return;
      if (
        activityDrawer &&
        activityDrawer.sessionId === selectedSession.id &&
        !preview.current
      ) {
        setActivityDrawer(null);
        return;
      }
      handleOpenActivityDrawer(triggerEl);
    },
    [
      selectedSession,
      activityDrawer,
      preview.current,
      handleOpenActivityDrawer,
    ],
  );
  const loadedToolCallIds = useMemo(() => {
    const ids = new Set<string>();
    if (activeChild) {
      if (childReplay?.viewKey !== activeChild.viewKey) {
        return ids;
      }
      for (const ev of childEvents) {
        if (ev.type === "tool_call") {
          ids.add(ev.callId);
        }
      }
      return ids;
    }
    if (!selectedSessionId || transcriptReplay?.id !== selectedSessionId) {
      return ids;
    }
    for (const ev of events) {
      if (ev.type === "tool_call") {
        ids.add(ev.callId);
      }
    }
    return ids;
  }, [
    activeChild,
    childReplay?.viewKey,
    childEvents,
    selectedSessionId,
    transcriptReplay?.id,
    events,
  ]);
  const handleJumpToCallFromDrawer = useCallback(
    (callId: string) => {
      const targetKey = activeChildRef.current?.viewKey ?? selectedSessionId;
      if (!targetKey) return;
      setJumpToCallRequest({
        id: ++jumpToCallSeqRef.current,
        sessionId: targetKey,
        callId,
      });
    },
    [selectedSessionId],
  );
  const handleJumpToCallHandled = useCallback((id: number) => {
    setJumpToCallRequest((prev) => (prev?.id === id ? null : prev));
  }, []);
  const handleJumpToInteractionFromDrawer = useCallback(
    (requestId: string) => {
      if (!selectedSessionId) return;
      setPendingTarget({ sessionId: selectedSessionId, requestId });
    },
    [selectedSessionId],
  );
  const openTaskTranscript = useCallback(
    (
      target: TaskTranscriptTarget,
      options?: { fromActivityDrawer?: boolean },
    ) => {
      if (!selectedSessionId) return;
      setActivityDrawer(null);
      if (preview.current) {
        if (
          window.history.state?.podiumPreview &&
          childStackRef.current.length === 0
        ) {
          // Opening the first child transcript directly from a covering
          // ResourcePreview replaces the preview sentinel with the child
          // sentinel in place so we do not trigger an asynchronous
          // `history.back()` that would race with the newly pushed child view.
          // When already inside a child view (`childStack.length > 0`), a
          // `podiumChild` sentinel already sits beneath `podiumPreview`, so a
          // normal `preview.close(false)` unwinds cleanly onto it without
          // stacking two consecutive `podiumChild` entries.
          const state = { ...window.history.state };
          delete state.podiumPreview;
          state.podiumChild = true;
          window.history.replaceState(state, "", window.location.href);
          preview.close(false, { skipHistoryBack: true });
        } else {
          preview.close(false);
        }
      }
      const owner = resolveOwnerForSession(selectedSessionId);
      setChildStack((prev) => {
        if (prev.length >= MAX_CHILD_STACK_DEPTH) {
          return prev;
        }
        const top = prev.at(-1);
        const ownerSessionId = top
          ? (top.childSessionId ?? top.ownerSessionId)
          : selectedSessionId;
        const viewKey = `${selectedSessionId}::task:${ownerSessionId}:${target.taskId}:${++childViewSeqRef.current}`;
        return [
          ...prev,
          {
            viewKey,
            parentSessionId: selectedSessionId,
            ownerNodeId: top?.ownerNodeId ?? owner.ownerNodeId,
            ownerSessionId,
            taskId: target.taskId,
            label: target.label,
            ...(target.detail ? { detail: target.detail } : {}),
            ...(target.childSessionId
              ? { childSessionId: target.childSessionId }
              : {}),
            ...(target.originCallId
              ? { originCallId: target.originCallId }
              : {}),
            ...(options?.fromActivityDrawer && prev.length === 0
              ? { fallbackJumpToOriginCall: true }
              : {}),
          },
        ];
      });
    },
    [selectedSessionId, preview, resolveOwnerForSession],
  );
  const handleOpenTaskTranscriptFromInline = useCallback(
    (target: TaskTranscriptTarget) => openTaskTranscript(target),
    [openTaskTranscript],
  );
  const handleOpenTaskTranscriptFromDrawer = useCallback(
    (target: TaskTranscriptTarget) =>
      openTaskTranscript(target, { fromActivityDrawer: true }),
    [openTaskTranscript],
  );
  const handleOpenTaskOutputFromDrawer = useCallback(
    (task: SessionTask) => {
      if (!selectedSessionId) return;
      const ownerSessionId = activeChildRef.current
        ? (activeChildRef.current.childSessionId ??
          activeChildRef.current.ownerSessionId)
        : selectedSessionId;
      openPreviewExclusive({
        kind: "taskOutput",
        sessionId: ownerSessionId,
        taskId: task.id,
        label: task.label,
        running: task.state === "running",
      });
    },
    [selectedSessionId, openPreviewExclusive],
  );
  const handleStopTaskFromDrawer = useCallback(
    async (task: SessionTask, snapshot: SessionTaskSnapshot) => {
      if (!selectedSessionId) return;
      const owner = resolveOwnerForSession(selectedSessionId);
      if (!owner.ready || !owner.ownerNodeId) {
        throw new Error("The session host is currently unreachable.");
      }
      const targetSessionId = snapshot.sessionId;
      try {
        await stopSessionTask(targetSessionId, task.id, {
          ownerNodeId: owner.ownerNodeId,
          generation: snapshot.generation,
          revision: snapshot.revision,
          ...(task.kind === "subagent" && task.activeChildTurnId
            ? { expectedTurnId: task.activeChildTurnId }
            : {}),
        });
      } catch (err) {
        if (isAuthOrOriginError(err)) {
          handleControlError(err);
        }
        throw err;
      }
    },
    [selectedSessionId, resolveOwnerForSession, handleControlError],
  );
  const handleOpenInteractionOrigin = useCallback(
    (interaction: PendingInteraction) => {
      const origin = interaction.origin;
      if (!origin || !selectedSessionId) return;
      const matchedTask =
        sessionTaskSnapshot?.sessionId === selectedSessionId
          ? sessionTaskSnapshot.tasks.find(
              (t) =>
                t.id === origin.taskId ||
                (origin.childSessionId !== undefined &&
                  t.childSessionId === origin.childSessionId),
            )
          : undefined;
      const resolvedTaskId = matchedTask?.id ?? origin.taskId;
      if (
        resolvedTaskId &&
        (matchedTask?.capabilities.openTranscript || origin.childSessionId)
      ) {
        openTaskTranscript({
          taskId: resolvedTaskId,
          label: matchedTask?.label ?? origin.label ?? "Subagent",
          ...(matchedTask?.detail ? { detail: matchedTask.detail } : {}),
          ...((matchedTask?.childSessionId ?? origin.childSessionId)
            ? {
                childSessionId:
                  matchedTask?.childSessionId ?? origin.childSessionId,
              }
            : {}),
          ...(matchedTask?.originCallId
            ? { originCallId: matchedTask.originCallId }
            : {}),
        });
        return;
      }
      handleOpenActivityDrawer(null);
    },
    [
      selectedSessionId,
      sessionTaskSnapshot,
      openTaskTranscript,
      handleOpenActivityDrawer,
    ],
  );
  const popChildFromHistory = useCallback(() => {
    setActivityDrawer(null);
    const currentStack = childStackRef.current;
    if (!currentStack.length) return;
    const popped = currentStack[currentStack.length - 1];
    retireChildViewKeys([popped]);
    const leavingRoot = currentStack.length === 1 ? currentStack[0] : undefined;
    const nextStack = currentStack.slice(0, -1);
    setChildStack(nextStack);
    if (
      leavingRoot &&
      leavingRoot.fallbackJumpToOriginCall &&
      leavingRoot.originCallId &&
      !readingPositions.current.has(leavingRoot.parentSessionId)
    ) {
      setJumpToCallRequest({
        id: ++jumpToCallSeqRef.current,
        sessionId: leavingRoot.parentSessionId,
        callId: leavingRoot.originCallId,
      });
    }
  }, [retireChildViewKeys]);
  const handlePopChild = useCallback(() => {
    if (window.history.state?.podiumChild) {
      window.history.back();
      return;
    }
    popChildFromHistory();
  }, [popChildFromHistory]);
  const handlePopChildToDepth = useCallback(
    (targetDepth: number) => {
      setActivityDrawer(null);
      const currentStack = childStackRef.current;
      if (targetDepth <= 0) {
        const rootEntry = currentStack[0];
        retireChildViewKeys(currentStack);
        childStackRef.current = [];
        setChildStack([]);
        if (window.history.state?.podiumChild) {
          window.history.back();
        }
        if (
          rootEntry &&
          rootEntry.fallbackJumpToOriginCall &&
          rootEntry.originCallId &&
          !readingPositions.current.has(rootEntry.parentSessionId)
        ) {
          setJumpToCallRequest({
            id: ++jumpToCallSeqRef.current,
            sessionId: rootEntry.parentSessionId,
            callId: rootEntry.originCallId,
          });
        }
        return;
      }
      if (targetDepth < currentStack.length) {
        retireChildViewKeys(currentStack.slice(targetDepth));
        setChildStack(currentStack.slice(0, targetDepth));
      }
    },
    [retireChildViewKeys],
  );
  const handleReturnToParent = useCallback(() => {
    if (
      childStackRef.current.length === 1 &&
      window.history.state?.podiumChild
    ) {
      window.history.back();
      return;
    }
    handlePopChildToDepth(0);
  }, [handlePopChildToDepth]);
  const childHistoryControl = useMemo(
    () => ({
      depth: childStack.length,
      pop: () => {
        popChildFromHistory();
      },
    }),
    [childStack.length, popChildFromHistory],
  );
  const handleBackMobile = useSessionHistory(
    selectedSessionId,
    isCreatingChat,
    handleSelectSession,
    handleStartNewChat,
    showSessionList,
    preview,
    childHistoryControl,
  );
  const handleBackMobileRef = useRef(handleBackMobile);
  handleBackMobileRef.current = handleBackMobile;

  const emitForegroundFallbackNotification = useCallback(
    (params: {
      agentId: UnifiedSession["agentId"];
      kind: PodiumAlertKind;
      isRemote: boolean;
      sessionId?: string;
    }) => {
      if (!fallbackEnabledRef.current) {
        return;
      }
      if (
        isPushSubscriptionHealthyAndActive(
          currentPushSubRef.current,
          pushVapidMismatchRef.current,
        )
      ) {
        return;
      }
      const effectivePrefs =
        currentPushSubRef.current?.preferences ?? fallbackPrefsRef.current;
      if (effectivePrefs.muted) {
        return;
      }
      if (params.kind === "turn_complete" && !effectivePrefs.turnComplete) {
        return;
      }
      if (
        typeof window === "undefined" ||
        !("Notification" in window) ||
        window.Notification.permission !== "granted"
      ) {
        return;
      }
      // Suppress when this tab is both visible AND focused on the exact same session.
      const isHidden =
        typeof document !== "undefined" &&
        document.visibilityState === "hidden";
      const isFocused =
        typeof document !== "undefined" &&
        typeof document.hasFocus === "function"
          ? document.hasFocus()
          : !isHidden;
      if (
        !isHidden &&
        isFocused &&
        params.sessionId &&
        selectedSessionIdRef.current === params.sessionId
      ) {
        return;
      }

      const { title, body } = buildRedactedNotificationContent(
        params.agentId,
        params.kind,
        params.isRemote,
      );
      const tag = computeRedactedNotificationTag(params.kind, params.sessionId);
      const targetSessionId =
        params.sessionId && isSafePodiumSessionId(params.sessionId)
          ? params.sessionId
          : undefined;

      try {
        const instance = new window.Notification(title, {
          body,
          tag,
          icon: "/podium/icons/icon-192.png",
        });
        const mapKey = targetSessionId ?? "__generic__";
        const bucket = fallbackNotificationsRef.current.get(mapKey) ?? [];
        bucket.push(instance);
        fallbackNotificationsRef.current.set(mapKey, bucket);
        instance.onclick = () => {
          try {
            window.focus();
          } catch {
            // Ignore focus restrictions.
          }
          setDoctorModalOpen(false);
          setEndpointsModalOpen(false);
          setRemoteModalOpen(false);
          setNotificationsModalOpen(false);
          if (targetSessionId) {
            handleSelectSession(targetSessionId);
          } else {
            handleBackMobileRef.current();
          }
          instance.close();
        };
        instance.onclose = () => {
          const list = fallbackNotificationsRef.current.get(mapKey);
          if (!list) {
            return;
          }
          const remaining = list.filter((item) => item !== instance);
          if (remaining.length === 0) {
            fallbackNotificationsRef.current.delete(mapKey);
          } else {
            fallbackNotificationsRef.current.set(mapKey, remaining);
          }
        };
      } catch {
        // Mobile Chrome throws on `new Notification()`; fall back to SW showNotification.
        void getExistingPodiumSwRegistration().then((reg) => {
          if (!reg || typeof reg.showNotification !== "function") {
            return;
          }
          const url = targetSessionId
            ? `/podium?session=${encodeURIComponent(targetSessionId)}`
            : "/podium";
          void reg.showNotification(title, {
            body,
            tag,
            icon: "/podium/icons/icon-192.png",
            data: {
              url,
              sessionId: targetSessionId ?? null,
              kind: params.kind,
            },
          });
        });
      }
    },
    [handleSelectSession],
  );

  const maybeShowForegroundFallbackAlert = useCallback(
    (
      prev: UnifiedSession | undefined,
      incoming: UnifiedSession,
      live?: ReadonlySet<string> | "reconnect",
    ) => {
      // Skip all tracking allocations when foreground fallback is disabled or
      // suppressed by a healthy Web Push subscription.
      if (
        !fallbackEnabledRef.current ||
        isPushSubscriptionHealthyAndActive(
          currentPushSubRef.current,
          pushVapidMismatchRef.current,
        )
      ) {
        cancelFallbackTurnCompleteTimer(incoming.id);
        return;
      }

      if (isNotificationExcludedSession(incoming)) {
        cancelFallbackTurnCompleteTimer(incoming.id);
        return;
      }

      const recordFallbackKey = (key: string) => {
        const set = fallbackNotifiedRequestsRef.current;
        if (set.has(key)) {
          set.delete(key);
        }
        set.add(key);
        while (set.size > 500) {
          const oldest = set.values().next().value;
          if (oldest === undefined) {
            break;
          }
          set.delete(oldest);
        }
      };

      const recordCooldown = (key: string, now: number): boolean => {
        const map = fallbackCooldownsRef.current;
        const last = map.get(key) ?? 0;
        if (now - last < 5_000) {
          return false;
        }
        map.set(key, now);
        if (map.size > 500) {
          for (const [k, ts] of map) {
            if (now - ts >= 5_000) {
              map.delete(k);
            }
          }
        }
        return true;
      };

      const isRemote =
        getSessionEndpointId(incoming) !== "local" ||
        incoming.id.startsWith("ep:");
      const pending = notificationRequests(incoming);
      if (pending.length > 0) {
        const prevPendingIds = new Set(
          (prev ? notificationRequests(prev) : []).map((p) => p.requestId),
        );
        for (const item of pending) {
          const reqKey = `${incoming.id}:${item.requestId}`;
          if (
            (!live || live === "reconnect" || live.has(reqKey)) &&
            !prevPendingIds.has(item.requestId) &&
            !fallbackNotifiedRequestsRef.current.has(reqKey)
          ) {
            recordFallbackKey(reqKey);
            emitForegroundFallbackNotification({
              agentId: incoming.agentId,
              kind: item.kind === "user_input" ? "question" : "approval",
              isRemote,
              sessionId: incoming.id,
            });
          }
        }
      } else if (
        !live &&
        (incoming.status === "waiting_approval" ||
          incoming.status === "waiting_question") &&
        prev !== undefined &&
        (prev.status !== incoming.status ||
          prev.updatedAt !== incoming.updatedAt)
      ) {
        const key = `${incoming.id}:status:${incoming.status}:${incoming.updatedAt}`;
        if (!fallbackNotifiedRequestsRef.current.has(key)) {
          recordFallbackKey(key);
          emitForegroundFallbackNotification({
            agentId: incoming.agentId,
            kind:
              incoming.status === "waiting_question" ? "question" : "approval",
            isRemote,
            sessionId: incoming.id,
          });
        }
      }

      // A peer snapshot can include unrelated history alongside its buffered requests.
      if (live) {
        cancelFallbackTurnCompleteTimer(incoming.id);
        return;
      }
      const enteredError =
        incoming.status === "error" && prev?.status !== "error";
      const newLastError =
        Boolean(incoming.lastError) && incoming.lastError !== prev?.lastError;
      const isFreshWhenUntracked =
        prev !== undefined ||
        (() => {
          const updatedMs = Date.parse(incoming.updatedAt);
          return (
            !Number.isFinite(updatedMs) || Date.now() - updatedMs <= 60_000
          );
        })();
      const errorTriggered =
        isFreshWhenUntracked && (enteredError || newLastError);
      if (errorTriggered) {
        const now = Date.now();
        if (recordCooldown(`${incoming.id}:error`, now)) {
          emitForegroundFallbackNotification({
            agentId: incoming.agentId,
            kind: "error",
            isRemote,
            sessionId: incoming.id,
          });
        }
      }

      const isForegroundActive = (session: UnifiedSession): boolean =>
        session.status === "running" ||
        session.status === "waiting_approval" ||
        session.status === "waiting_question" ||
        notificationRequests(session).some((p) => !p.origin);

      const nextForegroundActive = isForegroundActive(incoming);
      if (
        incoming.status !== "idle" ||
        nextForegroundActive ||
        errorTriggered
      ) {
        cancelFallbackTurnCompleteTimer(incoming.id);
      } else if (prev !== undefined && isForegroundActive(prev)) {
        if (prev.status === "running") {
          cancelFallbackTurnCompleteTimer(incoming.id);
          const now = Date.now();
          if (recordCooldown(`${incoming.id}:turn_complete`, now)) {
            emitForegroundFallbackNotification({
              agentId: incoming.agentId,
              kind: "turn_complete",
              isRemote,
              sessionId: incoming.id,
            });
          }
        } else {
          cancelFallbackTurnCompleteTimer(incoming.id);
          const targetId = incoming.id;
          const targetAgentId = incoming.agentId;
          const timer = window.setTimeout(() => {
            fallbackTurnCompleteTimersRef.current.delete(targetId);
            const current =
              fallbackLatestSessionsRef.current.get(targetId) ??
              sessionsRef.current.find((s) => s.id === targetId);
            if (
              !current ||
              isNotificationExcludedSession(current) ||
              current.status !== "idle" ||
              isForegroundActive(current)
            ) {
              return;
            }
            const now = Date.now();
            if (recordCooldown(`${targetId}:turn_complete`, now)) {
              emitForegroundFallbackNotification({
                agentId: targetAgentId,
                kind: "turn_complete",
                isRemote,
                sessionId: targetId,
              });
            }
          }, 2_000);
          fallbackTurnCompleteTimersRef.current.set(targetId, timer);
        }
      }
    },
    [cancelFallbackTurnCompleteTimer, emitForegroundFallbackNotification],
  );

  const maybeShowForegroundFallbackRemovedError = useCallback(
    (sessionId: string, removedSession?: UnifiedSession) => {
      cancelFallbackTurnCompleteTimer(sessionId);
      if (isNotificationExcludedSession(removedSession)) {
        return;
      }
      const agentId =
        removedSession?.agentId ?? extractAgentIdFromSessionId(sessionId);
      if (!agentId) {
        return;
      }
      const isRemote = removedSession
        ? getSessionEndpointId(removedSession) !== "local" ||
          removedSession.id.startsWith("ep:")
        : sessionId.startsWith("ep:");
      emitForegroundFallbackNotification({
        agentId,
        kind: "error",
        isRemote,
      });
    },
    [cancelFallbackTurnCompleteTimer, emitForegroundFallbackNotification],
  );

  const maybeShowForegroundFallbackAlertRef = useRef(
    maybeShowForegroundFallbackAlert,
  );
  maybeShowForegroundFallbackAlertRef.current =
    maybeShowForegroundFallbackAlert;
  const maybeShowForegroundFallbackRemovedErrorRef = useRef(
    maybeShowForegroundFallbackRemovedError,
  );
  maybeShowForegroundFallbackRemovedErrorRef.current =
    maybeShowForegroundFallbackRemovedError;

  // Unconditional Service Worker message listener for notificationclick deep-linking
  // (works on both authorized view and LoginScreen by preserving ?session= in URL).
  useEffect(() => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
      return;
    }
    const onSwMessage = (event: MessageEvent) => {
      const msg = event.data as
        | {
            type?: string;
            sessionId?: string | null;
            url?: string;
            endpoint?: string;
          }
        | undefined;
      if (!msg) {
        return;
      }
      if (
        msg.type === "podium:push-endpoint-synced" &&
        typeof msg.endpoint === "string" &&
        msg.endpoint.length > 0
      ) {
        writeLastSyncedEndpoint(msg.endpoint);
        return;
      }
      if (msg.type !== "podium:open-session") {
        return;
      }
      setDoctorModalOpen(false);
      setEndpointsModalOpen(false);
      setRemoteModalOpen(false);
      setNotificationsModalOpen(false);
      if (typeof msg.sessionId === "string" && msg.sessionId.length > 0) {
        if (!isSafePodiumSessionId(msg.sessionId)) {
          return;
        }
        handleSelectSession(msg.sessionId);
      } else {
        // A generic notification opens the list, including on narrow screens.
        handleBackMobileRef.current();
        dismissSessionOsNotifications(null);
      }
    };
    navigator.serviceWorker.addEventListener("message", onSwMessage);
    return () => {
      navigator.serviceWorker.removeEventListener("message", onSwMessage);
    };
  }, [handleSelectSession, dismissSessionOsNotifications]);

  // Dismiss OS notifications for the currently open session whenever it becomes visible/focused.
  useEffect(() => {
    const clearIfVisible = () => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "visible" &&
        selectedSessionIdRef.current
      ) {
        dismissSessionOsNotifications(selectedSessionIdRef.current);
      }
    };
    clearIfVisible();
    window.addEventListener("focus", clearIfVisible);
    document.addEventListener("visibilitychange", clearIfVisible);
    return () => {
      window.removeEventListener("focus", clearIfVisible);
      document.removeEventListener("visibilitychange", clearIfVisible);
    };
  }, [selectedSessionId, dismissSessionOsNotifications]);

  const triggerThrottledWake = useCallback((bypassThrottle = false) => {
    if (!endpointAccessRef.current?.federationAllowed) {
      return;
    }
    if (!endpointsRef.current.some(isEndpointOffline)) {
      return;
    }
    const now = Date.now();
    if (
      !bypassThrottle &&
      now - lastVisibilityWakeAtRef.current < VISIBILITY_WAKE_THROTTLE_MS
    ) {
      return;
    }
    lastVisibilityWakeAtRef.current = now;
    void wakeOfflineEndpoints().catch(() => undefined);
  }, []);

  // Wake sleeping/offline remote endpoints when returning to a backgrounded tab,
  // throttled client-side (plus server-side 5s per-endpoint cooldown). If the
  // global SSE stream is momentarily reconnecting on mobile resume, defer the
  // wake until `globalConn === "connected"` so `federatedListeners.size > 0`.
  useEffect(() => {
    if (!isAuthorized) {
      pendingVisibilityWakeRef.current = false;
      pendingTunnelAuthFallbackRef.current = false;
      return;
    }
    const wakeIfOffline = () => {
      if (typeof document === "undefined") {
        return;
      }
      if (document.visibilityState !== "visible") {
        pendingVisibilityWakeRef.current = false;
        pendingTunnelAuthFallbackRef.current = false;
        return;
      }
      if (globalConnRef.current !== "connected") {
        pendingVisibilityWakeRef.current = true;
        pendingTunnelAuthFallbackRef.current = true;
        return;
      }
      pendingVisibilityWakeRef.current = false;
      pendingTunnelAuthFallbackRef.current = false;
      triggerThrottledWake(false);
      if (
        verifiedPrimaryRef.current &&
        verifiedPrimaryRef.current === currentPrimary.current
      ) {
        bumpTunnelAuthFallback();
      } else {
        pendingTunnelAuthFallbackRef.current = true;
      }
    };
    document.addEventListener("visibilitychange", wakeIfOffline);
    return () => {
      document.removeEventListener("visibilitychange", wakeIfOffline);
    };
  }, [
    isAuthorized,
    verifiedPrimary,
    triggerThrottledWake,
    bumpTunnelAuthFallback,
  ]);

  useEffect(() => {
    if (
      !isAuthorized ||
      globalConn !== "connected" ||
      !pendingVisibilityWakeRef.current
    ) {
      return;
    }
    pendingVisibilityWakeRef.current = false;
    if (
      typeof document !== "undefined" &&
      document.visibilityState !== "visible"
    ) {
      return;
    }
    triggerThrottledWake(false);
  }, [isAuthorized, globalConn, triggerThrottledWake]);

  // Lightweight post-auth push reconciliation + visibility re-check: makes ZERO
  // network calls when no local PushSubscription exists in this browser.
  useEffect(() => {
    if (!isAuthorized) {
      return;
    }
    let cancelled = false;
    let lastCheckedAt = 0;

    const reconcileLocalPush = async (force = false) => {
      const now = Date.now();
      if (!force && now - lastCheckedAt < 30_000) {
        return;
      }
      lastCheckedAt = now;
      const reg = await getExistingPodiumSwRegistration();
      if (cancelled) {
        return;
      }
      if (!reg?.pushManager) {
        if (currentPushSubRef.current !== null) {
          setCurrentPushSub(null);
          setPushVapidMismatch(false);
          setPushNeedsReSync(false);
        }
        return;
      }
      let localSub: PushSubscription | null = null;
      try {
        localSub = await reg.pushManager.getSubscription();
      } catch {
        return;
      }
      if (cancelled) {
        return;
      }
      if (!localSub) {
        if (currentPushSubRef.current !== null) {
          setCurrentPushSub(null);
          setPushVapidMismatch(false);
          setPushNeedsReSync(false);
        }
        return;
      }
      try {
        const cfg = await fetchNotificationsConfig();
        if (cancelled || !cfg.notificationsAllowed) {
          return;
        }
        const subAppKey = getSubscriptionApplicationServerKeyB64(localSub);
        const mismatch = Boolean(
          !cfg.vapidReady ||
          cfg.secretCorrupt ||
          (cfg.vapidPublicKey && subAppKey && subAppKey !== cfg.vapidPublicKey),
        );
        const lookup = await lookupPushSubscription(localSub.endpoint);
        if (cancelled) {
          return;
        }
        if (lookup.subscription) {
          writeStoredPushSubscriptionId(lookup.subscription.id);
          writeLastSyncedEndpoint(localSub.endpoint);
          setCurrentPushSub(lookup.subscription);
          setPushVapidMismatch(mismatch);
          setPushNeedsReSync(false);
          setNotifPermission(detectNotificationCapabilities().permission);
          return;
        }
        // Retry conditional replacement if the SW rotated the endpoint while signed out.
        const lastSynced = await readSharedLastSyncedEndpoint();
        if (cancelled) {
          return;
        }
        if (lastSynced && lastSynced !== localSub.endpoint) {
          const keys = extractPushSubscriptionKeys(localSub);
          if (keys) {
            try {
              const replaced = await upsertPushSubscription({
                endpoint: localSub.endpoint,
                previousEndpoint: lastSynced,
                replaceOnly: true,
                keys,
              });
              if (!cancelled) {
                writeStoredPushSubscriptionId(replaced.id);
                writeLastSyncedEndpoint(localSub.endpoint);
                setCurrentPushSub(replaced);
                setPushVapidMismatch(mismatch);
                setPushNeedsReSync(false);
              }
              return;
            } catch (err) {
              if (
                err instanceof ApiError &&
                err.status === 404 &&
                err.code !== "endpoint_feature_unsupported"
              ) {
                // Device was deleted on the server — do not resurrect.
                writeStoredPushSubscriptionId(null);
                writeLastSyncedEndpoint(null);
                if (!cancelled) {
                  setCurrentPushSub(null);
                  setPushNeedsReSync(false);
                }
                return;
              }
              if (err instanceof ApiError && err.status === 409) {
                if (!cancelled) {
                  setCurrentPushSub(null);
                  setPushNeedsReSync(true);
                }
                return;
              }
            }
          }
        }
        if (!cancelled) {
          setCurrentPushSub(null);
          setPushVapidMismatch(mismatch);
          setPushNeedsReSync(Boolean(readStoredPushSubscriptionId()));
        }
      } catch {
        // Non-fatal background sync failure.
      }
    };

    void reconcileLocalPush(true);
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        void reconcileLocalPush(false);
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [isAuthorized]);

  const handleCreateSession = useCallback(
    async (input: CreateSessionInput) => {
      const submitEpoch = newChatGeneration.current;
      const primary = currentPrimary.current;
      const connection = connectionVersion.current;
      const retired = () =>
        primary
          ? primary !== currentPrimary.current
          : connection !== connectionVersion.current;
      const result = await createSession(input).catch((err: unknown) => {
        if (retired()) return;
        if (isAuthOrOriginError(err)) void checkAuth();
        throw err;
      });
      const createdEpId = getSessionEndpointId(result?.session);
      const peerUnavailable =
        createdEpId !== "local" &&
        (deletedEndpointsRef.current.has(createdEpId) ||
          !endpointsRef.current.some(
            (ep) => ep.id === createdEpId && ep.enabled,
          ));
      if (!result || retired() || peerUnavailable) {
        // A resolved submit clears the form's request ID. Keep it for an
        // explicit retry if the original draft is still on screen.
        if (newChatGeneration.current === submitEpoch) {
          throw new Error(
            "The connection changed while starting this chat. Check the session list before retrying.",
          );
        }
        return;
      }
      const created = result.session;
      const alreadyRemoved = removedSessionReasonsRef.current.get(created.id);

      if (alreadyRemoved) {
        // Fast-failure `session_removed` arrived BEFORE the `201` HTTP response:
        // never resurrect the dead row. Keep/restore Draft View with error message.
        if (newChatGeneration.current === submitEpoch) {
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
        return upsertSession(prev, created);
      });

      if (newChatGeneration.current === submitEpoch) {
        setNewChatView("closed");
        setRestoredDraft(null);
        if (!newChatVisible.current) return;
        setSelectedSidebarAgent((prev) =>
          prev !== "all" && prev !== created.agentId ? "all" : prev,
        );
        const nextOpt = {
          sessionId: created.id,
          endpointId: input.endpointId ?? getSessionEndpointId(created),
          text: input.text,
          agentId: input.agentId,
          cwd: created.cwd || input.cwd,
          config: input.config,
        };
        optimisticUserMessageRef.current = nextOpt;
        setOptimisticUserMessage(nextOpt);
        selectedSessionIdRef.current = created.id;
        setSelectedSessionId(created.id);
      }
    },
    [checkAuth],
  );

  const handleRestoreOptimisticToDraft = useCallback(() => {
    const opt = optimisticUserMessageRef.current;
    if (!opt) {
      return;
    }
    const rawTargetEp = opt.endpointId ?? "local";
    const targetEp =
      rawTargetEp === "local" ||
      endpointsRef.current.some((ep) => ep.id === rawTargetEp && ep.enabled)
        ? rawTargetEp
        : "local";
    draftNavEpochRef.current += 1;
    pendingForkRef.current = null;
    selectedSessionIdRef.current = null;
    setSelectedSessionId(null);
    setOptimisticUserMessage(null);
    setNewChatEndpointId(targetEp);
    setRemoteAgentsError(null);
    setNewChatView("form");
    setRestoredDraft({
      id: restoredDraftSeqRef.current++,
      endpointId: targetEp,
      agentId: opt.agentId,
      cwd: targetEp === rawTargetEp ? opt.cwd : "",
      text: opt.text,
      config: targetEp === rawTargetEp ? opt.config : undefined,
    });
    void loadWorkspaces(targetEp);
    if (targetEp !== "local") {
      void loadRemoteAgents(targetEp).catch(() => undefined);
    }
  }, [loadWorkspaces, loadRemoteAgents]);

  const handleLogout = async () => {
    endpointScope.current++;
    setPendingTarget(undefined);
    connectionVersion.current++;
    envRefreshEpochRef.current += 1;
    configFetchEpochRef.current += 1;
    draftNavEpochRef.current += 1;
    workspaceFetchEpochRef.current += 1;
    selectedSessionIdRef.current = null;
    agentConfigCacheRef.current = {};
    agentConfigEpochRef.current = {};
    removedSessionReasonsRef.current.clear();
    createdSessionIdsRef.current.clear();
    deletedEndpointsRef.current.clear();
    endpointListMutationVersionRef.current += 1;
    scan.current = null;
    setSessionsLoading(false);
    remoteAgentsEpochRef.current = {};
    forkingSessionIdRef.current = null;
    setAuthStatus(null);
    verifyHosts(undefined);
    drafts.clear();
    readingPositions.current.clear();
    activityMemory.current.clear();
    pendingForkRef.current = null;
    setForkDialog(null);
    setDeleteDialog(null);
    setForkFallbackError(null);
    setActivityDrawer(null);
    setJumpToCallRequest(null);
    setChildStack([]);
    setShowSubagents(false);
    showSubagentsRef.current = false;
    // Remove ONLY this browser's Podium-owned push subscription while the session cookie is still valid.
    try {
      let currentDeviceSubId =
        currentPushSubRef.current?.id ?? readStoredPushSubscriptionId();
      const swReg = await getExistingPodiumSwRegistration();
      const localSub = await swReg?.pushManager
        ?.getSubscription()
        .catch(() => null);
      if (!currentDeviceSubId && localSub) {
        const lookedUp = await lookupPushSubscription(localSub.endpoint).catch(
          () => null,
        );
        currentDeviceSubId = lookedUp?.subscription?.id ?? null;
      }
      if (currentDeviceSubId) {
        await deletePushSubscription(currentDeviceSubId).catch(() => undefined);
        if (localSub) {
          await localSub.unsubscribe().catch(() => undefined);
        }
      }
    } catch {
      // Best-effort cleanup on sign-out.
    }
    resetFallbackTrackingState();
    fallbackNotifiedRequestsRef.current.clear();
    fallbackCooldownsRef.current.clear();
    for (const list of fallbackNotificationsRef.current.values()) {
      for (const n of list) {
        try {
          n.close();
        } catch {
          // Ignore close errors.
        }
      }
    }
    fallbackNotificationsRef.current.clear();
    writeStoredPushSubscriptionId(null);
    writeLastSyncedEndpoint(null);
    writeBrowserFallbackEnabled(false);
    setCurrentPushSub(null);
    setPushVapidMismatch(false);
    setPushNeedsReSync(false);
    setFallbackEnabled(false);
    await logoutSession().catch(() => undefined);
    drafts.clear();
    signOutChannel.current?.postMessage(null);
    setForkingSessionId(null);

    setDoctorModalOpen(false);
    setRemoteModalOpen(false);
    setEndpointsModalOpen(false);
    setNotificationsModalOpen(false);
    setRemoteModalReturnFocusSelector(undefined);
    setLocalNode(null);
    setEndpointAccess(undefined);
    setEndpoints([]);
    setAgentsByEndpoint({});
    setSelectedEndpointFilter("all");
    setNewChatEndpointId("local");
    setRemoteAgentsError(null);
    setPeerStreamError(null);
    setNewChatView("closed");
    setRestoredDraft(null);
    setOptimisticUserMessage(null);
    setWorkspaces(null);
    setWorkspacesLoading(false);
    setAgentConfigOptions({});
    setAgentConfigLoading(null);
    setSessionConfigOptions(null);
    setConfigOptionsLoading(false);
    setSelectedSessionId(null);
    setAgents([]);
    setSessions([]);
    setEvents([]);
    setPendingInteractions([]);
    await checkAuth();
  };

  const handleRefreshSelectedSession = useCallback(
    async (recheckOwner = false) => {
      const targetSessionId = selectedSessionId;
      if (!targetSessionId) {
        return undefined;
      }
      const startRow = readSessionRow(targetSessionId);
      try {
        const fresh = await fetchSession(
          targetSessionId,
          recheckOwner,
          AbortSignal.timeout(30_000),
        );
        if (selectedSessionIdRef.current !== targetSessionId) {
          return undefined;
        }
        // External observations belong to the selected detail, never to list rows.
        if (
          recheckOwner &&
          (fresh.externalReplyContext ||
            fresh.externalReplyToken ||
            fresh.externalReplyBlockedReason)
        ) {
          refreshReply();
          return fresh;
        }
        setSessions((prev) => {
          // Never re-insert a session that was already removed by an SSE delta.
          if (!prev.some((s) => s.id === fresh.id)) {
            return prev;
          }
          return upsertSession(prev, fresh);
        });
        // Pending interaction cards remain owned by the per-session SSE stream so a stale GET
        // can never erase or overwrite newer interaction_request / interaction_resolved events.
        return fresh;
      } catch (err) {
        if (
          err instanceof ApiError &&
          err.status === 404 &&
          err.code !== "endpoint_feature_unsupported"
        ) {
          if (startRow !== readSessionRow(targetSessionId)) return;
          handleDeadSelectedSession(targetSessionId);
        } else {
          handleControlError(err);
        }
        throw err;
      }
    },
    [
      selectedSessionId,
      readSessionRow,
      handleControlError,
      handleDeadSelectedSession,
      refreshReply,
    ],
  );

  const handleSendMessage = useCallback(
    async (
      text: string,
      mode: SendMessageMode = "auto",
      token?: string,
      expectedTurnId?: string,
      clientRequestId?: string,
    ) => {
      if (!selectedSessionId) {
        return;
      }
      try {
        const result = await sendSessionMessage(
          selectedSessionId,
          text,
          mode,
          token,
          expectedTurnId,
          clientRequestId,
        );
        if (
          mode === "externalReply" &&
          (result.action !== "submitted" || !result.receiptId)
        )
          throw new Error("Delivery unconfirmed");
      } catch (err) {
        if (err instanceof ApiError && err.code === "queue_conflict") {
          void fetchSessionQueue(selectedSessionId)
            .then((snap) => applySessionQueue(snap, "http"))
            .catch(() => undefined);
        }
        handleControlError(err);
        throw err;
      } finally {
        if (
          mode === "externalReply" &&
          selectedSessionIdRef.current === selectedSessionId
        )
          refreshReply();
      }
    },
    [selectedSessionId, applySessionQueue, handleControlError, refreshReply],
  );

  const handleOpenForkDialog = useCallback(
    (session: UnifiedSession) => {
      if (forkingSessionIdRef.current || !localNode?.nodeId) return;
      const owner = resolveOwnerForSession(session.id);
      if (!owner.ready) return;
      setForkFallbackError((prev) =>
        prev?.sessionId === session.id ? null : prev,
      );
      setForkDialog({
        session,
        primaryNodeId: localNode.nodeId,
        owner,
        title: "",
        submitting: false,
        error: null,
      });
    },
    [localNode?.nodeId, resolveOwnerForSession],
  );

  const handleOpenDeleteDialog = useCallback(
    (session: UnifiedSession) => {
      if (!localNode?.nodeId) return;
      const owner = resolveOwnerForSession(session.id);
      if (!owner.ready || !owner.ownerNodeId) return;
      if (owner.isRemote && !owner.hasApiKey) return;
      const visibleIds = Array.from(
        document.querySelectorAll<HTMLElement>("[data-session-row]"),
      )
        .map((el) => el.getAttribute("data-session-row"))
        .filter((id): id is string => Boolean(id));
      const idx = visibleIds.indexOf(session.id);
      setDeleteDialog({
        session,
        primaryNodeId: localNode.nodeId,
        owner,
        hasUnsentDraft: draftIds.has(session.id),
        submitting: false,
        error: null,
        focusFallbackNextId:
          idx >= 0 && idx + 1 < visibleIds.length ? visibleIds[idx + 1] : null,
        focusFallbackPrevId: idx > 0 ? visibleIds[idx - 1] : null,
      });
    },
    [localNode?.nodeId, resolveOwnerForSession, draftIds],
  );

  const handleForkSession = useCallback(
    async (
      sourceSessionId: string,
      options?: {
        title?: string;
        primaryNodeId?: string;
        owner?: ResolvedSessionOwner;
      },
    ) => {
      const version = connectionVersion.current;
      const targetOwner =
        options?.owner ?? resolveOwnerForSession(sourceSessionId);
      const capturedPrimaryNodeId = options?.primaryNodeId ?? localNode?.nodeId;
      if (!targetOwner.ready || forkingSessionIdRef.current) {
        return;
      }
      const normalizedTitle = options?.title
        ? normalizeSessionTitle(options.title)
        : "";
      const navEpoch = draftNavEpochRef.current;
      const now = Date.now();
      let clientRequestId: string;
      const existing = pendingForkRef.current;
      if (
        existing &&
        existing.sourceSessionId === sourceSessionId &&
        existing.normalizedTitle === normalizedTitle &&
        existing.navEpoch === navEpoch
      ) {
        if (
          existing.uncertain &&
          now - existing.createdAt >= FORK_IDEMPOTENCY_TTL_MS
        ) {
          pendingForkRef.current = null;
          throw new Error(
            "Previous fork attempt timed out more than 2 minutes ago. Check the session list before retrying so you do not create a duplicate fork.",
          );
        }
        clientRequestId = existing.clientRequestId;
      } else {
        clientRequestId = generateClientRequestId();
        pendingForkRef.current = {
          sourceSessionId,
          normalizedTitle,
          navEpoch,
          clientRequestId,
          createdAt: now,
        };
      }

      const ownersStillMatch = () => {
        if (
          capturedPrimaryNodeId &&
          capturedPrimaryNodeId !== currentPrimary.current
        ) {
          return false;
        }
        if (!targetOwner.isRemote) return true;
        return (
          !deletedEndpointsRef.current.has(targetOwner.endpointId) &&
          endpointsRef.current.some(
            (ep) =>
              ep.id === targetOwner.endpointId &&
              ep.enabled &&
              ep.nodeId === targetOwner.ownerNodeId,
          )
        );
      };

      forkingSessionIdRef.current = sourceSessionId;
      setForkingSessionId(sourceSessionId);
      try {
        const result = await forkSession(sourceSessionId, {
          ...(normalizedTitle ? { title: normalizedTitle } : {}),
          clientRequestId,
        });
        if (!ownersStillMatch() || version !== connectionVersion.current) {
          throw new Error("Fork confirmation needs the original connection.");
        }
        const forked = result.session;
        pendingForkRef.current = null;
        if (removedSessionReasonsRef.current.has(forked.id)) {
          return;
        }
        const forkedEpId = getSessionEndpointId(forked);
        if (
          forkedEpId !== "local" &&
          (deletedEndpointsRef.current.has(forkedEpId) ||
            !endpointsRef.current.some(
              (ep) =>
                ep.id === forkedEpId &&
                ep.enabled &&
                ep.nodeId === targetOwner.ownerNodeId,
            ))
        ) {
          return;
        }
        drafts.copy(sourceSessionId, forked.id);
        createdSessionIdsRef.current.add(forked.id);
        setSessions((prev) => upsertSession(prev, forked));
        if (draftNavEpochRef.current === navEpoch) {
          setOptimisticUserMessage(null);
          selectedSessionIdRef.current = forked.id;
          setSelectedSessionId(forked.id);
        }
      } catch (err) {
        if (!ownersStillMatch() || version !== connectionVersion.current) {
          if (pendingForkRef.current?.clientRequestId === clientRequestId) {
            pendingForkRef.current = {
              ...pendingForkRef.current,
              uncertain: true,
            };
            throw new Error(
              "Connection changed. Retry Fork on the original machine to recover the result.",
            );
          }
          return;
        }
        if (isAuthOrOriginError(err)) {
          void checkAuth();
        } else if (err instanceof ApiError) {
          const isDeterministicNonReplay =
            err.status === 400 ||
            err.status === 403 ||
            err.status === 404 ||
            err.status === 501 ||
            (err.status === 409 &&
              (err.code === "turn_in_progress" ||
                err.code === "session_busy" ||
                err.code === "idempotency_conflict" ||
                !err.sessionId));
          if (isDeterministicNonReplay) {
            pendingForkRef.current = null;
          } else if (
            pendingForkRef.current?.clientRequestId === clientRequestId
          ) {
            pendingForkRef.current = {
              ...pendingForkRef.current,
              uncertain: true,
            };
          }
          // When an uncertain 503 or 409 reports a child `sessionId`, refresh
          // the session list and preserve the child ID so the user can open it
          // directly without creating a duplicate fork.
          if ((err.status === 503 || err.status === 409) && err.sessionId) {
            createdSessionIdsRef.current.add(err.sessionId);
            void loadInitialData();
          }
        } else if (
          pendingForkRef.current?.clientRequestId === clientRequestId
        ) {
          pendingForkRef.current = {
            ...pendingForkRef.current,
            uncertain: true,
          };
        }
        throw err;
      } finally {
        forkingSessionIdRef.current = null;
        setForkingSessionId(null);
      }
    },
    [
      checkAuth,
      loadInitialData,
      drafts,
      localNode?.nodeId,
      resolveOwnerForSession,
    ],
  );

  const handleConfirmForkDialog = useCallback(async () => {
    const dialog = forkDialogRef.current;
    if (!dialog || dialog.submitting) return;
    const liveOwner = resolveOwnerForSession(dialog.session.id);
    if (
      !liveOwner.ready ||
      liveOwner.ownerNodeId !== dialog.owner.ownerNodeId
    ) {
      return;
    }
    const startAuthResetVersion = authResetVersionRef.current;
    const requestSeq = ++forkRequestSeqRef.current;
    const submittingDialog: ActiveForkDialog = {
      ...dialog,
      submitting: true,
      error: null,
    };
    setForkDialog((prev) => (prev === dialog ? submittingDialog : prev));
    try {
      await handleForkSession(dialog.session.id, {
        title: dialog.title,
        primaryNodeId: dialog.primaryNodeId,
        owner: liveOwner,
      });
      if (
        authResetVersionRef.current !== startAuthResetVersion ||
        forkRequestSeqRef.current !== requestSeq
      ) {
        return;
      }
      setForkDialog((prev) => (prev === submittingDialog ? null : prev));
      setForkFallbackError((prev) =>
        prev?.sessionId === dialog.session.id ? null : prev,
      );
    } catch (err) {
      if (
        authResetVersionRef.current !== startAuthResetVersion ||
        forkRequestSeqRef.current !== requestSeq
      ) {
        return;
      }
      if (!dialogOwnerStillMatches(dialog.primaryNodeId, dialog.owner)) {
        setForkDialog((prev) => (prev === submittingDialog ? null : prev));
        return;
      }
      const errorPayload = {
        message: err instanceof Error ? err.message : "Failed to fork session",
        sessionId: err instanceof ApiError ? err.sessionId : undefined,
      };
      setForkDialog((prev) =>
        prev === submittingDialog
          ? { ...prev, submitting: false, error: errorPayload }
          : prev,
      );
    }
  }, [dialogOwnerStillMatches, handleForkSession, resolveOwnerForSession]);

  const handleConfirmDeleteDialog = useCallback(
    async (warningVisibleOnConfirm: boolean) => {
      const dialog = deleteDialogRef.current;
      if (!dialog || dialog.submitting || !dialog.owner.ownerNodeId) return;
      const liveOwner = resolveOwnerForSession(dialog.session.id);
      if (
        !liveOwner.ready ||
        liveOwner.ownerNodeId !== dialog.owner.ownerNodeId ||
        (liveOwner.isRemote && !liveOwner.hasApiKey)
      ) {
        return;
      }
      const targetId = dialog.session.id;
      const liveSession =
        sessionsRef.current.find((s) => s.id === targetId) ?? dialog.session;
      const startAuthResetVersion = authResetVersionRef.current;
      const requestSeq = ++deleteRequestSeqRef.current;
      const capturedOwnerNodeId = dialog.owner.ownerNodeId;

      const ownersStillMatch = () =>
        dialogOwnerStillMatches(dialog.primaryNodeId, dialog.owner, {
          requireApiKey: true,
        });

      const submittingDialog: ActiveDeleteDialog = {
        ...dialog,
        session: liveSession,
        submitting: true,
        error: null,
      };
      setDeleteDialog((prev) => (prev === dialog ? submittingDialog : prev));
      try {
        await deleteSession(
          targetId,
          capturedOwnerNodeId,
          ...(warningVisibleOnConfirm ? [{ confirmBackgroundStop: true }] : []),
        );
        if (
          authResetVersionRef.current !== startAuthResetVersion ||
          deleteRequestSeqRef.current !== requestSeq
        ) {
          return;
        }
        if (!ownersStillMatch()) {
          setDeleteDialog((prev) => (prev === submittingDialog ? null : prev));
          return;
        }
        const stillOpen = deleteDialogRef.current === submittingDialog;
        setDeleteDialog((prev) => (prev === submittingDialog ? null : prev));
        handleDeadSelectedSession(targetId, undefined, {
          explicitDelete: true,
        });
        if (stillOpen) {
          announceStatus("Session deleted");
          restoreDesktopFocusAfterDelete(
            targetId,
            dialog.focusFallbackNextId,
            dialog.focusFallbackPrevId,
          );
        }
      } catch (err) {
        if (
          authResetVersionRef.current !== startAuthResetVersion ||
          deleteRequestSeqRef.current !== requestSeq
        ) {
          return;
        }
        if (!ownersStillMatch()) {
          setDeleteDialog((prev) => (prev === submittingDialog ? null : prev));
          return;
        }
        // If a matching confirmed `session_removed` (`deleted: true`) SSE or
        // `bufferedDeletedIds` already closed the dialog and removed the session,
        // treat as succeeded.
        if (
          deleteDialogRef.current !== submittingDialog &&
          removedSessionReasonsRef.current.get(targetId)?.deleted === true
        ) {
          return;
        }
        const isBackgroundTasksConflict =
          err instanceof ApiError &&
          err.status === 409 &&
          err.code === "background_tasks_running";
        if (isAuthOrOriginError(err)) {
          void checkAuth();
        } else if (isBackgroundTasksConflict) {
          const rowBeforeRefresh = readSessionRow(targetId);
          void fetchSession(targetId)
            .then((refreshed) => {
              if (
                authResetVersionRef.current !== startAuthResetVersion ||
                deleteRequestSeqRef.current !== requestSeq ||
                !ownersStillMatch() ||
                deleteDialogRef.current?.session.id !== targetId ||
                removedSessionReasonsRef.current.has(refreshed.id) ||
                readSessionRow(targetId) !== rowBeforeRefresh
              ) {
                return;
              }
              setSessions((prev) => {
                const current = prev.find((s) => s.id === refreshed.id);
                if (!current || current !== rowBeforeRefresh) {
                  return prev;
                }
                return upsertSession(prev, refreshed);
              });
              setDeleteDialog((prev) =>
                prev && prev.session.id === targetId
                  ? { ...prev, session: refreshed }
                  : prev,
              );
            })
            .catch(() => {
              if (
                authResetVersionRef.current !== startAuthResetVersion ||
                deleteRequestSeqRef.current !== requestSeq ||
                !ownersStillMatch()
              ) {
                return;
              }
              void loadInitialData();
            });
        } else if (err instanceof ApiError && err.status === 409) {
          void loadInitialData();
        }
        // First 409 transitions the dialog into the explicit background-work
        // warning state; if the warning was ALREADY shown when the user
        // confirmed, surface the server error message rather than swallowing it.
        const message =
          isBackgroundTasksConflict && !warningVisibleOnConfirm
            ? null
            : err instanceof Error
              ? err.message
              : "Failed to delete session";
        setDeleteDialog((prev) =>
          prev === submittingDialog
            ? {
                ...prev,
                submitting: false,
                backgroundWarningConfirmedByServer:
                  prev.backgroundWarningConfirmedByServer ||
                  isBackgroundTasksConflict,
                error: message,
              }
            : prev,
        );
      }
    },
    [
      announceStatus,
      checkAuth,
      dialogOwnerStillMatches,
      handleDeadSelectedSession,
      loadInitialData,
      readSessionRow,
      resolveOwnerForSession,
      restoreDesktopFocusAfterDelete,
    ],
  );

  const handleRenameSession = useCallback(
    async (sessionId: string, title: string) => {
      const startTitleVersion =
        sessionTitleVersionRef.current.get(sessionId) ?? 0;
      inFlightTitleRenamesRef.current.add(sessionId);
      try {
        const updated = await renameSession(sessionId, title);
        // If an SSE title update (either from this rename or a newer external rename)
        // or a removal arrived while PATCH was in flight, let the newer SSE state win.
        if (
          (sessionTitleVersionRef.current.get(sessionId) ?? 0) ===
          startTitleVersion
        ) {
          scan.current?.titles.add(sessionId);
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
      } finally {
        inFlightTitleRenamesRef.current.delete(sessionId);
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

  // Session-specific cards can arrive before the global list catches up.
  const retired = useCallback(
    (id: string) => {
      const owner = getEndpointIdFromSessionId(id);
      return (
        removedSessionReasonsRef.current.has(id) ||
        deletedEndpointsRef.current.has(owner) ||
        (owner !== "local" &&
          !endpoints.some((e) => e.id === owner && e.enabled))
      );
    },
    [endpoints],
  );
  const sidebarSessions = useMemo(() => {
    const pending = pendingInteractions.filter(
      (p) => p.sessionId === selectedSessionId,
    );
    return pending.length
      ? sessions.map((s) =>
          s.id === selectedSessionId
            ? { ...s, pendingInteractions: pending }
            : s,
        )
      : sessions;
  }, [sessions, pendingInteractions, selectedSessionId]);

  const {
    choices,
    remember,
    beginChoice,
    error: preferenceError,
    dismissError: dismissPreferenceError,
  } = useModelPreferences(
    isAuthorized && newChatView !== "closed",
    localNode?.nodeId,
  );
  const pins = useSessionPins(
    isAuthorized,
    localNode?.nodeId,
    endpoints,
    sidebarSessions,
    isCreatingChat ? null : selectedSessionId,
    pinRevision,
    retired,
  );
  pruneDeletedPinsRef.current = pins.pruneDeletedPins;
  clearPrunedSessionIdRef.current = pins.clearPrunedSessionId;
  const lastPinErrorRef = useRef("");
  useEffect(() => {
    if (
      pins.error &&
      pins.error !== lastPinErrorRef.current &&
      selectedSessionId
    ) {
      announceStatus(pins.error);
    }
    lastPinErrorRef.current = pins.error;
  }, [pins.error, selectedSessionId, announceStatus]);
  const selectedSessionConfigurable = Boolean(
    selectedRow?.capabilities.configureSession,
  );
  const selectedSessionModel = selectedRow?.config?.model;
  const selectedSessionControlMode = selectedRow?.controlMode;
  const selectedSessionRunning = selectedRow?.status === "running";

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
    selectedSessionRunning,
    refreshSelectedConfigOptions,
  ]);

  const handleUpdateSessionConfig = useCallback(
    async (sessionId: string, patch: UpdateSessionConfigInput) => {
      const startConfigVersion =
        sessionConfigVersionRef.current.get(sessionId) ?? 0;
      const confirmChoice =
        patch.model || patch.effort ? beginChoice() : undefined;
      inFlightConfigUpdatesRef.current.add(sessionId);
      try {
        const updated = await updateSessionConfig(sessionId, patch);
        confirmChoice?.(
          updated.agentId,
          patch.model
            ? {
                model: patch.model,
                effort: patch.effort ?? updated.config?.effort,
              }
            : { effort: patch.effort },
        );
        if (
          (sessionConfigVersionRef.current.get(sessionId) ?? 0) ===
          startConfigVersion
        ) {
          scan.current?.configs.add(sessionId);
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
      } finally {
        inFlightConfigUpdatesRef.current.delete(sessionId);
      }
    },
    [handleControlError, beginChoice],
  );

  const handleInterruptTurn = useCallback(async () => {
    if (!selectedSessionId) {
      return;
    }
    try {
      await interruptSessionTurn(selectedSessionId);
    } catch (err) {
      if (
        err instanceof ApiError &&
        err.status === 404 &&
        err.code !== "endpoint_feature_unsupported"
      ) {
        handleDeadSelectedSession(selectedSessionId);
      } else {
        handleControlError(err);
      }
      throw err;
    }
  }, [selectedSessionId, handleControlError, handleDeadSelectedSession]);

  const handleQueueMutationError = useCallback(
    (
      targetId: string,
      err: unknown,
      options?: { refreshOnItemNotFound?: boolean },
    ) => {
      if (
        err instanceof ApiError &&
        (err.code === "queue_conflict" ||
          (options?.refreshOnItemNotFound &&
            err.code === "queue_item_not_found"))
      ) {
        void fetchSessionQueue(targetId)
          .then((snap) => applySessionQueue(snap, "http"))
          .catch(() => undefined);
      } else if (
        err instanceof ApiError &&
        err.status === 404 &&
        err.code !== "endpoint_feature_unsupported"
      ) {
        handleDeadSelectedSession(targetId);
      } else {
        handleControlError(err);
      }
    },
    [applySessionQueue, handleControlError, handleDeadSelectedSession],
  );

  const handleEnqueueMessage = useCallback(
    async (text: string, clientRequestId?: string) => {
      if (!selectedSessionId) {
        return;
      }
      const targetId = selectedSessionId;
      try {
        const result = await enqueueSessionMessage(targetId, {
          text,
          clientRequestId,
        });
        applySessionQueue(result.queue, "http");
      } catch (err) {
        handleQueueMutationError(targetId, err);
        throw err;
      }
    },
    [selectedSessionId, applySessionQueue, handleQueueMutationError],
  );

  const handleUpdateQueueItem = useCallback(
    async (itemId: string, text: string) => {
      if (!selectedSessionId) {
        return;
      }
      const targetId = selectedSessionId;
      try {
        const result = await updateSessionQueueItem(targetId, itemId, text);
        applySessionQueue(result.queue, "http");
      } catch (err) {
        handleQueueMutationError(targetId, err, {
          refreshOnItemNotFound: true,
        });
        throw err;
      }
    },
    [selectedSessionId, applySessionQueue, handleQueueMutationError],
  );

  const handleDeleteQueueItem = useCallback(
    async (itemId: string) => {
      if (!selectedSessionId) {
        return;
      }
      const targetId = selectedSessionId;
      try {
        const snapshot = await deleteSessionQueueItem(targetId, itemId);
        applySessionQueue(snapshot, "http");
      } catch (err) {
        handleQueueMutationError(targetId, err, {
          refreshOnItemNotFound: true,
        });
        throw err;
      }
    },
    [selectedSessionId, applySessionQueue, handleQueueMutationError],
  );

  const handleReorderQueueItems = useCallback(
    async (itemIds: string[]) => {
      if (!selectedSessionId) {
        return;
      }
      const targetId = selectedSessionId;
      try {
        const snapshot = await reorderSessionQueue(targetId, itemIds);
        applySessionQueue(snapshot, "http");
      } catch (err) {
        handleQueueMutationError(targetId, err);
        throw err;
      }
    },
    [selectedSessionId, applySessionQueue, handleQueueMutationError],
  );

  const handleResumeQueue = useCallback(
    async (input?: ResumeSessionQueueInput) => {
      if (!selectedSessionId) {
        return;
      }
      const targetId = selectedSessionId;
      try {
        const snapshot = await resumeSessionQueue(targetId, input);
        applySessionQueue(snapshot, "http");
      } catch (err) {
        handleQueueMutationError(targetId, err);
        throw err;
      }
    },
    [selectedSessionId, applySessionQueue, handleQueueMutationError],
  );

  const handleClearQueue = useCallback(async () => {
    if (!selectedSessionId) {
      return;
    }
    const targetId = selectedSessionId;
    try {
      const snapshot = await clearSessionQueue(targetId);
      applySessionQueue(snapshot, "http");
    } catch (err) {
      handleQueueMutationError(targetId, err);
      throw err;
    }
  }, [selectedSessionId, applySessionQueue, handleQueueMutationError]);

  const handleRespondInteraction = useCallback(
    async (requestId: string, reply: InteractionReply) => {
      const submitted = pendingInteractions.find(
        (p) => p.sessionId === selectedSessionId && p.requestId === requestId,
      );
      if (
        !selectedSessionId ||
        selectedSessionId !== selectedSessionIdRef.current ||
        !submitted ||
        !ownerReady ||
        sessionConn !== "connected" ||
        globalConn !== "connected"
      ) {
        throw new ApiError(
          409,
          "Wait for this request to reconnect before responding.",
        );
      }
      try {
        const { resolved } = await respondToInteraction(
          selectedSessionId,
          requestId,
          reply,
        );
        if (resolved) resolveStreamRequest.current?.(submitted);
      } catch (err) {
        handleControlError(err);
        throw err;
      }
    },
    [
      selectedSessionId,
      handleControlError,
      pendingInteractions,
      ownerReady,
      sessionConn,
      globalConn,
    ],
  );

  const handleToggleLocalAwayMode = useCallback(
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

  const handleToggleAwayMode = useCallback(
    async (nextAwayMode: boolean) => {
      setAwayToggling(true);
      try {
        const hasEnabledPeers = endpoints.some((ep) => ep.enabled);
        if (localNode?.authRequired && hasEnabledPeers) {
          const fleetRes = await updateFleetAwayMode({
            awayMode: nextAwayMode,
          });
          const localRes = fleetRes.results.find(
            (r) => r.endpointId === "local",
          );
          if (localRes?.settings) {
            applyPodiumSettings(localRes.settings);
          }
          const needsHookInstall = fleetRes.results.some(
            (r) => r.hookNeedsInstall,
          );
          const attention = fleetRes.results.filter(
            (r) =>
              !r.ok ||
              r.upgradeRequired ||
              r.hookNeedsInstall ||
              r.pendingResponder,
          );
          if (attention.length > 0) {
            setStatusNotice(
              attention[0]!.message ??
                `${attention.length} machine(s) need attention in Remote Approvals.`,
            );
          }
          if (nextAwayMode && needsHookInstall) {
            setRemoteModalInitialEndpointId(undefined);
            setRemoteModalInitialFleetResults(fleetRes.results);
            setRemoteModalReturnFocusSelector("[data-remote-approval-trigger]");
            setRemoteModalOpen(true);
          }
          if (localRes && !localRes.ok) {
            throw new Error(localRes.message ?? "Failed to update Away Mode");
          }
          return;
        }
        const updated = await updatePodiumSettings(nextAwayMode);
        applyPodiumSettings(updated);
      } catch (err) {
        handleControlError(err);
        throw err;
      } finally {
        setAwayToggling(false);
      }
    },
    [
      applyPodiumSettings,
      endpoints,
      handleControlError,
      localNode?.authRequired,
    ],
  );

  const handleInstallClaudeHook = useCallback(
    async (options?: { allowPortRepair?: boolean }) => {
      try {
        const updated = await installClaudeHook(options);
        applyPodiumSettings(updated);
      } catch (err) {
        handleControlError(err);
        throw err;
      }
    },
    [applyPodiumSettings, handleControlError],
  );

  const handleUninstallClaudeHook = useCallback(async () => {
    try {
      const updated = await uninstallClaudeHook();
      applyPodiumSettings(updated);
    } catch (err) {
      handleControlError(err);
      throw err;
    }
  }, [applyPodiumSettings, handleControlError]);

  const handleExportFleetManifest = useCallback(() => {
    let sourceBaseUrl: string | undefined;
    if (typeof window !== "undefined" && window.location?.origin) {
      const host = window.location.hostname.toLowerCase();
      const isLoopback =
        host === "localhost" ||
        host.startsWith("127.") ||
        host === "::1" ||
        host === "[::1]" ||
        host.endsWith(".localhost");
      if (
        !isLoopback &&
        (window.location.protocol === "https:" ||
          window.location.protocol === "http:")
      ) {
        sourceBaseUrl = window.location.origin;
      }
    }
    return exportFleetManifest({
      includeSourceNode: true,
      ...(sourceBaseUrl ? { sourceBaseUrl } : {}),
    });
  }, []);

  const handleImportFleetManifest = useCallback(
    async (manifest: FleetManifest) => {
      const scope = endpointScope.current;
      const report = await importFleetManifest(manifest);
      if (scope !== endpointScope.current) {
        return report;
      }
      const originalEndpoints = new Map(
        endpointsRef.current.map((ep) => [ep.id, ep]),
      );
      const hosts = await fetchEndpoints().catch(() => null);
      if (hosts && scope === endpointScope.current) {
        endpointListMutationVersionRef.current += 1;
        setLocalNode(hosts.local);
        setEndpointAccess(hosts);
        setEndpoints((live) =>
          mergeEndpointSnapshot(
            originalEndpoints,
            live,
            hosts.endpoints,
            deletedEndpointsRef.current,
          ),
        );
      }
      return report;
    },
    [],
  );

  const handleRefreshEnvironment = useCallback(
    async (endpointId?: string) => {
      if (endpointId && endpointId !== "local") {
        await loadRemoteAgents(endpointId, true);
        return;
      }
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
    },
    [applyPodiumSettings, checkAuth, loadRemoteAgents],
  );

  const handleCreateEndpoint = useCallback(
    async (input: CreateEndpointInput) => {
      const scope = endpointScope.current;
      const created = await createEndpoint(input);
      if (scope !== endpointScope.current) return created;
      endpointListMutationVersionRef.current += 1;
      deletedEndpointsRef.current.delete(created.id);
      setEndpoints((prev) => [
        ...prev.filter((ep) => ep.id !== created.id),
        created,
      ]);
      void loadInitialData();
      return created;
    },
    [loadInitialData],
  );

  const handleUpdateEndpoint = useCallback(
    async (endpointId: string, patch: UpdateEndpointInput) => {
      const scope = endpointScope.current;
      const updated = await updateEndpoint(endpointId, patch);
      if (scope !== endpointScope.current) return updated;
      endpointListMutationVersionRef.current += 1;
      if (updated.replacedEndpointId) {
        purgeEndpointState(updated.replacedEndpointId);
      }
      deletedEndpointsRef.current.delete(updated.id);
      setEndpoints((prev) => {
        if (!updated.replacedEndpointId) {
          let replacedInPlace = false;
          const mapped = prev.map((ep) => {
            if (ep.id === updated.id) {
              replacedInPlace = true;
              return updated;
            }
            return ep;
          });
          return replacedInPlace ? mapped : [...mapped, updated];
        }
        return [
          ...prev.filter(
            (ep) =>
              ep.id !== endpointId &&
              ep.id !== updated.replacedEndpointId &&
              ep.id !== updated.id,
          ),
          updated,
        ];
      });
      if (!updated.enabled) {
        clearDisabledEndpointSelections(updated.id);
      }
      return updated;
    },
    [purgeEndpointState, clearDisabledEndpointSelections],
  );

  const handleDeleteEndpoint = useCallback(
    async (endpointId: string) => {
      const scope = endpointScope.current;
      const res = await deleteEndpoint(endpointId);
      if (scope !== endpointScope.current) return res;
      endpointListMutationVersionRef.current += 1;
      setEndpoints((prev) => prev.filter((ep) => ep.id !== endpointId));
      purgeEndpointState(endpointId);
      return res;
    },
    [purgeEndpointState],
  );

  const endpointProbeInFlightRef = useRef<Set<string>>(new Set());
  const streamOpenEpochRef = useRef(0);

  const handleTestSavedEndpoint = useCallback(
    async (
      endpointId: string,
      options?: {
        baseUrl?: string;
        apiKey?: string;
        clearApiKey?: boolean;
        reconnectPrivateTunnel?: boolean;
        dryRun?: boolean;
      },
    ) => {
      const scope = endpointScope.current;
      const result = await testSavedEndpoint(endpointId, options);
      const isNonMutatingEditProbe =
        Boolean(options?.dryRun) ||
        options?.baseUrl !== undefined ||
        options?.apiKey !== undefined ||
        Boolean(options?.clearApiKey);
      if (scope !== endpointScope.current || isNonMutatingEditProbe) {
        return result;
      }
      const startVersion = endpointListMutationVersionRef.current;
      const refreshed = await fetchEndpoints().catch(() => null);
      if (
        refreshed &&
        scope === endpointScope.current &&
        endpointListMutationVersionRef.current === startVersion
      ) {
        setLocalNode(refreshed.local);
        setEndpoints(
          refreshed.endpoints.filter(
            (ep) => !deletedEndpointsRef.current.has(ep.id),
          ),
        );
        setEndpointAccess(refreshed);
      }
      return result;
    },
    [],
  );

  const dismissBanner = () => {
    setBannerDismissed(true);
    try {
      window.localStorage.setItem(BANNER_DISMISSED_KEY, "1");
    } catch {
      // Ignore storage failures in private browsing.
    }
  };

  // Selection changes before the new stream replaces the previous transcript.
  const currentHistory = transcriptReplay?.id === selectedSessionId;
  const replayComplete = currentHistory && !!transcriptReplay?.complete;
  const currentChildHistory =
    Boolean(activeChild) && childReplay?.viewKey === activeChild?.viewKey;
  const childReplayComplete =
    currentChildHistory && Boolean(childReplay?.complete);
  const selectedPeerOffline = Boolean(
    selectedPeer && isEndpointOffline(selectedPeer),
  );
  const streamError = activeChild
    ? selectedRow && selectedPeerOffline
      ? null
      : childStreamError?.viewKey === activeChild.viewKey
        ? {
            code: childStreamError.code,
            message: childStreamError.message,
          }
        : !selectedRow && selectedEndpointDegraded
          ? {
              code: selectedPeer?.status ?? "unreachable",
              message:
                selectedPeer?.lastError || "The remote host is unavailable.",
            }
          : null
    : selectedRow && selectedPeerOffline
      ? null
      : peerStreamError?.sessionId === selectedSessionId
        ? peerStreamError
        : !selectedRow && selectedEndpointDegraded
          ? {
              code: selectedPeer?.status ?? "unreachable",
              message:
                selectedPeer?.lastError || "The remote host is unavailable.",
            }
          : null;
  const startup = useSessionStartup({
    sessionId: isAuthorized && !activeChild ? selectedSessionId : null,
    replayEpoch,
    paused: selectedEndpointDegraded || !!streamError,
    ready:
      replayComplete &&
      ownerReady &&
      sessionConn === "connected" &&
      (replyReady || !!retryReply),
    progress: startupProgress,
    refresh: refreshLiveSession,
  });
  const parentEarlierTurns = useEarlierTurns(
    isAuthorized && !activeChild && replayComplete ? selectedSessionId : null,
    events[0]?.seq,
    setEvents,
    handleSessionError,
    history.outcomePages ? history.generation : undefined,
    pageArrived,
    retireStream,
  );
  const handleChildEarlierError = useCallback(
    (_viewKey: string, error: unknown) => {
      if (isAuthOrOriginError(error)) {
        void checkAuth();
      }
    },
    [checkAuth],
  );
  const childEarlierTaskTarget = useMemo(
    () =>
      activeChild
        ? {
            ownerSessionId: activeChild.ownerSessionId,
            taskId: activeChild.taskId,
          }
        : null,
    [activeChild?.ownerSessionId, activeChild?.taskId],
  );
  const childEarlierTurns = useEarlierTurns(
    isAuthorized && activeChild && childReplayComplete
      ? activeChild.viewKey
      : null,
    childEvents[0]?.seq,
    setChildEvents,
    handleChildEarlierError,
    childHistory.outcomePages ? childHistory.generation : undefined,
    childPageArrived,
    retireChildStream,
    childEarlierTaskTarget,
  );
  const activeEarlierTurns = activeChild
    ? childEarlierTurns
    : parentEarlierTurns;

  const activeChildParentFallbackState = useMemo<
    "running" | "terminal" | "unknown"
  >(() => {
    if (
      !activeChild ||
      childStack.length !== 1 ||
      sessionTaskSnapshot?.sessionId !== selectedSessionId
    ) {
      return "unknown";
    }
    const matchingTask = sessionTaskSnapshot.tasks.find(
      (t) =>
        t.id === activeChild.taskId ||
        (activeChild.childSessionId &&
          t.childSessionId === activeChild.childSessionId),
    );
    if (!matchingTask) return "unknown";
    if (
      matchingTask.state === "running" &&
      matchingTask.stateEvidence === "runtime"
    ) {
      return "running";
    }
    if (
      matchingTask.state === "completed" ||
      matchingTask.state === "failed" ||
      matchingTask.state === "cancelled" ||
      matchingTask.state === "idle"
    ) {
      return "terminal";
    }
    return "unknown";
  }, [activeChild, childStack.length, sessionTaskSnapshot, selectedSessionId]);
  const childLiveStatus = useMemo(
    () =>
      activeChild
        ? deriveChildLiveStatusFromEvents(
            currentChildHistory ? childEvents : [],
            activeChildParentFallbackState,
            childReplay?.viewKey === activeChild.viewKey
              ? childReplay.replayHeadSeq
              : undefined,
          )
        : "idle",
    [
      activeChild,
      currentChildHistory,
      childEvents,
      activeChildParentFallbackState,
      childReplay,
    ],
  );
  const childViewProps = useMemo<ChildTranscriptViewProps | undefined>(() => {
    if (!activeChild || !selectedSession) return undefined;
    return {
      viewKey: activeChild.viewKey,
      parentTitle: selectedSession.title,
      breadcrumbs: childStack.map((entry, idx) => ({
        label: entry.label,
        depth: idx + 1,
      })),
      label: activeChild.label,
      detail: activeChild.detail,
      liveStatus: childLiveStatus,
      onPopChild: handlePopChild,
      onPopToDepth: handlePopChildToDepth,
      onReturnToParent: handleReturnToParent,
    };
  }, [
    activeChild,
    selectedSession,
    childStack,
    childLiveStatus,
    handlePopChild,
    handlePopChildToDepth,
    handleReturnToParent,
  ]);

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
        adminKeyConfigured={
          authStatus === "unavailable"
            ? undefined
            : authStatus.adminKeyConfigured
        }
        theme={theme}
        onCycleTheme={cycleTheme}
        onCheckAccess={() => {
          void checkAuth();
        }}
      />
    );
  }

  const showKeylessBanner =
    !authStatus.authRequired &&
    !authStatus.adminKeyConfigured &&
    !bannerDismissed;

  return (
    <div className="flex h-full flex-col">
      {preferenceError && (
        <div className="flex items-center justify-between gap-2 px-3 py-1 text-xs text-amber-700 dark:text-amber-300">
          <p role="status">{preferenceError}</p>
          <button
            type="button"
            aria-label="Dismiss preference warning"
            className="shrink-0 rounded p-1"
            onClick={dismissPreferenceError}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
      {showKeylessBanner && (
        <div className="flex items-center justify-between gap-2 border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/60 dark:text-amber-200">
          <div className="flex items-center gap-2">
            <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
            <span>
              Local access only. Set an Admin API Key in VS Code to use Podium
              from another device.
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

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div
          inert={preview.covering}
          className={`h-full w-full md:flex md:w-auto ${
            selectedSessionId || isCreatingChat ? "hidden md:flex" : "flex"
          }`}
        >
          <SessionSidebar
            sessions={pins.sessions}
            pins={pins}
            draftIds={draftIds}
            retired={retired}
            streamObserver={streamObserver}
            onPendingChange={setPendingTargets}
            onNextPending={goToPending}
            agents={agents}
            endpoints={endpoints}
            selectedEndpointFilter={selectedEndpointFilter}
            onSelectEndpointFilter={setSelectedEndpointFilter}
            selectedSessionId={selectedSessionId}
            viewedSessionId={
              isCreatingChat || childStack.length > 0 ? null : selectedSessionId
            }
            showSubagents={showSubagents}
            onToggleShowSubagents={handleToggleShowSubagents}
            activeChildSessionId={activeChild?.childSessionId ?? null}
            onSelectSubagentSession={handleSelectSubagentSession}
            isCreatingChat={isCreatingChat}
            selectedAgent={selectedSidebarAgent}
            onSelectAgentFilter={setSelectedSidebarAgent}
            onStartNewChat={handleStartNewChat}
            connectionState={globalConn}
            loading={sessionsLoading}
            canLogout={authStatus.authRequired && authStatus.authenticated}
            podiumSettings={podiumSettings}
            awayToggling={awayToggling}
            fleetAwayEnabled={Boolean(localNode?.authRequired)}
            theme={theme}
            onSelectSession={handleSelectSession}
            onRenameSession={handleRenameSession}
            onForkSession={handleOpenForkDialog}
            onDeleteSession={handleOpenDeleteDialog}
            forkingSessionId={forkingSessionId}
            forkInFlight={forkingSessionId !== null}
            resolveOwner={resolveOwnerForSession}
            onRefresh={() => {
              reloadPins((n) => n + 1);
              triggerThrottledWake(true);
              void loadInitialData();
              void checkForUpdate();
            }}
            onLogout={() => {
              void handleLogout();
            }}
            onToggleAwayMode={handleToggleAwayMode}
            onOpenRemoteApprovalModal={() => {
              setRemoteModalInitialEndpointId(undefined);
              setRemoteModalInitialFleetResults(null);
              setRemoteModalReturnFocusSelector(undefined);
              setRemoteModalOpen(true);
            }}
            onOpenDoctorModal={() => {
              setDoctorInitialEndpointId("local");
              setDoctorModalOpen(true);
            }}
            updateAvailable={updateAvailable}
            onOpenEndpointsModal={
              showEndpoints ? () => setEndpointsModalOpen(true) : undefined
            }
            onOpenNotificationsModal={() => setNotificationsModalOpen(true)}
            notificationBellStatus={deriveNotificationBellStatus({
              currentSub: currentPushSub,
              vapidMismatch: pushVapidMismatch,
              needsReSync: pushNeedsReSync,
              fallbackEnabled,
              fallbackPrefs,
              permission: notifPermission,
            })}
            onCycleTheme={cycleTheme}
          />
        </div>

        <div
          inert={preview.covering}
          className={`h-full min-w-0 flex-1 ${
            selectedSessionId || isCreatingChat ? "flex" : "hidden md:flex"
          }`}
        >
          {newChatView !== "closed" && (
            <div
              hidden={!!selectedSessionId}
              className={selectedSessionId ? undefined : "contents"}
            >
              <NewChatPane
                onDraftChange={setHasNewChatPrompt}
                agents={
                  newChatEndpointId === "local"
                    ? agents
                    : (agentsByEndpoint[newChatEndpointId] ?? [])
                }
                endpoints={endpoints}
                targetEndpointId={newChatEndpointId}
                remoteAgentsError={
                  newChatEndpointId !== "local" ? remoteAgentsError : null
                }
                onSelectTargetEndpoint={handleSelectNewChatEndpoint}
                selectedSidebarAgent={selectedSidebarAgent}
                workspaces={workspaces}
                workspacesLoading={workspacesLoading}
                configOptionsByAgent={agentConfigOptions}
                configLoadingAgent={agentConfigLoading}
                modelPreferences={choices}
                onChooseModel={remember}
                restoredDraft={restoredDraft}
                onRequestAgentConfig={requestAgentConfigOptions}
                onCreateSession={handleCreateSession}
                onBackMobile={handleBackMobile}
                onOpenDoctorModal={() => {
                  setDoctorInitialEndpointId(newChatEndpointId);
                  setDoctorModalOpen(true);
                }}
                onAuthError={(err) => {
                  if (isAuthOrOriginError(err)) {
                    void checkAuth();
                  }
                }}
              />
            </div>
          )}
          {(newChatView === "closed" || !!selectedSessionId) && (
            <PreviewLinks.Provider value={openPreviewExclusive}>
              <TranscriptPane
                session={selectedSession}
                configOptions={
                  sessionConfigOptions?.sessionId === selectedSessionId
                    ? sessionConfigOptions.options
                    : null
                }
                configOptionsLoading={configOptionsLoading}
                events={
                  activeChild
                    ? currentChildHistory
                      ? childEvents
                      : []
                    : currentHistory
                      ? events
                      : []
                }
                history={
                  activeChild
                    ? currentChildHistory
                      ? childHistory
                      : undefined
                    : currentHistory
                      ? history
                      : undefined
                }
                readingPositions={readingPositions.current}
                activityMemory={activityMemory.current}
                replayEpoch={activeChild ? childReplayEpoch : replayEpoch}
                previewCovering={preview.covering}
                earlierTurns={activeEarlierTurns}
                replayComplete={
                  activeChild ? childReplayComplete : replayComplete
                }
                startup={activeChild ? undefined : startup.phase}
                optimisticUserText={
                  !activeChild &&
                  optimisticUserMessage?.sessionId === selectedSessionId
                    ? optimisticUserMessage.text
                    : null
                }
                pendingInteractions={
                  activeChild ? [] : currentHistory ? pendingInteractions : []
                }
                loading={
                  activeChild
                    ? !currentChildHistory || childEventsLoading
                    : !currentHistory || eventsLoading
                }
                connectionState={
                  activeChild
                    ? childConn
                    : selectedSessionId
                      ? sessionConn
                      : globalConn
                }
                globalConnectionState={globalConn}
                podiumSettings={podiumSettings}
                resolvedTheme={resolvedTheme}
                hasRemoteEndpoints={endpoints.length > 0}
                streamError={streamError}
                onRetryStream={() => {
                  if (activeChild) {
                    setChildStreamError(null);
                    setChildStreamRetryNonce((n) => n + 1);
                    return;
                  }
                  if (selectedEndpointDegraded && selectedPeer) {
                    const epId = selectedPeer.id;
                    const sessionId = selectedSessionId;
                    const openEpoch = streamOpenEpochRef.current;
                    if (endpointProbeInFlightRef.current.has(epId)) {
                      return;
                    }
                    endpointProbeInFlightRef.current.add(epId);
                    if (
                      endpointAccessRef.current?.federationAllowed &&
                      isEndpointOffline(selectedPeer)
                    ) {
                      lastVisibilityWakeAtRef.current = Date.now();
                      void wakeOfflineEndpoints()
                        .catch((err) => {
                          if (isAuthOrOriginError(err)) {
                            void checkAuth();
                          }
                        })
                        .finally(() => {
                          endpointProbeInFlightRef.current.delete(epId);
                        });
                      return;
                    }
                    void handleTestSavedEndpoint(epId)
                      .then((result) => {
                        if (
                          selectedSessionIdRef.current !== sessionId ||
                          streamOpenEpochRef.current !== openEpoch
                        ) {
                          return;
                        }
                        if (result.ok) {
                          setPeerStreamError(null);
                        } else if (sessionId) {
                          setPeerStreamError({
                            sessionId,
                            code: result.code,
                            message: result.message,
                          });
                        }
                      })
                      .catch((err) => {
                        if (
                          selectedSessionIdRef.current !== sessionId ||
                          streamOpenEpochRef.current !== openEpoch
                        ) {
                          return;
                        }
                        if (isAuthOrOriginError(err)) {
                          void checkAuth();
                          return;
                        }
                        if (sessionId) {
                          setPeerStreamError({
                            sessionId,
                            code:
                              err instanceof ApiError && err.code
                                ? err.code
                                : "endpoint_unreachable",
                            message:
                              err instanceof Error
                                ? err.message
                                : "Failed to reach remote host.",
                          });
                        }
                      })
                      .finally(() => {
                        endpointProbeInFlightRef.current.delete(epId);
                      });
                    return;
                  }
                  setPeerStreamError(null);
                  if (!selectedRow || startup.phase === "stalled")
                    return startup.retry();
                  setStreamRetryNonce((n) => n + 1);
                }}
                onStartNewChat={handleStartNewChat}
                onRestoreOptimisticToDraft={handleRestoreOptimisticToDraft}
                onBackMobile={handleBackMobile}
                pendingTarget={pendingTarget}
                onPendingSelect={setPendingTarget}
                onNextPending={pendingTargets.length ? goToPending : undefined}
                forking={
                  selectedSessionId !== null &&
                  forkingSessionId === selectedSessionId
                }
                forkDisabled={forkingSessionId !== null || !ownerReady}
                ownerReady={ownerReady}
                sessionOwner={
                  selectedSession
                    ? resolveOwnerForSession(selectedSession.id)
                    : undefined
                }
                isPinned={
                  selectedSession ? pins.byId.has(selectedSession.id) : false
                }
                canPin={selectedSession ? pins.canPin(selectedSession) : false}
                pinSaving={pins.saving}
                onTogglePin={
                  pins.enabled ? (session) => pins.toggle(session) : undefined
                }
                onForkSession={handleOpenForkDialog}
                onDeleteSession={handleOpenDeleteDialog}
                forkError={
                  forkFallbackError &&
                  forkFallbackError.sessionId === selectedSessionId
                    ? {
                        message: forkFallbackError.message,
                        sessionId: forkFallbackError.forkedSessionId,
                      }
                    : null
                }
                onDismissForkError={() => setForkFallbackError(null)}
                replyDrafts={drafts}
                onRetryReply={retryReply}
                onRefreshLiveSession={
                  startup.complete ? refreshLiveSession : undefined
                }
                deliveryReady={
                  replyReady && !!selectedRow && !retired(selectedRow.id)
                }
                onSelectSession={handleSelectSession}
                onRenameSession={handleRenameSession}
                onUpdateSessionConfig={handleUpdateSessionConfig}
                onRefreshSession={handleRefreshSelectedSession}
                onSendMessage={handleSendMessage}
                sessionQueue={
                  !activeChild && sessionQueue?.sessionId === selectedSessionId
                    ? sessionQueue
                    : null
                }
                taskSnapshot={
                  activeChild
                    ? childTaskSnapshot
                    : sessionTaskSnapshot?.sessionId === selectedSessionId
                      ? sessionTaskSnapshot
                      : null
                }
                childView={childViewProps}
                onOpenTaskTranscript={handleOpenTaskTranscriptFromInline}
                activityDrawerOpen={activityDrawerOpen}
                onToggleActivityDrawer={handleToggleActivityDrawer}
                onOpenActivityDrawer={handleOpenActivityDrawer}
                jumpToCallRequest={jumpToCallRequest}
                onJumpToCallHandled={handleJumpToCallHandled}
                onEnqueueMessage={handleEnqueueMessage}
                onUpdateQueueItem={handleUpdateQueueItem}
                onDeleteQueueItem={handleDeleteQueueItem}
                onReorderQueueItems={handleReorderQueueItems}
                onResumeQueue={handleResumeQueue}
                onClearQueue={handleClearQueue}
                onInterruptTurn={handleInterruptTurn}
                onRespondInteraction={handleRespondInteraction}
                onOpenInteractionOrigin={handleOpenInteractionOrigin}
                onToggleAwayMode={handleToggleLocalAwayMode}
                onOpenRemoteApprovalModal={() => {
                  setRemoteModalInitialEndpointId(undefined);
                  setRemoteModalInitialFleetResults(null);
                  setRemoteModalReturnFocusSelector(undefined);
                  setRemoteModalOpen(true);
                }}
              />
            </PreviewLinks.Provider>
          )}
        </div>
        {activityDrawerOpen &&
          selectedSession &&
          (() => {
            const activeTaskSnapshot = activeChild
              ? childTaskSnapshot
              : sessionTaskSnapshot?.sessionId === selectedSession.id
                ? sessionTaskSnapshot
                : null;
            return (
              <ActivityDrawer
                open={activityDrawerOpen}
                session={selectedSession}
                subtitle={activeChild?.label}
                isChildView={Boolean(activeChild)}
                taskSnapshot={activeTaskSnapshot}
                pendingInteractions={
                  activeChild ? [] : currentHistory ? pendingInteractions : []
                }
                loadedToolCallIds={loadedToolCallIds}
                runtimeLive={
                  ownerReady &&
                  globalConn === "connected" &&
                  (activeChild
                    ? childConn === "connected"
                    : activeTaskSnapshot === null ||
                      sessionConn === "connected")
                }
                returnFocusTo={activityDrawer?.triggerEl}
                onClose={() => setActivityDrawer(null)}
                onJumpToCall={handleJumpToCallFromDrawer}
                onJumpToInteraction={handleJumpToInteractionFromDrawer}
                onOpenTaskTranscript={handleOpenTaskTranscriptFromDrawer}
                onOpenTaskOutput={handleOpenTaskOutputFromDrawer}
                onStopTask={handleStopTaskFromDrawer}
              />
            );
          })()}
        {preview.current && selectedSession && previewOwner?.nodeId && (
          <ResourcePreview
            key={preview.current.id}
            entry={preview.current}
            preview={preview}
            sessionId={selectedSession.id}
            ownerNodeId={previewOwner.nodeId}
            ownerReady={ownerReady}
            taskSnapshot={
              activeChild
                ? childTaskSnapshot
                : sessionTaskSnapshot?.sessionId === selectedSession.id
                  ? sessionTaskSnapshot
                  : null
            }
            canUpdateAccess={
              authStatus.adminKeyConfigured &&
              (selectedSessionEndpointId === "local" ||
                !!selectedPeer?.hasApiKey)
            }
            host={
              previewOwner.hostname ||
              selectedSession.endpointName ||
              "Session host"
            }
            theme={resolvedTheme}
            onAuthError={handleControlError}
          />
        )}
      </div>

      {doctorModalOpen && (
        <DoctorModal
          open={doctorModalOpen}
          initialEndpointId={doctorInitialEndpointId}
          updateAvailable={updateAvailable}
          confirmReload={
            drafts.hasUnsavedWork() ||
            newChatView !== "closed" ||
            pendingInteractions.length > 0
          }
          agents={agents}
          localNode={localNode}
          endpoints={endpoints}
          agentsByEndpoint={agentsByEndpoint}
          podiumSettings={podiumSettings}
          onClose={() => setDoctorModalOpen(false)}
          onRefresh={handleRefreshEnvironment}
          onOpenRemoteApprovalModal={(endpointId) => {
            setRemoteModalInitialEndpointId(endpointId);
            setRemoteModalInitialFleetResults(null);
            setRemoteModalReturnFocusSelector("[data-doctor-trigger]");
            setRemoteModalOpen(true);
          }}
        />
      )}

      {showEndpoints && endpointAccess && endpointsModalOpen && (
        <Suspense fallback={null}>
          <EndpointsModal
            open={endpointsModalOpen}
            localNode={localNode}
            endpoints={endpoints}
            federationAllowed={endpointAccess.federationAllowed}
            primaryVerified={
              Boolean(verifiedPrimary) &&
              verifiedPrimary === currentPrimary.current
            }
            tunnelAuthVersion={tunnelAuthVersion}
            onClose={() => setEndpointsModalOpen(false)}
            onDiscoverTunnels={discoverDevTunnels}
            onExportManifest={handleExportFleetManifest}
            onImportManifest={handleImportFleetManifest}
            onTestCandidate={testCandidateEndpoint}
            onTestSaved={handleTestSavedEndpoint}
            onCreateEndpoint={handleCreateEndpoint}
            onUpdateEndpoint={handleUpdateEndpoint}
            onDeleteEndpoint={handleDeleteEndpoint}
          />
        </Suspense>
      )}

      {notificationsModalOpen && (
        <Suspense fallback={null}>
          <NotificationsModal
            open={notificationsModalOpen}
            onClose={() => setNotificationsModalOpen(false)}
            fallbackEnabled={fallbackEnabled}
            fallbackPrefs={fallbackPrefs}
            onUpdateFallback={(enabled, prefs) => {
              setFallbackEnabled(enabled);
              setFallbackPrefs(prefs);
              writeBrowserFallbackEnabled(enabled);
              writeBrowserFallbackPrefs(prefs);
            }}
            onSyncComplete={({
              currentSub,
              vapidMismatch,
              needsReSync,
              permission,
            }) => {
              setCurrentPushSub(currentSub);
              setPushVapidMismatch(vapidMismatch);
              setPushNeedsReSync(needsReSync);
              setNotifPermission(permission);
            }}
            onAuthError={(err) => {
              if (isAuthOrOriginError(err)) {
                void checkAuth();
              }
            }}
          />
        </Suspense>
      )}

      {forkDialog && (
        <ForkSessionDialog
          session={forkDialog.session}
          ownerName={forkDialog.owner.ownerName}
          title={forkDialog.title}
          submitting={forkDialog.submitting}
          hostStatus={getSessionHostStatus(
            resolveOwnerForSession(forkDialog.session.id),
            globalConn,
          )}
          error={forkDialog.error}
          onTitleChange={(next) => {
            setForkDialog((prev) =>
              prev ? { ...prev, title: next, error: null } : null,
            );
          }}
          onCancel={() => {
            if (forkDialog.error?.sessionId) {
              setForkFallbackError({
                sessionId: forkDialog.session.id,
                message: forkDialog.error.message,
                forkedSessionId: forkDialog.error.sessionId,
              });
            }
            setForkDialog(null);
          }}
          onConfirm={() => {
            void handleConfirmForkDialog();
          }}
          onOpenUncertainFork={(targetId) => {
            setForkDialog(null);
            setForkFallbackError(null);
            handleSelectSession(targetId);
          }}
        />
      )}

      {deleteDialog &&
        (() => {
          const liveDeleteSession =
            sessions.find((s) => s.id === deleteDialog.session.id) ??
            deleteDialog.session;
          const backgroundWarningVisible =
            Boolean(deleteDialog.backgroundWarningConfirmedByServer) ||
            hasActiveManagedBackgroundWork(liveDeleteSession);
          const deleteSnapshot =
            sessionTaskSnapshot?.sessionId === liveDeleteSession.id
              ? sessionTaskSnapshot
              : null;
          const deleteActiveTasks = deleteSnapshot
            ? deleteSnapshot.tasks.filter(
                (t) => t.state === "running" && t.stateEvidence === "runtime",
              )
            : undefined;
          return (
            <DeleteSessionDialog
              session={liveDeleteSession}
              ownerName={deleteDialog.owner.ownerName}
              hasUnsentDraft={deleteDialog.hasUnsentDraft}
              backgroundWarningVisible={backgroundWarningVisible}
              activeTasks={deleteActiveTasks}
              truncatedActiveTasks={deleteSnapshot?.truncatedActive}
              submitting={deleteDialog.submitting}
              hostStatus={getSessionHostStatus(
                resolveOwnerForSession(deleteDialog.session.id),
                globalConn,
              )}
              error={deleteDialog.error}
              onCancel={() => {
                deleteRequestSeqRef.current += 1;
                setDeleteDialog(null);
              }}
              onConfirm={() => {
                void handleConfirmDeleteDialog(backgroundWarningVisible);
              }}
            />
          );
        })()}

      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="pointer-events-none fixed inset-x-0 bottom-5 z-50 flex justify-center px-4"
      >
        {statusNotice && (
          <div className="rounded-xl border border-slate-200/90 bg-slate-900 px-3.5 py-2 text-xs font-medium text-white shadow-lg dark:border-slate-700 dark:bg-slate-100 dark:text-slate-900">
            {statusNotice}
          </div>
        )}
      </div>

      {remoteModalOpen && (
        <Suspense fallback={null}>
          <RemoteApprovalModal
            open={remoteModalOpen}
            settings={podiumSettings}
            localNode={localNode}
            endpoints={endpoints}
            initialEndpointId={remoteModalInitialEndpointId}
            initialFleetResults={remoteModalInitialFleetResults}
            returnFocusSelector={remoteModalReturnFocusSelector}
            onClose={() => {
              setRemoteModalOpen(false);
              setRemoteModalInitialEndpointId(undefined);
              setRemoteModalInitialFleetResults(null);
              setRemoteModalReturnFocusSelector(undefined);
            }}
            onInstallHook={handleInstallClaudeHook}
            onUninstallHook={handleUninstallClaudeHook}
            onToggleAwayMode={handleToggleLocalAwayMode}
            onLocalSettingsUpdated={applyPodiumSettings}
          />
        </Suspense>
      )}
    </div>
  );
}
