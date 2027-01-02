import {
  Activity,
  AlertCircle,
  ArrowDown,
  ArrowLeft,
  Bot,
  Check,
  ChevronRight,
  Ellipsis,
  HelpCircle,
  ListChecks,
  Loader2,
  RotateCcw,
  ShieldAlert,
  SquarePen,
  X,
} from "lucide-react";
import {
  type CSSProperties,
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { codexQuestionReplies } from "../../../src/agents/codexQuestionReply";
import { formatAgentSourceBadge } from "../agentMeta";
import type { ResolvedTheme } from "../theme";
import {
  type ConnectionState,
  type InteractionReply,
  MAX_SESSION_TITLE_LENGTH,
  type PendingInteraction,
  type PodiumSettings,
  type ResumeSessionQueueInput,
  type SendMessageMode,
  type SessionConfigOptions,
  type SessionQueueSnapshot,
  type SessionTaskSnapshot,
  type UnifiedEvent,
  type UnifiedSession,
  type UpdateSessionConfigInput,
  isConfirmedSubagentSession,
  isRemoteSession,
  normalizeSessionTitle,
} from "../types";
import { isActionRequiredErrorCode } from "../utils/endpointHealth";
import { formatCappedCount, summarizeHeaderTasks } from "./ActivityDrawer";
import { BrandIcon } from "./BrandIcon";
import { Composer } from "./Composer";
import { InteractionTray } from "./InteractionTray";
import type { QuestionAction } from "./RecordedQuestions";
import {
  type ResolvedSessionOwner,
  type SessionActionMenuModel,
  SessionActionMenuSurface,
  getSessionDeleteActionState,
  getSessionForkDisabledReason,
  getSessionHostStatus,
  hasAnySessionMenuAction,
} from "./SessionActionMenu";
import { SessionQueueTray } from "./SessionQueueTray";
import {
  ActivityText,
  type TaskTranscriptTarget,
  TranscriptBlockView,
  UserMessageBubble,
  buildTranscriptBlocks,
} from "./TranscriptItem";
import { TurnFiles } from "./TurnFiles";
import { TurnNavigator, type TurnNavigatorHandle } from "./TurnNavigator";
import { promptIndex } from "./promptIndex";
import type { RecordedPrompt } from "./recordedInteractions";
import { ReplyDrafts, requestSignature } from "./replyDrafts";
import type { PendingTarget } from "./sessionViews";
import { buildTaskLookup } from "./taskLookup";
import { type ChangeCache, type EditLink, collectChanges } from "./turnChanges";
import { type TurnEvidence, indexTurns } from "./turnPresentation";
import type { EarlierTurns } from "./useEarlierTurns";
import { useElapsedNow } from "./useElapsedTicker";
import { useNarrowLayout } from "./useNarrowLayout";
import type { StartupPhase } from "./useSessionStartup";
import {
  type ReadingPosition,
  useTranscriptScroll,
} from "./useTranscriptScroll";
import { type ActivityMemory, useTurnActivity } from "./useTurnActivity";

export interface ChildTranscriptViewProps {
  /** Unique reading-position & scroll key scoped to the active child view. */
  viewKey: string;
  parentTitle: string;
  breadcrumbs: ReadonlyArray<{ label: string; depth: number }>;
  label: string;
  detail?: string;
  liveStatus: "running" | "idle" | "error";
  onPopChild: () => void;
  onPopToDepth: (depth: number) => void;
  onReturnToParent: () => void;
}

interface TranscriptPaneProps {
  pendingTarget?: PendingTarget;
  onPendingSelect?: (target: PendingTarget) => void;
  onNextPending?: () => void;
  readingPositions?: Map<string, ReadingPosition>;
  previewCovering?: boolean;
  earlierTurns?: EarlierTurns;
  replayEpoch?: number;
  replayComplete?: boolean;
  history?: TurnEvidence;
  activityMemory?: ActivityMemory;
  startup?: StartupPhase;
  session: UnifiedSession | null;
  configOptions?: SessionConfigOptions | null;
  configOptionsLoading?: boolean;
  events: UnifiedEvent[];
  optimisticUserText?: string | null;
  pendingInteractions: PendingInteraction[];
  loading: boolean;
  connectionState: ConnectionState;
  globalConnectionState: ConnectionState;
  podiumSettings: PodiumSettings | null;
  resolvedTheme?: ResolvedTheme;
  hasRemoteEndpoints?: boolean;
  streamError?: { code: string; message: string } | null;
  onRetryStream?: () => void;
  onStartNewChat?: () => void;
  onRestoreOptimisticToDraft?: () => void;
  onBackMobile: () => void;
  forking?: boolean;
  forkDisabled?: boolean;
  forkDisabledReason?: string;
  sessionOwner?: ResolvedSessionOwner;
  isPinned?: boolean;
  canPin?: boolean;
  pinSaving?: boolean;
  onTogglePin?: (session: UnifiedSession) => void;
  onForkSession?: (session: UnifiedSession) => void;
  onDeleteSession?: (session: UnifiedSession) => void;
  forkError?: { message: string; sessionId?: string } | null;
  onDismissForkError?: () => void;
  onSelectSession?: (sessionId: string) => void;
  replyDrafts?: ReplyDrafts;
  deliveryReady?: boolean;
  onRetryReply?: () => void;
  onRefreshLiveSession?: () => void;
  ownerReady?: boolean;
  onRenameSession?: (
    sessionId: string,
    title: string,
  ) => Promise<UnifiedSession>;
  onUpdateSessionConfig?: (
    sessionId: string,
    patch: UpdateSessionConfigInput,
  ) => Promise<UnifiedSession>;
  onRefreshSession: (
    recheckOwner?: boolean,
  ) => Promise<UnifiedSession | undefined>;
  onSendMessage: (
    text: string,
    mode?: SendMessageMode,
    token?: string,
    expectedTurnId?: string,
    clientRequestId?: string,
  ) => Promise<void>;
  sessionQueue?: SessionQueueSnapshot | null;
  taskSnapshot?: SessionTaskSnapshot | null;
  activityDrawerOpen?: boolean;
  onToggleActivityDrawer?: (triggerEl?: HTMLElement | null) => void;
  onOpenActivityDrawer?: (triggerEl?: HTMLElement | null) => void;
  jumpToCallRequest?: {
    id: number;
    sessionId: string;
    callId: string;
  } | null;
  onJumpToCallHandled?: (id: number) => void;
  onEnqueueMessage?: (text: string, clientRequestId?: string) => Promise<void>;
  onUpdateQueueItem?: (itemId: string, text: string) => Promise<void>;
  onDeleteQueueItem?: (itemId: string) => Promise<void>;
  onReorderQueueItems?: (itemIds: string[]) => Promise<void>;
  onResumeQueue?: (input?: ResumeSessionQueueInput) => Promise<void>;
  onClearQueue?: () => Promise<void>;
  onInterruptTurn: () => Promise<void>;
  onRespondInteraction: (
    requestId: string,
    reply: InteractionReply,
  ) => Promise<void>;
  onOpenInteractionOrigin?: (interaction: PendingInteraction) => void;
  onToggleAwayMode: (awayMode: boolean) => Promise<void>;
  onOpenRemoteApprovalModal: () => void;
  childView?: ChildTranscriptViewProps;
  onOpenTaskTranscript?: (target: TaskTranscriptTarget) => void;
}

const DEFAULT_BOTTOM_DOCK_HEIGHT_PX = 104;

function sessionHint(session: UnifiedSession): string | undefined {
  if (session.capabilities.replyToExternalSession && session.externalReplyToken)
    return "Replies go to the original session";
  if (session.controlMode === "attached")
    return "Attached to an existing session";
  if (session.lockState === "busy") return "Open in another window";
  if (session.controlMode === "managed") return "Managed by Podium";
  return session.capabilities.sendMessage ? undefined : "View only";
}

function shortWorkspacePath(cwd: string): string {
  const cleaned = cwd.replace(/[/\\]+$/, "");
  const parts = cleaned.split(/[/\\]/);
  return parts.length >= 2
    ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}`
    : cleaned;
}

export function TranscriptPane({
  session,
  configOptions = null,
  configOptionsLoading = false,
  events,
  optimisticUserText = null,
  pendingInteractions,
  loading,
  readingPositions,
  activityMemory,
  previewCovering,
  earlierTurns,
  replayEpoch = 0,
  replayComplete = !loading,
  history,
  startup,
  connectionState,
  globalConnectionState,
  podiumSettings,
  resolvedTheme = "light",
  hasRemoteEndpoints = false,
  streamError = null,
  onRetryStream,
  onStartNewChat,
  onRestoreOptimisticToDraft,
  onBackMobile,
  pendingTarget,
  onPendingSelect,
  onNextPending,
  forking = false,
  forkDisabled = false,
  forkDisabledReason,
  sessionOwner,
  isPinned = false,
  canPin = false,
  pinSaving = false,
  onTogglePin,
  onForkSession,
  onDeleteSession,
  forkError = null,
  onDismissForkError,
  onSelectSession,
  replyDrafts,
  deliveryReady,
  onRetryReply,
  onRefreshLiveSession,
  ownerReady,
  onRenameSession,
  onUpdateSessionConfig,
  onRefreshSession,
  onSendMessage,
  sessionQueue = null,
  taskSnapshot = null,
  activityDrawerOpen = false,
  onToggleActivityDrawer,
  onOpenActivityDrawer,
  jumpToCallRequest = null,
  onJumpToCallHandled,
  onEnqueueMessage,
  onUpdateQueueItem,
  onDeleteQueueItem,
  onReorderQueueItems,
  onResumeQueue,
  onClearQueue,
  onInterruptTurn,
  onRespondInteraction,
  onOpenInteractionOrigin,
  onToggleAwayMode,
  onOpenRemoteApprovalModal,
  childView,
  onOpenTaskTranscript,
}: TranscriptPaneProps) {
  const narrow = useNarrowLayout();
  const [narrowSheet, setNarrowSheet] = useState(
    () => window.matchMedia("(width < 48rem)").matches,
  );
  const [finePointer, setFinePointer] = useState(
    () => !window.matchMedia("(pointer: coarse)").matches,
  );
  useLayoutEffect(() => {
    const sheetMedia = window.matchMedia("(width < 48rem)");
    const coarseMedia = window.matchMedia("(pointer: coarse)");
    const syncSheet = () => setNarrowSheet(sheetMedia.matches);
    const syncPointer = () => setFinePointer(!coarseMedia.matches);
    sheetMedia.addEventListener("change", syncSheet);
    coarseMedia.addEventListener("change", syncPointer);
    return () => {
      sheetMedia.removeEventListener("change", syncSheet);
      coarseMedia.removeEventListener("change", syncPointer);
    };
  }, []);
  const menuMode: "sheet" | "popover" = narrowSheet ? "sheet" : "popover";
  const [actionsMenuOpen, setActionsMenuOpen] = useState(false);
  const actionsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const activityTriggerRef = useRef<HTMLButtonElement | null>(null);
  const turnNavigatorRef = useRef<TurnNavigatorHandle | null>(null);
  const [approvalHost, setApprovalHost] = useState<HTMLDivElement | null>(null);
  const [localDrafts] = useState(() => new ReplyDrafts());
  const drafts = replyDrafts ?? localDrafts;
  // Subscribe only to submissions so typing doesn't render the transcript.
  const outgoing = useSyncExternalStore(drafts.subscribe, () => {
    const entry = session && drafts.read(session.id);
    return entry?.pending ||
      entry?.preview ||
      entry?.lookup ||
      entry?.queued ||
      entry?.edited
      ? entry
      : undefined;
  });
  const preview = outgoing?.preview;
  const sessionId = session?.id;
  useEffect(() => {
    if (!sessionId || !outgoing || !ownerReady) return;
    const attempt = outgoing.queued ?? outgoing;
    const lookup = attempt.lookup ?? outgoing.edited;
    if (!lookup) return;
    const { clientRequestId } = lookup;
    // An echo can arrive after the read-only lookup returned unknown.
    if (
      events.some(
        (event) =>
          event.type === "user_message" &&
          event.clientId === clientRequestId &&
          event.text === attempt.text.trim(),
      )
    )
      drafts.resolveDelivery(sessionId, outgoing, "delivered");
  }, [drafts, sessionId, outgoing, ownerReady, events]);
  // Older peers may omit the client ID. A text match alone only retires
  // an optimistic preview, never an uncertain draft.
  const awaitingEcho =
    !!preview &&
    !events.some(
      (event) =>
        event.seq > preview.afterSeq &&
        event.type === "user_message" &&
        (event.clientId
          ? event.clientId === preview.clientRequestId
          : event.text.trim().replace(/\r\n/g, "\n") === preview.text),
    );
  const bottomDockRef = useRef<HTMLDivElement | null>(null);
  const [todayDate, setTodayDate] = useState(() => new Date());
  const [localTimeZone, setLocalTimeZone] = useState(
    () =>
      `${Intl.DateTimeFormat().resolvedOptions().timeZone}:${new Date().getTimezoneOffset()}`,
  );
  const [bottomDockHeight, setBottomDockHeight] = useState(
    DEFAULT_BOTTOM_DOCK_HEIGHT_PX,
  );
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [titleSaving, setTitleSaving] = useState(false);
  const [titleError, setTitleError] = useState<string | null>(null);
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const renameTriggerRef = useRef<HTMLButtonElement | null>(null);
  const restoreFocusOnCloseRef = useRef(false);
  const renameEpochRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!editingTitle) {
      if (restoreFocusOnCloseRef.current) {
        restoreFocusOnCloseRef.current = false;
        (renameTriggerRef.current ?? actionsTriggerRef.current)?.focus();
      }
      return;
    }
    const input = titleInputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, [editingTitle]);

  const isChildView = Boolean(childView);
  const isReadOnlySubagent = Boolean(
    isChildView || (session && isConfirmedSubagentSession(session)),
  );
  const activeViewKey = childView?.viewKey ?? session?.id;

  useEffect(() => {
    restoreFocusOnCloseRef.current = false;
    renameEpochRef.current += 1;
    setEditingTitle(false);
    setTitleSaving(false);
    setTitleError(null);
    setActionsMenuOpen(false);
  }, [activeViewKey]);

  useEffect(() => {
    // Keep the inline editor open while a submission is in flight or displaying
    // an explicit submit error (e.g. 409 session_busy SSE/refresh flipping
    // `renameSession` to false before or after the rejection arrives).
    if (
      editingTitle &&
      !session?.capabilities.renameSession &&
      !titleSaving &&
      !titleError
    ) {
      renameEpochRef.current += 1;
      setEditingTitle(false);
      setTitleSaving(false);
      setTitleError(null);
    }
  }, [
    editingTitle,
    session?.capabilities.renameSession,
    titleSaving,
    titleError,
  ]);

  // Refresh the local calendar-day anchor at midnight and when returning to a
  // backgrounded tab so "today" time dividers (`HH:mm`) roll over to `MM/dd/yy HH:mm`
  // and day-crossing dividers recompute if the OS timezone changed.
  useEffect(() => {
    let midnightTimer: number | undefined;
    const refreshTodayIfChanged = () => {
      const now = new Date();
      const nextTz = `${Intl.DateTimeFormat().resolvedOptions().timeZone}:${now.getTimezoneOffset()}`;
      setLocalTimeZone((prev) => (prev === nextTz ? prev : nextTz));
      setTodayDate((prev) =>
        prev.getFullYear() === now.getFullYear() &&
        prev.getMonth() === now.getMonth() &&
        prev.getDate() === now.getDate() &&
        prev.getTimezoneOffset() === now.getTimezoneOffset()
          ? prev
          : now,
      );
    };
    const scheduleMidnightTick = () => {
      if (midnightTimer !== undefined) {
        window.clearTimeout(midnightTimer);
      }
      const now = new Date();
      const nextMidnight = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate() + 1,
        0,
        0,
        1,
      );
      const delay = Math.max(1000, nextMidnight.getTime() - now.getTime());
      midnightTimer = window.setTimeout(() => {
        refreshTodayIfChanged();
        scheduleMidnightTick();
      }, delay);
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        refreshTodayIfChanged();
        scheduleMidnightTick();
      }
    };
    scheduleMidnightTick();
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      if (midnightTimer !== undefined) {
        window.clearTimeout(midnightTimer);
      }
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, []);

  const effectiveStatus = childView ? childView.liveStatus : session?.status;
  const isSessionActive =
    effectiveStatus === "running" ||
    effectiveStatus === "waiting_approval" ||
    effectiveStatus === "waiting_question";

  const agentId = session?.agentId;
  const prompts = useMemo(
    () => promptIndex(events, agentId),
    [events, agentId],
  );
  const connected =
    connectionState === "connected" && globalConnectionState === "connected";
  const taskLookup = useMemo(
    () => buildTaskLookup(taskSnapshot),
    [taskSnapshot],
  );
  const hasRunningTasks = useMemo(
    () =>
      Boolean(
        taskSnapshot?.tasks.some(
          (t) => t.state === "running" && t.stateEvidence === "runtime",
        ),
      ),
    [taskSnapshot],
  );
  const elapsedNowMs = useElapsedNow(hasRunningTasks);
  const effectivePendingInteractions = isChildView ? [] : pendingInteractions;
  const turnIndex = useMemo(
    () =>
      indexTurns(
        events,
        agentId,
        isSessionActive,
        effectivePendingInteractions,
        {
          ...history,
          activeTurnId: isChildView ? undefined : session?.activeTurnId,
          connected,
          replayComplete,
          taskSnapshot,
        },
      ),
    [
      events,
      agentId,
      isSessionActive,
      effectivePendingInteractions,
      history,
      isChildView,
      session?.activeTurnId,
      connected,
      replayComplete,
      taskSnapshot,
    ],
  );
  const blocks = useMemo(() => {
    void localTimeZone;
    return buildTranscriptBlocks(
      events,
      isSessionActive,
      agentId,
      effectivePendingInteractions,
      turnIndex,
    );
  }, [
    events,
    isSessionActive,
    localTimeZone,
    agentId,
    effectivePendingInteractions,
    turnIndex,
  ]);

  const requestsReady =
    !!ownerReady &&
    replayComplete &&
    connectionState === "connected" &&
    globalConnectionState === "connected";
  // Passive mid-turn or trailing `agent_notice` blocks are informational only
  // and must never mask trailing assistant prompts, errors, or streaming state.
  let lastContentBlockIndex = blocks.length - 1;
  while (lastContentBlockIndex >= 0) {
    const candidate = blocks[lastContentBlockIndex];
    if (candidate.kind !== "agent_notice" || candidate.opensTurn) {
      break;
    }
    lastContentBlockIndex -= 1;
  }
  const lastContentBlock =
    lastContentBlockIndex >= 0 ? blocks[lastContentBlockIndex] : undefined;
  const turnCompletion =
    turnIndex.current?.notice?.completion ?? turnIndex.current?.completion;
  // Agy goes idle after ask_question without recording a turn_status. Its ACP
  // client applies the same text to every question in a multi-question call.
  const agyPrompt =
    !isChildView &&
    lastContentBlock?.kind === "assistant_final" &&
    lastContentBlock.prompt?.agent === "antigravity" &&
    lastContentBlock.prompt.questions.length === 1 &&
    !lastContentBlock.prompt.replies &&
    (!turnCompletion || turnCompletion.outcome === "completed")
      ? lastContentBlock
      : undefined;
  // A consumed Desktop offer can return an idle observation without a send token.
  const observedQuestionId =
    !isChildView &&
    (session?.status === "waiting_question" ||
      (session?.status === "idle" &&
        session.agentId === "codex" &&
        session.source === "desktop"))
      ? session.observedRequestId
      : undefined;
  const trailingCodexPrompts = useMemo(() => {
    if (isChildView || agentId !== "codex") return [];
    const found: Extract<
      (typeof blocks)[number],
      { kind: "assistant_final" }
    >[] = [];
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      if (
        b.kind === "user_message" ||
        (b.kind === "agent_notice" && b.opensTurn)
      )
        break;
      if (
        b.kind === "assistant_final" &&
        b.prompt?.tool === "request_user_input_async"
      ) {
        found.push(b);
      }
    }
    if (!found.length) return [];
    const ordered = found.reverse();
    // Keep only prompts belonging to the same trailing turn when turn IDs are recorded.
    const turnById = new Map<string, string>();
    for (const ev of events) {
      if (ev.type === "assistant_text" && ev.turnId) {
        turnById.set(ev.id, ev.turnId);
      }
    }
    const latestTurnId = turnById.get(ordered[ordered.length - 1].id);
    if (!latestTurnId) return ordered;
    return ordered.filter((b) => turnById.get(b.id) === latestTurnId);
  }, [isChildView, agentId, blocks, events]);
  const latestPrompt = trailingCodexPrompts[trailingCodexPrompts.length - 1];
  const combinedTrailingPrompt: RecordedPrompt | undefined = useMemo(() => {
    if (!latestPrompt?.prompt) return undefined;
    if (trailingCodexPrompts.length === 1) return latestPrompt.prompt;
    return {
      agent: "codex",
      tool: "request_user_input_async",
      questions: trailingCodexPrompts.flatMap((b) => b.prompt!.questions),
      text: trailingCodexPrompts.map((b) => b.prompt!.text).join("\n\n"),
    };
  }, [latestPrompt, trailingCodexPrompts]);
  const trailingPromptRequestId =
    trailingCodexPrompts.length > 0
      ? trailingCodexPrompts.map((b) => b.id).join("+")
      : undefined;
  const trailingPromptTurnId = useMemo(() => {
    if (!latestPrompt) return undefined;
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (ev.type === "assistant_text" && ev.id === latestPrompt.id) {
        return ev.turnId;
      }
    }
    return undefined;
  }, [events, latestPrompt]);

  const trailingPromptAnsweredOrCompleted = useMemo(() => {
    if (!latestPrompt) return { completed: false };
    let completed = false;
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (ev.type === "assistant_text" && ev.id === latestPrompt.id) {
        break;
      }
      if (
        ev.type === "user_message" ||
        (ev.type === "agent_notice" && ev.opensTurn)
      ) {
        return { completed: false };
      }
      if (ev.type === "turn_status") {
        if (ev.status === "running") {
          if (
            !completed ||
            (trailingPromptTurnId &&
              ev.turnId &&
              ev.turnId !== trailingPromptTurnId)
          ) {
            return { completed: false };
          }
          continue;
        }
        if (
          ev.status === "idle" &&
          (trailingPromptTurnId ? ev.turnId === trailingPromptTurnId : true)
        ) {
          if (
            ev.aborted ||
            ev.error ||
            (ev.completion && ev.completion.outcome !== "completed")
          ) {
            return { completed: false };
          }
          completed = true;
        }
      }
    }
    return { completed };
  }, [events, latestPrompt, trailingPromptTurnId]);

  const hasUnansweredCompletedCodexPrompt =
    session?.status === "idle" &&
    !observedQuestionId &&
    Boolean(latestPrompt) &&
    trailingPromptAnsweredOrCompleted.completed;

  const canSendCompletedCodexPrompt =
    hasUnansweredCompletedCodexPrompt &&
    !session.externalReplyBlockedReason &&
    Boolean(
      (session.capabilities.replyToExternalSession &&
        session.externalReplyToken) ||
      (session.capabilities.sendMessage && session.lockState !== "busy"),
    );

  const overlappingCodexDraft = useSyncExternalStore(drafts.subscribe, () => {
    if (
      !session ||
      !trailingPromptRequestId ||
      trailingCodexPrompts.length <= 1
    ) {
      return undefined;
    }
    const match = drafts.findRequest(session.id, (id, d) => {
      if (id === trailingPromptRequestId) return false;
      // Only treat in-flight or delivery-unconfirmed submissions as blocking
      // overlaps; settled "sent"/"queued" receipts belong to the earlier call
      // set and must not mark newly arrived questions as already answered.
      const inFlight = d.phase === "sending" || d.phase === "cancelling";
      if (!inFlight && !d.uncertain) return false;
      return (
        trailingPromptRequestId.startsWith(`${id}+`) ||
        trailingCodexPrompts.some((b) => b.id === id)
      );
    });
    return match ? `${match.requestId}\0${match.draft.signature}` : undefined;
  });
  const unresolvedOverlap = useMemo(() => {
    if (!overlappingCodexDraft) return undefined;
    const sep = overlappingCodexDraft.indexOf("\0");
    if (sep === -1) return undefined;
    return {
      requestId: overlappingCodexDraft.slice(0, sep),
      signature: overlappingCodexDraft.slice(sep + 1),
    };
  }, [overlappingCodexDraft]);

  useLayoutEffect(() => {
    // An idle Desktop row may still resolve to a live question after the detail probe.
    // Never prune parent drafts while viewing a read-only child subagent transcript.
    if (!session || isChildView || !requestsReady || deliveryReady === false) {
      return;
    }
    const activeCodexPromptId =
      trailingPromptRequestId &&
      (observedQuestionId === latestPrompt?.id ||
        hasUnansweredCompletedCodexPrompt)
        ? trailingPromptRequestId
        : undefined;
    // Before pruning, if another async question call arrived in the same turn
    // while the user was still filling out an earlier prefix draft, migrate
    // those answers into the new combined draft so typed/selected work isn't lost.
    if (
      activeCodexPromptId &&
      combinedTrailingPrompt &&
      trailingCodexPrompts.length > 1
    ) {
      const combinedSignature = JSON.stringify(
        combinedTrailingPrompt.questions,
      );
      const alreadyHasCombined = drafts.readRequest(
        session.id,
        activeCodexPromptId,
        combinedSignature,
      );
      if (!alreadyHasCombined) {
        const prefixDraft = drafts.findRequest(session.id, (id, d) => {
          if (id === activeCodexPromptId || d.phase || d.uncertain) {
            return false;
          }
          if (!activeCodexPromptId.startsWith(`${id}+`)) return false;
          const prefixIds = id.split("+");
          if (prefixIds.length >= trailingCodexPrompts.length) return false;
          const prefixPrompts = trailingCodexPrompts.slice(0, prefixIds.length);
          if (prefixPrompts.some((b, idx) => b.id !== prefixIds[idx])) {
            return false;
          }
          const expectedPrefixSig = JSON.stringify(
            prefixPrompts.flatMap((b) => b.prompt!.questions),
          );
          return d.signature === expectedPrefixSig;
        });
        if (
          prefixDraft &&
          Object.values(prefixDraft.draft.answers).some(
            (a) => a.selected.length || a.text,
          )
        ) {
          drafts.editRequest(
            session.id,
            activeCodexPromptId,
            combinedSignature,
            { ...prefixDraft.draft.answers },
          );
        }
      }
    }
    drafts.pruneRequests(session.id, (id, signature) => {
      const request = pendingInteractions.find((item) => item.requestId === id);
      if (request) return requestSignature(request) === signature;
      if (id === agyPrompt?.id) {
        return JSON.stringify(agyPrompt.prompt?.questions) === signature;
      }
      if (id === activeCodexPromptId && combinedTrailingPrompt) {
        return JSON.stringify(combinedTrailingPrompt.questions) === signature;
      }
      // Preserve an in-flight or unconfirmed question submission while another
      // async call arrives in the same turn (including when the session update
      // announces the next call before its transcript block arrives).
      if (
        trailingPromptRequestId &&
        combinedTrailingPrompt &&
        (id === trailingPromptRequestId
          ? JSON.stringify(combinedTrailingPrompt.questions) === signature
          : trailingCodexPrompts.length > 1 &&
            (trailingPromptRequestId.startsWith(`${id}+`) ||
              trailingCodexPrompts.some((b) => b.id === id)))
      ) {
        const existing = drafts.readRequest(session.id, id, signature);
        const inFlight =
          existing?.phase === "sending" || existing?.phase === "cancelling";
        if (
          id === trailingPromptRequestId
            ? Boolean(existing?.phase || existing?.uncertain)
            : Boolean(inFlight || existing?.uncertain)
        ) {
          return true;
        }
      }
      if (id !== observedQuestionId) return false;
      // A partial history may not include the observed Codex question yet.
      const block = blocks.find(
        (item) => item.kind === "assistant_final" && item.id === id,
      );
      return (
        block?.kind !== "assistant_final" ||
        !block.prompt ||
        JSON.stringify(block.prompt.questions) === signature
      );
    });
  }, [
    drafts,
    session,
    isChildView,
    agyPrompt,
    observedQuestionId,
    hasUnansweredCompletedCodexPrompt,
    trailingCodexPrompts,
    trailingPromptRequestId,
    latestPrompt,
    combinedTrailingPrompt,
    unresolvedOverlap,
    requestsReady,
    deliveryReady,
    pendingInteractions,
    blocks,
  ]);

  // Track floating composer/interaction dock height so scroll clearance and
  // the centered scroll-to-latest button sit cleanly right above the composer.
  useLayoutEffect(() => {
    const dock = bottomDockRef.current;
    if (!dock) {
      return;
    }
    const updateHeight = () => {
      const next = Math.ceil(dock.getBoundingClientRect().height);
      if (next > 0) {
        setBottomDockHeight(next);
      }
    };
    updateHeight();
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(updateHeight);
    observer.observe(dock);
    return () => {
      observer.disconnect();
    };
  }, [activeViewKey, isReadOnlySubagent]);

  const hasPersistedUserMessage = useMemo(
    () => events.some((e) => e.type === "user_message"),
    [events],
  );
  // Track the latest turn_status:running event (turnId + seq) so an earlier
  // turn's trailing inline turn_error (tagged or untagged) cannot mask a newer
  // turn's fallback error banner.
  const latestRunningTurn = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (ev.type === "turn_status" && ev.status === "running") {
        return { turnId: ev.turnId, seq: ev.seq };
      }
    }
    return undefined;
  }, [events]);
  const trailingErrorMatchesTurn =
    lastContentBlock?.kind === "turn_error" &&
    (!latestRunningTurn ||
      (lastContentBlock.turnId && latestRunningTurn.turnId
        ? lastContentBlock.turnId === latestRunningTurn.turnId
        : lastContentBlock.seq > latestRunningTurn.seq));
  // Suppress the duplicate fallback banner only when the trailing inline
  // turn_error already represents the same failure (or the generic fallback
  // string emitted when turn/completed omits an error message for the same turn).
  const errorInTranscript =
    !isChildView &&
    ((lastContentBlock?.kind === "assistant_final" &&
      lastContentBlock.failure &&
      lastContentBlock.text.trim() === session?.lastError) ||
      (lastContentBlock?.kind === "turn_error" &&
        lastContentBlock.confirmed &&
        turnIndex.owners.get(lastContentBlock.seq) === turnIndex.current &&
        (trailingErrorMatchesTurn ||
          lastContentBlock.id === "outcome-" + turnIndex.current?.opener.seq) &&
        (!session?.lastError ||
          lastContentBlock.text === session.lastError ||
          session.lastError === "Codex turn failed")));

  // Announce newly arriving live inline turn errors after replay completes via
  // a persistent, initially empty live region (historical errors stay quiet).
  const [liveErrorAnnouncement, setLiveErrorAnnouncement] = useState<{
    seq: number;
    text: string;
  } | null>(null);
  const announced = useRef(new Set<string>());
  const replayStart = useRef<number | undefined>(undefined);
  useEffect(() => {
    announced.current.clear();
    replayStart.current = undefined;
    setLiveErrorAnnouncement(null);
  }, [activeViewKey, history?.generation]);
  useEffect(() => {
    if (!replayComplete) {
      replayStart.current = undefined;
      return;
    }
    const previous = replayStart.current;
    replayStart.current = events[0]?.seq ?? 0;
    const messages: string[] = [];
    let latest = 0;
    for (const block of blocks) {
      if (block.kind === "turn_error") {
        if (block.stopped) continue;
      } else if (block.kind !== "assistant_final" || !block.failure) continue;
      const owner = turnIndex.owners.get(block.seq);
      const key = JSON.stringify([
        owner && (block.kind === "assistant_final" || block.confirmed)
          ? owner.key
          : [block.id, block.seq],
        block.text,
      ]);
      if (announced.current.has(key)) continue;
      announced.current.add(key);
      if (previous !== undefined && block.seq >= previous) {
        messages.push("Error: " + block.text);
        latest = block.seq;
      }
    }
    if (messages.length)
      setLiveErrorAnnouncement({ seq: latest, text: messages.join("\n") });
  }, [replayComplete, blocks, events, turnIndex]);
  const showOptimisticUserBubble = Boolean(
    !isChildView &&
    optimisticUserText &&
    !hasPersistedUserMessage &&
    !(session?.status === "error" && session.lastError),
  );
  const emptyTranscript =
    !blocks.length &&
    !showOptimisticUserBubble &&
    !(awaitingEcho && !isChildView);

  const {
    scrollRef,
    contentRef,
    onScroll,
    showJumpButton,
    jumpToLatest,
    rememberPosition,
    jumpToElement,
    jumpToPrompt,
    currentPrompt,
    pin,
    position,
  } = useTranscriptScroll({
    sessionId: activeViewKey,
    positions: readingPositions,
    previewCovering,
    replayComplete,
    onNearTop: earlierTurns?.state === "ready" ? earlierTurns.load : undefined,
    hasHistoryButton: !!earlierTurns,
    blocks,
    bottomDockHeight,
  });

  const cache = useMemo<ChangeCache>(
    () => new Map(),
    [activeViewKey, events.length === 0],
  );
  const summaries = useMemo(
    () =>
      collectChanges(
        events,
        blocks,
        replayComplete &&
          (effectiveStatus === "idle" || effectiveStatus === "error"),
        cache,
        turnIndex,
      ),
    [events, blocks, replayComplete, effectiveStatus, cache, turnIndex],
  );
  const activity = useTurnActivity(
    activeViewKey,
    replayEpoch,
    turnIndex,
    blocks,
    activityMemory,
    position,
    contentRef,
    pin,
    summaries,
  );
  // A long reason can leave the heading visible while the command is behind the dock.
  const [approvalTarget, setApprovalTarget] = useState<HTMLElement | null>(
    null,
  );
  const [approvalVisible, setApprovalVisible] = useState(false);
  const isApprovalVisible = useCallback(() => {
    const view = scrollRef.current;
    const dock = bottomDockRef.current;
    if (!approvalTarget?.isConnected || !view || !dock) return false;
    const body = approvalTarget.getBoundingClientRect();
    const area = view.getBoundingClientRect();
    return (
      body.height > 0 &&
      body.bottom > area.top &&
      body.top < Math.min(area.bottom, dock.getBoundingClientRect().top)
    );
  }, [approvalTarget, scrollRef]);
  const revealApproval = (focus = false) => {
    jumpToLatest();
    if (!approvalTarget?.isConnected) return;
    if (!isApprovalVisible())
      approvalTarget.scrollIntoView({ block: "center" });
    if (focus) approvalTarget.focus({ preventScroll: true });
    setApprovalVisible(isApprovalVisible());
  };
  useLayoutEffect(() => {
    const view = scrollRef.current;
    const update = () => setApprovalVisible(isApprovalVisible());
    update();
    if (!approvalTarget || !view) return;
    if (typeof IntersectionObserver === "undefined") {
      view.addEventListener("scroll", update);
      window.addEventListener("resize", update);
      return () => {
        view.removeEventListener("scroll", update);
        window.removeEventListener("resize", update);
      };
    }
    const observer = new IntersectionObserver(update, {
      root: view,
      rootMargin: `0px 0px -${bottomDockHeight}px 0px`,
    });
    observer.observe(approvalTarget);
    return () => observer.disconnect();
  }, [approvalTarget, scrollRef, bottomDockHeight, isApprovalVisible]);

  const [destination, setDestination] = useState<{
    sessionId: string;
    link: EditLink;
  }>();
  const [jumpCallTarget, setJumpCallTarget] = useState<{
    sessionId: string;
    callId: string;
    seq: number;
  }>();
  const reveal =
    destination?.sessionId === activeViewKey ? destination?.link : undefined;
  const activeJumpCall =
    jumpCallTarget?.sessionId === activeViewKey ? jumpCallTarget : undefined;
  const { loadedToolCallIds, loadedToolCallSeqs, noticeBackLinks } =
    useMemo(() => {
      const ids = new Set<string>();
      const seqs = new Map<string, number>();
      const launchesByTaskKey = new Map<
        string,
        Array<{ callId: string; seq: number }>
      >();
      const recordLaunch = (key: string, callId: string, seq: number) => {
        const list = launchesByTaskKey.get(key) ?? [];
        if (!list.some((item) => item.callId === callId)) {
          list.push({ callId, seq });
          launchesByTaskKey.set(key, list);
        }
      };
      const stripTaskPrefix = (id: string): string =>
        id.replace(/^(?:shell|sub-call|sub|timer)-/, "");
      for (const ev of events) {
        if (ev.type === "tool_call") {
          ids.add(ev.callId);
          if (!seqs.has(ev.callId)) {
            seqs.set(ev.callId, ev.seq);
          }
          if (ev.task?.taskId) {
            const callSeq = seqs.get(ev.callId) ?? ev.seq;
            recordLaunch(ev.task.taskId, ev.callId, callSeq);
            recordLaunch(stripTaskPrefix(ev.task.taskId), ev.callId, callSeq);
          }
        } else if (ev.type === "tool_result" && ev.task?.taskId) {
          const callSeq = seqs.get(ev.callId);
          if (callSeq !== undefined) {
            recordLaunch(ev.task.taskId, ev.callId, callSeq);
            recordLaunch(stripTaskPrefix(ev.task.taskId), ev.callId, callSeq);
          }
        }
      }
      // Map each `agent_notice` seq to the latest matching launch call strictly
      // preceding the notice in transcript order so reused IDs (e.g. Copilot
      // `shell-0`) never jump forward to a later invocation.
      const backLinks = new Map<number, string | null>();
      for (const ev of events) {
        if (ev.type !== "agent_notice" || !ev.taskId) continue;
        const candidates =
          launchesByTaskKey.get(ev.taskId) ??
          launchesByTaskKey.get(stripTaskPrefix(ev.taskId));
        let preceding: { callId: string; seq: number } | undefined;
        if (candidates) {
          for (const cand of candidates) {
            if (cand.seq < ev.seq && (!preceding || cand.seq > preceding.seq)) {
              preceding = cand;
            }
          }
        }
        if (preceding) {
          backLinks.set(ev.seq, preceding.callId);
        } else if (candidates && candidates.length > 0) {
          // Matching launches exist only AFTER this notice (or launch was outside
          // the loaded window): suppress jump instead of jumping forward.
          backLinks.set(ev.seq, null);
        } else if (taskLookup) {
          const matched =
            taskLookup.byId.get(ev.taskId) ??
            taskLookup.byNativeId.get(ev.taskId) ??
            taskLookup.byNativeId.get(stripTaskPrefix(ev.taskId));
          const originCallId = matched?.originCallId;
          const originSeq = originCallId ? seqs.get(originCallId) : undefined;
          if (originCallId && originSeq !== undefined && originSeq < ev.seq) {
            backLinks.set(ev.seq, originCallId);
          } else {
            backLinks.set(ev.seq, null);
          }
        }
      }
      return {
        loadedToolCallIds: ids,
        loadedToolCallSeqs: seqs,
        noticeBackLinks: backLinks,
      };
    }, [events, taskLookup]);
  const handleJumpToCall = useCallback(
    (callId: string) => {
      if (!activeViewKey) return;
      const match = events.find(
        (ev) => ev.type === "tool_call" && ev.callId === callId,
      );
      if (!match) return;
      activity.reveal(match.seq);
      setJumpCallTarget({ sessionId: activeViewKey, callId, seq: match.seq });
    },
    [activeViewKey, events, activity],
  );
  const handledExternalJumpIdRef = useRef<number | null>(null);
  useEffect(() => {
    if (!jumpToCallRequest || jumpToCallRequest.sessionId !== activeViewKey) {
      return;
    }
    if (handledExternalJumpIdRef.current === jumpToCallRequest.id) {
      return;
    }
    handledExternalJumpIdRef.current = jumpToCallRequest.id;
    handleJumpToCall(jumpToCallRequest.callId);
    onJumpToCallHandled?.(jumpToCallRequest.id);
  }, [jumpToCallRequest, activeViewKey, handleJumpToCall, onJumpToCallHandled]);
  useLayoutEffect(() => {
    if (!activeJumpCall) return;
    const frame = requestAnimationFrame(() => {
      const escapedCallId =
        typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(`tool:${activeJumpCall.callId}`)
          : `tool:${activeJumpCall.callId}`.replace(/"/g, '\\"');
      const step =
        contentRef.current?.querySelector<HTMLElement>(
          `[data-reading-step="${escapedCallId}"]`,
        ) ??
        contentRef.current?.querySelector<HTMLElement>(
          `[data-reading-step^="tool:"][data-reading-seq="${activeJumpCall.seq}"]`,
        );
      if (step) {
        const target = step.querySelector<HTMLElement>("button") ?? step;
        target.focus({ preventScroll: true });
        jumpToElement(target);
      }
      setJumpCallTarget(undefined);
    });
    return () => cancelAnimationFrame(frame);
  }, [activeJumpCall, contentRef, jumpToElement]);
  useLayoutEffect(() => {
    if (!reveal) return;
    const frame = requestAnimationFrame(() => {
      const step = contentRef.current?.querySelector<HTMLElement>(
        `[data-reading-step^="tool:"][data-reading-seq="${reveal.seq}"]`,
      );
      if (step) {
        const header =
          reveal.index === undefined
            ? undefined
            : step.querySelector<HTMLElement>(
                `[data-diff-index="${reveal.index}"]`,
              );
        const target =
          header ?? step.querySelector<HTMLElement>("button") ?? step;
        target.focus({ preventScroll: true });
        jumpToElement(target);
      }
      setDestination(undefined);
    });
    return () => cancelAnimationFrame(frame);
  }, [reveal, contentRef, jumpToElement]);
  const timedOut = startup === "stalled";
  const openingError = !session ? streamError : null;
  const startupStatus =
    timedOut || openingError ? (
      <div
        role={openingError ? "alert" : "status"}
        className="flex items-center justify-center gap-3 px-3 py-2 text-xs text-amber-800 dark:text-amber-300"
      >
        <span className="min-w-0 break-words">
          {openingError?.message ?? "Session is taking longer than expected."}
        </span>
        <button
          type="button"
          aria-label="Retry loading session"
          className="shrink-0 rounded-md border border-current px-3 py-1.5 font-medium"
          onClick={onRetryStream}
        >
          Retry
        </button>
      </div>
    ) : (
      <div
        role="status"
        className="flex items-center justify-center gap-2 text-xs text-slate-500 dark:text-slate-400"
      >
        <Loader2 className="h-4 w-4 animate-spin" />
        {startup === "retrying" ? "Reconnecting…" : "Loading transcript..."}
      </div>
    );
  const focusComposerInput = useCallback(() => {
    bottomDockRef.current
      ?.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Message input"]',
      )
      ?.focus();
  }, []);

  if (!session && (startup || openingError)) {
    return (
      <main className="relative flex flex-1 items-center justify-center">
        <button
          type="button"
          aria-label="Back to sessions"
          onClick={onBackMobile}
          className="absolute top-3 left-3 p-2 md:hidden"
        >
          <ArrowLeft className="size-4" />
        </button>
        {startupStatus}
      </main>
    );
  }
  if (!session) {
    return (
      <main className="hidden flex-1 flex-col items-center justify-center bg-slate-50/70 px-6 text-center md:flex dark:bg-slate-950">
        <div className="mb-3.5 flex h-14 w-14 items-center justify-center rounded-2xl border border-slate-200/80 bg-white shadow-xs ring-1 ring-amber-400/20 dark:border-slate-800 dark:bg-slate-900 dark:ring-amber-300/15">
          <BrandIcon className="h-8 w-8" />
        </div>
        <h2 className="text-sm font-semibold tracking-tight text-slate-800 dark:text-slate-100">
          Select a session to watch live
        </h2>
        <p className="mt-1.5 max-w-xs text-xs leading-relaxed text-slate-500 dark:text-slate-400">
          Pick any Codex, Claude Code, Copilot, or Antigravity session from the
          sidebar. Messages and tool calls stream automatically.
        </p>
        {onStartNewChat && (
          <button
            type="button"
            onClick={onStartNewChat}
            className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white shadow-xs transition hover:bg-indigo-500"
          >
            <SquarePen className="h-3.5 w-3.5" />
            <span>New chat</span>
          </button>
        )}
      </main>
    );
  }

  const isRemotePeerOffline = Boolean(
    session &&
    isRemoteSession(session) &&
    sessionOwner?.peerStatus === "unreachable" &&
    !isActionRequiredErrorCode(sessionOwner.peerLastErrorCode),
  );
  const remotePeerLabel =
    session && isRemoteSession(session)
      ? session.endpointName?.trim() ||
        sessionOwner?.ownerName?.trim() ||
        "Remote machine"
      : undefined;
  const connectionNotice =
    !timedOut && !loading && connectionState !== "connected"
      ? connectionState === "reconnecting"
        ? "Reconnecting…"
        : isRemotePeerOffline
          ? `${remotePeerLabel} offline — live messages unavailable.`
          : "Session offline"
      : undefined;
  const isReconnectingNotice =
    !streamError && !!connectionNotice && connectionState === "reconnecting";
  const isOfflineNotice =
    !streamError && !!connectionNotice && connectionState === "offline";

  const foregroundPendingInteractions = isChildView
    ? []
    : pendingInteractions.filter((p) => !p.origin);
  const foregroundWaitingForApproval =
    !isChildView &&
    (session.status === "waiting_approval" ||
      foregroundPendingInteractions.some((p) => p.kind !== "user_input"));
  const foregroundWaitingForQuestion =
    !isChildView &&
    !foregroundWaitingForApproval &&
    (session.status === "waiting_question" ||
      foregroundPendingInteractions.length > 0);
  const waitingForApproval =
    !isChildView &&
    (foregroundWaitingForApproval ||
      pendingInteractions.some((p) => p.kind !== "user_input"));
  const compactRequest = narrow && foregroundPendingInteractions.length > 0;
  const inlineApproval = compactRequest && foregroundWaitingForApproval;
  const hasTurns = prompts.length > 0 || !!earlierTurns;
  const waitingForQuestion =
    !isChildView &&
    !waitingForApproval &&
    (foregroundWaitingForQuestion || pendingInteractions.length > 0);
  const working =
    effectiveStatus === "running" &&
    connected &&
    replayComplete &&
    !foregroundWaitingForApproval &&
    !foregroundWaitingForQuestion &&
    (turnIndex.awaitingOpener ||
      (!turnIndex.current?.completion && !turnIndex.current?.reconciling));
  const liveTool =
    working &&
    (isChildView ||
      !session.activeTurnId ||
      session.activeTurnId === turnIndex.current?.id)
      ? activity.liveTool
      : undefined;
  let questionAction: QuestionAction | undefined;
  const questionReady =
    !isReadOnlySubagent &&
    requestsReady &&
    deliveryReady &&
    !foregroundPendingInteractions.length &&
    !awaitingEcho;
  if (agyPrompt && questionReady) {
    const agyDraft: QuestionAction = {
      drafts,
      sessionId: session.id,
      requestId: agyPrompt.id,
    };
    if (
      session.controlMode === "managed" &&
      session.status === "idle" &&
      session.capabilities.sendMessage &&
      session.lockState !== "busy" &&
      !outgoing?.pending
    ) {
      questionAction = {
        ...agyDraft,
        send: ([answer]) => onSendMessage(answer, "start"),
      };
    } else {
      const prior = drafts.readRequest(
        session.id,
        agyPrompt.id,
        JSON.stringify(agyPrompt.prompt!.questions),
      );
      if (prior?.phase || prior?.uncertain || prior?.error) {
        questionAction = agyDraft;
      }
    }
  } else if (
    latestPrompt?.kind === "assistant_final" &&
    combinedTrailingPrompt &&
    trailingPromptRequestId &&
    questionReady
  ) {
    const callId = latestPrompt.id;
    const draft: QuestionAction = {
      drafts,
      sessionId: session.id,
      requestId: trailingPromptRequestId,
      ...(unresolvedOverlap ? { unresolvedOverlap } : {}),
    };
    const token =
      session.capabilities.replyToExternalSession && session.externalReplyToken;
    const serialize = (answers: string[]) => {
      const entries: {
        callId: string;
        index: number;
        question: string;
        answer: string;
      }[] = [];
      let cursor = 0;
      for (const b of trailingCodexPrompts) {
        for (let i = 0; i < b.prompt!.questions.length; i++) {
          entries.push({
            callId: b.id,
            index: i,
            question: b.prompt!.questions[i].title,
            answer: answers[cursor++],
          });
        }
      }
      return codexQuestionReplies(entries);
    };
    const matchesLiveObservation = observedQuestionId === callId;
    if (
      matchesLiveObservation &&
      session.status === "waiting_question" &&
      token
    ) {
      questionAction = {
        ...draft,
        queued: true,
        send: (answers) =>
          onSendMessage(serialize(answers), "externalReply", token),
      };
    } else if (
      matchesLiveObservation &&
      session.status === "waiting_question" &&
      session.controlMode !== "discovered" &&
      session.capabilities.sendMessage &&
      session.lockState !== "busy" &&
      session.capabilities.steerTurn &&
      session.activeTurnId &&
      trailingPromptTurnId === session.activeTurnId
    ) {
      questionAction = {
        ...draft,
        queued: false,
        send: (answers) =>
          onSendMessage(
            serialize(answers),
            "steer",
            undefined,
            session.activeTurnId,
          ),
      };
    } else if (canSendCompletedCodexPrompt && token) {
      questionAction = {
        ...draft,
        queued: true,
        send: (answers) =>
          onSendMessage(serialize(answers), "externalReply", token),
      };
    } else if (canSendCompletedCodexPrompt) {
      questionAction = {
        ...draft,
        queued: false,
        send: (answers) => onSendMessage(serialize(answers), "start"),
      };
    } else {
      // Keep a non-sending action attached when an existing draft or overlap
      // is still in flight or delivery-unconfirmed (e.g. an idle async answer
      // transitioned the session to "running" before the HTTP response or
      // user-message echo arrived), so status/retry warnings remain visible.
      const prior = drafts.readRequest(
        session.id,
        trailingPromptRequestId,
        JSON.stringify(combinedTrailingPrompt.questions),
      );
      const hasUnresolved = Boolean(
        prior?.phase === "sending" ||
        prior?.phase === "cancelling" ||
        prior?.uncertain ||
        unresolvedOverlap,
      );
      if (
        hasUnresolved ||
        ((matchesLiveObservation || hasUnansweredCompletedCodexPrompt) &&
          (prior?.phase || prior?.error))
      ) {
        questionAction = draft;
      }
    }
  }
  const mergedTrailingPromptIds =
    trailingCodexPrompts.length > 1 &&
    (Boolean(questionAction) ||
      hasUnansweredCompletedCodexPrompt ||
      observedQuestionId === latestPrompt?.id)
      ? new Set(trailingCodexPrompts.slice(0, -1).map((b) => b.id))
      : undefined;
  const trailingReadOnlyHint =
    !questionAction &&
    latestPrompt &&
    !foregroundPendingInteractions.length &&
    (foregroundWaitingForQuestion ||
      (hasUnansweredCompletedCodexPrompt &&
        (session.lockState === "busy" ||
          Boolean(session.externalReplyBlockedReason))))
      ? (session.externalReplyBlockedReason ?? "Answer in the original client.")
      : undefined;
  const hostStatus = getSessionHostStatus(sessionOwner, globalConnectionState);
  const hostBlocked = Boolean(hostStatus);
  const canRename = Boolean(
    !isReadOnlySubagent &&
    onRenameSession &&
    session.capabilities.renameSession,
  );
  const canClickTitleToRename =
    canRename && !hostBlocked && finePointer && !narrowSheet;

  const startHeaderRename = () => {
    if (hostBlocked) return;
    renameEpochRef.current += 1;
    setEditingTitle(true);
    setTitleDraft(session.title);
    setTitleSaving(false);
    setTitleError(null);
  };

  const cancelHeaderRename = (restoreFocus = true) => {
    restoreFocusOnCloseRef.current = restoreFocus;
    renameEpochRef.current += 1;
    setEditingTitle(false);
    setTitleSaving(false);
    setTitleError(null);
  };

  const submitHeaderRename = async () => {
    if (
      titleSaving ||
      !onRenameSession ||
      !session.capabilities.renameSession
    ) {
      return;
    }
    const trimmed = normalizeSessionTitle(titleDraft);
    if (!trimmed) {
      setTitleError("Title cannot be empty");
      return;
    }
    if (trimmed.length > MAX_SESSION_TITLE_LENGTH) {
      setTitleError(
        `Title must be ${MAX_SESSION_TITLE_LENGTH} characters or fewer`,
      );
      return;
    }
    if (trimmed === session.title) {
      cancelHeaderRename(true);
      return;
    }
    const epoch = ++renameEpochRef.current;
    setTitleSaving(true);
    setTitleError(null);
    try {
      await onRenameSession(session.id, trimmed);
      if (mountedRef.current && renameEpochRef.current === epoch) {
        restoreFocusOnCloseRef.current = true;
        setEditingTitle(false);
      }
    } catch (err) {
      if (mountedRef.current && renameEpochRef.current === epoch) {
        setTitleError(
          err instanceof Error ? err.message : "Failed to rename session",
        );
      }
    } finally {
      if (mountedRef.current && renameEpochRef.current === epoch) {
        setTitleSaving(false);
      }
    }
  };

  const deleteState = getSessionDeleteActionState(
    session,
    sessionOwner,
    globalConnectionState,
  );
  const forkState = getSessionForkDisabledReason({
    sessionId: session.id,
    forking,
    forkDisabled,
    forkDisabledReason,
    hostBlocked,
  });
  const showPinInMenu = Boolean(
    !isReadOnlySubagent &&
    onTogglePin &&
    (isPinned || canPin || (hostBlocked && Boolean(sessionOwner))),
  );
  const openTurnsFromActionsSheet = () => {
    // Close the actions sheet first to avoid stacked showModal() dialogs, then
    // open TurnNavigator on the next frame with focus restoring to `…`.
    setActionsMenuOpen(false);
    const triggerEl = actionsTriggerRef.current;
    window.requestAnimationFrame(() => {
      turnNavigatorRef.current?.open(triggerEl);
    });
  };
  const hasSessionTaskSnapshot = Boolean(
    taskSnapshot && (isChildView || taskSnapshot.sessionId === session.id),
  );
  // Before the session's own `task_state` snapshot arrives, `summarizeHeaderTasks`
  // reads `session.activity` (kept fresh by the global session stream), so avoid
  // flickering `running` -> `unverified` while `connectionState` is initially
  // `"reconnecting"`. Once a cached `taskSnapshot` exists, require the session
  // stream itself to be connected to trust its runtime liveness.
  const runtimeActivityLive = hasSessionTaskSnapshot
    ? connectionState === "connected" && ownerReady && !hostBlocked
    : globalConnectionState === "connected" && ownerReady && !hostBlocked;
  const headerTasks = summarizeHeaderTasks(
    isChildView ? null : session,
    taskSnapshot,
    effectivePendingInteractions,
    runtimeActivityLive,
  );
  const hasAnyHeaderTasks =
    headerTasks.totalCount > 0 || headerTasks.childPendingCount > 0;
  const hasUnresolvedOrChildPending =
    headerTasks.activeCount > 0 ||
    headerTasks.unknownCount > 0 ||
    headerTasks.childPendingCount > 0;
  const hasActivityTrigger = Boolean(
    hasAnyHeaderTasks && (onToggleActivityDrawer || onOpenActivityDrawer),
  );
  const openActivityFromActionsMenu = () => {
    // Close the actions popover/sheet first to avoid stacked showModal()
    // dialogs on mobile, then open ActivityDrawer with focus restoring to `…`.
    setActionsMenuOpen(false);
    const triggerEl = actionsTriggerRef.current;
    const opener = onOpenActivityDrawer ?? onToggleActivityDrawer;
    window.requestAnimationFrame(() => {
      opener?.(triggerEl);
    });
  };
  const foldedTaskBadgeCount =
    headerTasks.totalCount > 0
      ? headerTasks.totalCount
      : headerTasks.childPendingCount;
  const compactTasksEntry = !hasActivityTrigger
    ? undefined
    : compactRequest
      ? {
          label: `Tasks (${foldedTaskBadgeCount})`,
          onOpen: openActivityFromActionsMenu,
        }
      : narrowSheet &&
          !hasUnresolvedOrChildPending &&
          headerTasks.finishedCount > 0
        ? {
            label: `Finished tasks (${headerTasks.finishedCount})`,
            onOpen: openActivityFromActionsMenu,
          }
        : undefined;
  const showHeaderActivityChip =
    hasActivityTrigger && !compactRequest && !compactTasksEntry;
  const headerActivityAriaLabel = (() => {
    const parts: string[] = [];
    if (headerTasks.activeCount > 0) {
      parts.push(`${headerTasks.activeCount} active`);
    }
    if (headerTasks.unknownCount > 0) {
      parts.push(`${headerTasks.unknownCount} unverified`);
    }
    if (headerTasks.childPendingCount > 0) {
      parts.push(
        `${headerTasks.childPendingCount} subagent ${headerTasks.childPendingCount === 1 ? "request" : "requests"} waiting`,
      );
    }
    if (parts.length === 0 && headerTasks.finishedCount > 0) {
      parts.push(`${headerTasks.finishedCount} finished`);
    }
    return `Session activity (${parts.join(", ")})`;
  })();
  const headerActivityBadgeCount =
    headerTasks.activeCount > 0
      ? headerTasks.activeCount
      : headerTasks.unknownCount > 0
        ? headerTasks.unknownCount
        : headerTasks.childPendingCount > 0
          ? headerTasks.childPendingCount
          : headerTasks.finishedCount;
  const handleToggleActivityChip = () => {
    const handler = onToggleActivityDrawer ?? onOpenActivityDrawer;
    handler?.(activityTriggerRef.current);
  };
  const headerMenuModel: SessionActionMenuModel = {
    session,
    ownerName: sessionOwner?.ownerName,
    hostStatus,
    canRename,
    renameDisabled: hostBlocked,
    onRename: canRename ? startHeaderRename : undefined,
    showPin: showPinInMenu,
    isPinned,
    pinDisabled: pinSaving || hostBlocked,
    onTogglePin: showPinInMenu ? () => onTogglePin?.(session) : undefined,
    canFork: Boolean(
      !isReadOnlySubagent && session.capabilities.forkSession && onForkSession,
    ),
    forkDisabled: forkState.disabled,
    forkDisabledReason: forkState.reason,
    onFork:
      !isReadOnlySubagent && session.capabilities.forkSession && onForkSession
        ? () => onForkSession(session)
        : undefined,
    deleteState: isReadOnlySubagent ? { visible: false } : deleteState,
    onDelete:
      !isReadOnlySubagent && deleteState.visible && onDeleteSession
        ? () => onDeleteSession(session)
        : undefined,
    compactTurns:
      compactRequest && hasTurns
        ? { onOpen: openTurnsFromActionsSheet }
        : undefined,
    compactTasks: compactTasksEntry,
    compactNextPending:
      compactRequest && onNextPending ? { onNext: onNextPending } : undefined,
  };
  const showHeaderMenu = hasAnySessionMenuAction(headerMenuModel);

  const closeActionsMenu = (restoreFocus = false) => {
    setActionsMenuOpen(false);
    if (restoreFocus) {
      actionsTriggerRef.current?.focus({ preventScroll: true });
    }
  };

  return (
    <main className="@container/session relative flex h-full min-w-0 flex-1 flex-col bg-white dark:bg-slate-950">
      <header className="flex min-h-14 shrink-0 flex-wrap items-center gap-1 p-1.5 pr-2 md:gap-x-2 md:py-2 md:pr-3 md:pl-6">
        {childView ? (
          <button
            type="button"
            data-modal-focus-fallback=""
            data-testid="child-transcript-back-mobile"
            onClick={childView.onPopChild}
            aria-label={`Back to ${
              childView.breadcrumbs.length > 1
                ? childView.breadcrumbs[childView.breadcrumbs.length - 2].label
                : childView.parentTitle
            }`}
            className="grid size-11 shrink-0 place-items-center rounded-lg text-slate-600 transition-colors hover:bg-slate-100 md:hidden dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <ArrowLeft className="size-4" strokeWidth={1.75} />
          </button>
        ) : (
          <button
            type="button"
            data-modal-focus-fallback=""
            onClick={onBackMobile}
            aria-label="Back to sessions"
            className="grid size-11 shrink-0 place-items-center rounded-lg text-slate-600 transition-colors hover:bg-slate-100 md:hidden dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <ArrowLeft className="size-4" strokeWidth={1.75} />
          </button>
        )}

        <div className="min-w-0 flex-1">
          {childView ? (
            <>
              <nav
                aria-label="Subagent breadcrumb"
                data-testid="child-transcript-breadcrumb"
                className="hidden min-w-0 items-center gap-1 text-[15px] leading-5 md:flex"
              >
                <button
                  type="button"
                  onClick={childView.onReturnToParent}
                  title={`Return to ${childView.parentTitle}`}
                  className="-ml-1.5 inline-flex max-w-[40%] min-w-0 items-center rounded-md px-1.5 py-0.5 text-left font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                >
                  <span className="truncate">{childView.parentTitle}</span>
                </button>
                {childView.breadcrumbs.slice(0, -1).map((crumb) => (
                  <Fragment key={crumb.depth}>
                    <ChevronRight
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-slate-400"
                    />
                    <button
                      type="button"
                      onClick={() => childView.onPopToDepth(crumb.depth)}
                      title={`Return to ${crumb.label}`}
                      className="inline-flex max-w-[30%] min-w-0 items-center rounded-md px-1.5 py-0.5 text-left font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                    >
                      <span className="truncate">{crumb.label}</span>
                    </button>
                  </Fragment>
                ))}
                <ChevronRight
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-slate-400"
                />
                <h2 className="min-w-0 flex-1 truncate font-semibold text-slate-900 dark:text-slate-100">
                  {childView.label}
                </h2>
              </nav>
              <div className="min-w-0 md:hidden">
                <button
                  type="button"
                  onClick={childView.onPopChild}
                  className="inline-flex max-w-full min-w-0 items-center gap-1 text-left text-[15px] leading-5 font-semibold text-slate-900 dark:text-slate-100"
                >
                  <span className="truncate">
                    {childView.breadcrumbs.length > 1
                      ? childView.breadcrumbs[childView.breadcrumbs.length - 2]
                          .label
                      : childView.parentTitle}
                  </span>
                </button>
              </div>
              <div className="mt-0.5 flex min-w-0 items-center gap-1.5 overflow-hidden text-xs leading-tight text-slate-500 dark:text-slate-400">
                <span className="inline-flex shrink-0 items-center gap-1 font-medium text-indigo-700 dark:text-indigo-300">
                  <Bot aria-hidden="true" className="size-3 shrink-0" />
                  <span className="md:hidden truncate max-w-40">
                    {childView.label}
                  </span>
                  <span className="hidden md:inline">Subagent</span>
                </span>
                {childView.detail && (
                  <>
                    <span aria-hidden="true" className="shrink-0 opacity-40">
                      ·
                    </span>
                    <span
                      title={childView.detail}
                      className="min-w-0 flex-1 truncate"
                    >
                      {childView.detail}
                    </span>
                  </>
                )}
              </div>
            </>
          ) : (
            <>
              {editingTitle ? (
                <div>
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      void submitHeaderRename();
                    }}
                    className="flex items-center gap-0.5 md:gap-1"
                  >
                    <input
                      ref={titleInputRef}
                      type="text"
                      value={titleDraft}
                      onChange={(e) => {
                        setTitleDraft(e.target.value);
                        if (titleError) {
                          setTitleError(null);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          e.preventDefault();
                          cancelHeaderRename(true);
                        }
                      }}
                      maxLength={MAX_SESSION_TITLE_LENGTH}
                      disabled={
                        titleSaving || !session.capabilities.renameSession
                      }
                      aria-label="Session title"
                      placeholder="Session title"
                      className="min-w-0 flex-1 rounded-md border border-indigo-300 bg-white px-2 py-0.5 text-sm font-semibold text-slate-900 outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 disabled:opacity-60 dark:border-indigo-500/60 dark:bg-slate-950 dark:text-slate-100"
                    />
                    <button
                      type="submit"
                      disabled={
                        titleSaving || !session.capabilities.renameSession
                      }
                      aria-label="Save title"
                      title="Save title"
                      className="grid size-9 shrink-0 place-items-center rounded-lg text-emerald-700 transition hover:bg-emerald-100 disabled:opacity-50 md:pointer-fine:size-8 dark:text-emerald-400 dark:hover:bg-emerald-950/60"
                    >
                      {titleSaving ? (
                        <Loader2 className="size-4 animate-spin" />
                      ) : (
                        <Check className="size-4" />
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => cancelHeaderRename(true)}
                      disabled={titleSaving}
                      aria-label="Cancel rename"
                      title="Cancel rename"
                      className="grid size-9 shrink-0 place-items-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 disabled:opacity-50 md:pointer-fine:size-8 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                    >
                      <X className="size-4" />
                    </button>
                  </form>
                  {titleError && (
                    <p
                      role="alert"
                      className="mt-0.5 text-xs text-red-600 dark:text-red-400"
                    >
                      {titleError}
                    </p>
                  )}
                </div>
              ) : (
                <div className="flex min-w-0 items-center text-[15px] leading-5 font-semibold text-slate-900 dark:text-slate-100">
                  <h2
                    className={
                      waitingForApproval || waitingForQuestion
                        ? "min-w-0 line-clamp-2 wrap-anywhere"
                        : "min-w-0 truncate"
                    }
                  >
                    {canClickTitleToRename ? (
                      <button
                        ref={renameTriggerRef}
                        type="button"
                        onClick={startHeaderRename}
                        title="Rename session"
                        aria-label={`Rename session: ${session.title}`}
                        className="-ml-1.5 inline-flex max-w-full min-w-0 items-center rounded-md px-1.5 py-0.5 text-left transition-colors hover:bg-slate-100 focus-visible:bg-slate-100 dark:hover:bg-slate-800/75 dark:focus-visible:bg-slate-800/75"
                      >
                        <span
                          className={
                            waitingForApproval || waitingForQuestion
                              ? "line-clamp-2 wrap-anywhere"
                              : "truncate"
                          }
                        >
                          {session.title}
                        </span>
                      </button>
                    ) : (
                      session.title
                    )}
                  </h2>
                </div>
              )}
              <div className="mt-0.5 flex min-w-0 items-center gap-1.5 overflow-hidden text-xs leading-tight text-slate-500 dark:text-slate-400">
                <span
                  title={sessionHint(session)}
                  className="max-w-32 shrink-0 truncate font-medium text-slate-600 dark:text-slate-300"
                >
                  {formatAgentSourceBadge(session.agentId, session.source)}
                </span>
                {hasRemoteEndpoints && (
                  <span
                    data-testid="transcript-endpoint-badge"
                    className={`max-w-[120px] truncate rounded-md border px-1.5 py-0.2 text-[10px] font-medium ${
                      isRemoteSession(session)
                        ? "border-sky-200/80 bg-sky-50 text-sky-800 dark:border-sky-800/60 dark:bg-sky-950/60 dark:text-sky-300"
                        : "border-slate-200 bg-slate-100 text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                    }`}
                  >
                    {isRemoteSession(session)
                      ? (session.endpointName ?? "Remote")
                      : "Local"}
                  </span>
                )}
                {session.cwd && (
                  <>
                    <span aria-hidden="true" className="shrink-0 opacity-40">
                      /
                    </span>
                    <span
                      title={session.cwd}
                      className="min-w-0 flex-1 truncate text-left font-mono [direction:rtl]"
                    >
                      <bdi dir="ltr">{shortWorkspacePath(session.cwd)}</bdi>
                    </span>
                  </>
                )}
              </div>
            </>
          )}
        </div>

        {compactRequest && showHeaderMenu && (
          <button
            ref={actionsTriggerRef}
            type="button"
            aria-label="Session actions"
            title="Session actions"
            aria-haspopup={menuMode === "sheet" ? "dialog" : "menu"}
            aria-expanded={actionsMenuOpen}
            data-testid="session-actions-button"
            onClick={() => setActionsMenuOpen((open) => !open)}
            className="podium-session-icon-action"
          >
            <Ellipsis className="size-4" strokeWidth={1.75} />
          </button>
        )}
        {/* Render TurnNavigator outside the collapsed compactRequest container so
            its native <dialog> can open cleanly when launched from the compact sheet. */}
        {compactRequest && hasTurns && (
          <TurnNavigator
            key={activeViewKey}
            prompts={prompts}
            current={currentPrompt}
            jump={jumpToPrompt}
            earlier={earlierTurns}
            hideTrigger
            navigatorRef={turnNavigatorRef}
            remember={() => {
              if (activeViewKey && !readingPositions?.has(activeViewKey))
                rememberPosition();
            }}
          />
        )}
        <div
          id="session-actions"
          className={`${compactRequest ? "hidden" : "flex"} shrink-0 flex-wrap items-center gap-0 md:gap-0.5 ${waitingForApproval || waitingForQuestion ? "@max-[36rem]/session:w-full" : "@max-[19rem]/session:w-full @max-[19rem]/session:justify-end"}`}
        >
          {!compactRequest && (waitingForApproval || waitingForQuestion) && (
            <span className="mr-auto inline-flex items-center gap-1 rounded-full bg-sky-50 px-2 py-1 text-[11px] font-medium leading-tight text-podium-status ring-1 ring-sky-200/80 @min-[36rem]/session:mr-1.5 dark:bg-indigo-400/10 dark:ring-indigo-400/30">
              <ShieldAlert className="podium-pending-icon size-3 shrink-0" />
              {waitingForApproval ? "Approval needed" : "Input needed"}
            </span>
          )}
          {!compactRequest && (
            <TurnNavigator
              key={activeViewKey}
              prompts={prompts}
              current={currentPrompt}
              jump={jumpToPrompt}
              earlier={earlierTurns}
              navigatorRef={turnNavigatorRef}
              remember={() => {
                if (activeViewKey && !readingPositions?.has(activeViewKey))
                  rememberPosition();
              }}
            />
          )}
          {showHeaderActivityChip && (
            <button
              ref={activityTriggerRef}
              type="button"
              data-testid="header-activity-chip"
              aria-label={headerActivityAriaLabel}
              title={headerActivityAriaLabel}
              aria-expanded={activityDrawerOpen}
              onClick={handleToggleActivityChip}
              className={
                !narrow
                  ? headerTasks.activeCount > 0
                    ? `inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium tabular-nums transition-colors ${
                        activityDrawerOpen
                          ? "border-emerald-300 bg-emerald-100 text-emerald-900 dark:border-emerald-700 dark:bg-emerald-900/60 dark:text-emerald-200"
                          : "border-emerald-200/90 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 dark:border-emerald-800/70 dark:bg-emerald-950/50 dark:text-emerald-300 dark:hover:bg-emerald-900/60"
                      }`
                    : headerTasks.unknownCount > 0
                      ? `inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium tabular-nums transition-colors ${
                          activityDrawerOpen
                            ? "border-amber-300 bg-amber-100 text-amber-900 dark:border-amber-700 dark:bg-amber-900/60 dark:text-amber-200"
                            : "border-amber-200/90 bg-amber-50 text-amber-900 hover:bg-amber-100 dark:border-amber-800/70 dark:bg-amber-950/50 dark:text-amber-300 dark:hover:bg-amber-900/60"
                        }`
                      : headerTasks.childPendingCount > 0
                        ? `inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium tabular-nums transition-colors ${
                            activityDrawerOpen
                              ? "border-sky-300 bg-sky-100 text-sky-900 dark:border-indigo-500/60 dark:bg-indigo-950/70 dark:text-indigo-200"
                              : "border-sky-200/90 bg-sky-50 text-podium-status hover:bg-sky-100 dark:border-indigo-400/30 dark:bg-indigo-400/10 dark:hover:bg-indigo-400/20"
                          }`
                        : `inline-flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-medium tabular-nums transition-colors ${
                            activityDrawerOpen
                              ? "bg-slate-200/80 text-slate-900 dark:bg-slate-800 dark:text-slate-100"
                              : "text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                          }`
                  : `relative inline-flex size-9 shrink-0 items-center justify-center rounded-lg transition-colors ${
                      activityDrawerOpen
                        ? "bg-indigo-100/80 text-indigo-700 dark:bg-indigo-950/70 dark:text-indigo-200"
                        : "text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                    }`
              }
            >
              {!narrow ? (
                headerTasks.activeCount > 0 ? (
                  <>
                    <span
                      aria-hidden="true"
                      className="size-1.5 rounded-full bg-emerald-600 motion-safe:animate-pulse dark:bg-emerald-400"
                    />
                    <span>
                      {formatCappedCount(headerTasks.activeCount)} active
                    </span>
                  </>
                ) : headerTasks.unknownCount > 0 ? (
                  <>
                    <HelpCircle
                      aria-hidden="true"
                      className="size-3.5 shrink-0"
                    />
                    <span>
                      {formatCappedCount(headerTasks.unknownCount)}? unverified
                    </span>
                  </>
                ) : headerTasks.childPendingCount > 0 ? (
                  <>
                    <ShieldAlert
                      aria-hidden="true"
                      className="podium-pending-icon size-3.5 shrink-0"
                    />
                    <span>
                      {formatCappedCount(headerTasks.childPendingCount)} waiting
                    </span>
                  </>
                ) : (
                  <>
                    <Activity
                      aria-hidden="true"
                      className="size-4 shrink-0"
                      strokeWidth={1.75}
                    />
                    <span>{formatCappedCount(headerActivityBadgeCount)}</span>
                  </>
                )
              ) : (
                <>
                  {headerTasks.activeCount === 0 &&
                  headerTasks.unknownCount > 0 ? (
                    <HelpCircle
                      aria-hidden="true"
                      className="size-4 text-amber-700 dark:text-amber-300"
                      strokeWidth={1.75}
                    />
                  ) : headerTasks.activeCount === 0 &&
                    headerTasks.childPendingCount > 0 ? (
                    <ShieldAlert
                      aria-hidden="true"
                      className="podium-pending-icon size-4"
                      strokeWidth={1.75}
                    />
                  ) : (
                    <Activity
                      aria-hidden="true"
                      className={`size-4 ${
                        headerTasks.activeCount > 0
                          ? "text-emerald-700 dark:text-emerald-300"
                          : ""
                      }`}
                      strokeWidth={1.75}
                    />
                  )}
                  <span
                    aria-hidden="true"
                    className={`absolute top-0.5 right-0.5 min-w-4 rounded-full px-1 text-center text-[10px] leading-4 font-semibold tabular-nums ${
                      headerTasks.activeCount > 0
                        ? "bg-emerald-600 text-white dark:bg-emerald-400 dark:text-slate-950"
                        : headerTasks.unknownCount > 0
                          ? "bg-amber-600 text-white dark:bg-amber-400 dark:text-slate-950"
                          : headerTasks.childPendingCount > 0
                            ? "bg-sky-600 text-white dark:bg-indigo-400 dark:text-slate-950"
                            : "bg-slate-600 text-white dark:bg-slate-300 dark:text-slate-950"
                    }`}
                  >
                    {formatCappedCount(headerActivityBadgeCount)}
                  </span>
                </>
              )}
            </button>
          )}
          {!compactRequest && onNextPending && (
            <button
              type="button"
              onClick={onNextPending}
              aria-label="Next pending request"
              title="Next pending request"
              className="podium-session-icon-action hover:bg-sky-50 dark:hover:bg-indigo-400/10"
            >
              <ListChecks className="podium-pending-icon size-4" />
            </button>
          )}
          {!compactRequest && showHeaderMenu && (
            <button
              ref={actionsTriggerRef}
              type="button"
              aria-label="Session actions"
              title="Session actions"
              aria-haspopup={menuMode === "sheet" ? "dialog" : "menu"}
              aria-expanded={actionsMenuOpen}
              data-testid="session-actions-button"
              onClick={() => setActionsMenuOpen((open) => !open)}
              className="podium-session-icon-action"
            >
              <Ellipsis className="size-4" strokeWidth={1.75} />
            </button>
          )}
        </div>
        {showHeaderMenu && (
          <SessionActionMenuSurface
            open={actionsMenuOpen}
            mode={menuMode}
            triggerElement={actionsTriggerRef.current}
            model={headerMenuModel}
            onClose={closeActionsMenu}
          />
        )}
      </header>

      {!questionAction &&
        !session.externalReplyContext &&
        session.observedRequestId &&
        !foregroundPendingInteractions.length &&
        (foregroundWaitingForQuestion || foregroundWaitingForApproval) && (
          <div
            role="status"
            className="px-4 py-1.5 text-center text-xs text-podium-status"
          >
            {foregroundWaitingForQuestion
              ? "Answer in the original client."
              : "Review this request in the original client."}
          </div>
        )}
      {timedOut && !(loading && emptyTranscript) && startupStatus}
      {(streamError || connectionNotice) && (
        <div
          role={streamError ? "alert" : "status"}
          data-testid={
            streamError
              ? "peer-stream-error-banner"
              : isReconnectingNotice
                ? "session-reconnecting-banner"
                : "session-offline-banner"
          }
          className={`flex items-center justify-between gap-2 border-b px-3 py-1.5 text-xs md:px-6 ${
            isReconnectingNotice
              ? "border-slate-200/80 bg-slate-100/90 text-podium-status dark:border-slate-700/80 dark:bg-slate-800/75"
              : "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/60 dark:text-amber-200"
          }`}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            {isReconnectingNotice ? (
              <Loader2
                aria-hidden="true"
                className="h-3.5 w-3.5 shrink-0 motion-safe:animate-spin text-slate-500 dark:text-slate-400"
              />
            ) : (
              <AlertCircle
                aria-hidden="true"
                className="h-3.5 w-3.5 shrink-0"
              />
            )}
            <span className="min-w-0 break-words">
              {streamError?.message ?? connectionNotice}
            </span>
          </div>
          {(streamError || isOfflineNotice) && onRetryStream && (
            <button
              type="button"
              onClick={onRetryStream}
              className="shrink-0 rounded-md border border-amber-300 bg-white px-2 py-0.5 text-xs font-medium text-amber-900 transition hover:bg-amber-100 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200 dark:hover:bg-amber-900/60"
            >
              Retry
            </button>
          )}
        </div>
      )}

      {forkError && (
        <div
          role="alert"
          data-testid="fork-error-banner"
          className="flex items-center justify-between gap-2 border-b border-red-200 bg-red-50 px-3 py-1.5 text-xs text-red-700 md:px-6 dark:border-red-900/60 dark:bg-red-950/60 dark:text-red-300"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 break-words">{forkError.message}</span>
            {forkError.sessionId && onSelectSession && (
              <button
                type="button"
                data-testid="open-uncertain-fork-button"
                onClick={() => {
                  const targetId = forkError.sessionId!;
                  onDismissForkError?.();
                  onSelectSession(targetId);
                }}
                className="ml-1 shrink-0 rounded-md border border-red-300 bg-white px-2 py-0.5 text-[11px] font-medium text-red-800 transition hover:bg-red-100 dark:border-red-700 dark:bg-red-950 dark:text-red-200 dark:hover:bg-red-900/70"
              >
                Open fork
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={() => onDismissForkError?.()}
            aria-label="Dismiss fork error"
            className="shrink-0 rounded p-0.5 hover:bg-red-100 dark:hover:bg-red-900/60"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          key={activeViewKey}
          ref={scrollRef}
          onScroll={onScroll}
          style={{
            overflowAnchor: "none",
            containerType: "size",
            scrollPaddingBottom: bottomDockHeight + 8,
          }}
          onFocusCapture={(event) => {
            const view = event.currentTarget;
            if (
              event.target === view ||
              !event.target.matches(":focus-visible")
            )
              return;
            const edge = view.getBoundingClientRect();
            const focused = event.target.getBoundingClientRect();
            const bottom = edge.bottom - bottomDockHeight - 6;
            if (focused.bottom > bottom)
              view.scrollTop += Math.min(
                focused.top - edge.top - 4,
                focused.bottom - bottom,
              );
          }}
          className="podium-transcript scrollbar-auto-hide flex-1 overflow-x-hidden overflow-y-auto px-3 pt-5 md:px-6"
        >
          {earlierTurns && (
            <div className="mb-3 flex justify-center">
              <button
                type="button"
                disabled={earlierTurns.state === "loading"}
                onClick={() => {
                  rememberPosition();
                  earlierTurns.load();
                }}
                className="min-h-11 rounded-full px-4 text-xs font-medium text-indigo-700 hover:bg-indigo-50 disabled:text-slate-500 disabled:hover:bg-transparent dark:text-indigo-300 dark:hover:bg-slate-800 dark:disabled:hover:bg-transparent"
              >
                {earlierTurns.state === "loading"
                  ? "Loading earlier messages…"
                  : earlierTurns.state === "error"
                    ? "Could not load earlier messages. Retry"
                    : "Load earlier messages"}
              </button>
            </div>
          )}
          <div
            ref={contentRef}
            onClickCapture={(event) => {
              if (!(event.target instanceof Element)) return;
              const toggle = event.target.closest("button[aria-expanded]");
              const step = toggle?.closest<HTMLElement>("[data-reading-step]");
              if (step && (step === toggle || step === toggle?.parentElement))
                pin(step);
            }}
            className="podium-transcript-stack mx-auto max-w-3xl space-y-4 pb-[var(--dock-space)]"
            style={
              { "--dock-space": `${bottomDockHeight + 24}px` } as CSSProperties
            }
          >
            {showOptimisticUserBubble && optimisticUserText && (
              <div
                data-testid="optimistic-user-bubble"
                className="flex justify-end"
              >
                <div className="min-w-0 max-w-[88%] rounded-2xl rounded-br-sm border border-indigo-100 bg-indigo-50/90 px-4 py-2.5 text-sm leading-relaxed wrap-anywhere whitespace-pre-wrap text-slate-900 md:max-w-[78%] dark:border-indigo-400/20 dark:bg-indigo-500/20 dark:text-slate-100">
                  {optimisticUserText}
                </div>
              </div>
            )}

            {loading && emptyTranscript ? (
              timedOut || startup === "retrying" ? (
                <div className="py-16">{startupStatus}</div>
              ) : (
                <div
                  role="status"
                  className="py-2 motion-safe:transition-opacity motion-safe:delay-100 motion-safe:starting:opacity-0"
                >
                  <span className="sr-only">Loading transcript...</span>
                  <div
                    aria-hidden="true"
                    className="space-y-3 motion-safe:animate-pulse"
                  >
                    <div className="mb-6 ml-auto h-9 w-2/5 rounded-2xl bg-indigo-100 dark:bg-indigo-950" />
                    <div className="h-7 w-44 max-w-full rounded-xl bg-slate-200/70 dark:bg-slate-800" />
                    <div className="h-3 w-5/6 rounded-full bg-slate-200/70 dark:bg-slate-800" />
                    <div className="h-3 w-2/3 rounded-full bg-slate-200/70 dark:bg-slate-800" />
                  </div>
                </div>
              )
            ) : emptyTranscript && !compactRequest ? (
              <div
                data-testid={
                  isRemotePeerOffline
                    ? "offline-empty-transcript"
                    : session.forkedFrom
                      ? "forked-empty-banner"
                      : undefined
                }
                className="py-16 text-center text-xs text-slate-500 dark:text-slate-400"
              >
                {isRemotePeerOffline
                  ? `${remotePeerLabel} is offline. Only the session list is cached offline — live messages will load when the machine reconnects.`
                  : session.forkedFrom
                    ? "Forked conversation ready — prior context is preserved in memory. Send a message below to continue."
                    : "Waiting for messages in this session..."}
              </div>
            ) : (
              blocks.map((block, index) => {
                if (
                  block.kind === "assistant_final" &&
                  mergedTrailingPromptIds?.has(block.id)
                ) {
                  return null;
                }
                const isLatestPrompt = block === (agyPrompt ?? latestPrompt);
                return (
                  <Fragment
                    key={
                      block.kind === "work_log"
                        ? activity.renderKey + block.key
                        : `${activeViewKey}-${block.kind}-${block.seq}-${block.id}`
                    }
                  >
                    {activity.headers.get(block)}
                    <TranscriptBlockView
                      block={activity.collapsed.get(block) ?? block}
                      hidden={
                        block.kind === "work_log" && activity.hidden.has(block)
                      }
                      rangeId={
                        block.kind === "work_log"
                          ? activity.rangeId(block)
                          : undefined
                      }
                      tools={activity.tools}
                      liveTool={liveTool}
                      deferGrouping={!replayComplete || !connected}
                      expandedGroups={
                        block.kind === "work_log"
                          ? activity.review.get(block)
                          : undefined
                      }
                      latestQuestion={isLatestPrompt}
                      questionAction={
                        isLatestPrompt ? questionAction : undefined
                      }
                      questionPromptOverride={
                        isLatestPrompt && mergedTrailingPromptIds
                          ? combinedTrailingPrompt
                          : undefined
                      }
                      questionReadOnlyHint={
                        isLatestPrompt ? trailingReadOnlyHint : undefined
                      }
                      reveal={
                        reveal &&
                        block.kind === "work_log" &&
                        block.steps.some((s) => s.seq === reveal.seq)
                          ? reveal
                          : undefined
                      }
                      jumpCallSeq={
                        activeJumpCall &&
                        block.kind === "work_log" &&
                        block.steps.some((s) => s.seq === activeJumpCall.seq)
                          ? activeJumpCall.seq
                          : undefined
                      }
                      loadedToolCallIds={loadedToolCallIds}
                      loadedToolCallSeqs={loadedToolCallSeqs}
                      noticeBackLinkCallId={
                        block.kind === "agent_notice"
                          ? noticeBackLinks.get(block.seq)
                          : undefined
                      }
                      now={todayDate}
                      resolvedTheme={resolvedTheme}
                      taskLookup={taskLookup}
                      elapsedNowMs={elapsedNowMs}
                      onJumpToCall={handleJumpToCall}
                      onOpenTaskTranscript={
                        onOpenTaskTranscript
                          ? (target) => {
                              rememberPosition();
                              onOpenTaskTranscript(target);
                            }
                          : undefined
                      }
                      isStreaming={
                        effectiveStatus === "running" &&
                        !foregroundWaitingForApproval &&
                        !foregroundWaitingForQuestion &&
                        index === lastContentBlockIndex
                      }
                    />
                    {summaries.has(block) && (
                      <TurnFiles
                        changes={summaries.get(block)!}
                        remember={() => {
                          if (
                            activeViewKey &&
                            !readingPositions?.has(activeViewKey)
                          )
                            rememberPosition();
                        }}
                        reveal={(link) => {
                          activity.reveal(link.seq);
                          if (activeViewKey) {
                            setDestination({ sessionId: activeViewKey, link });
                          }
                        }}
                      />
                    )}
                  </Fragment>
                );
              })
            )}
            {working && (
              <div
                role="status"
                data-working-row={liveTool ? undefined : ""}
                className={
                  liveTool
                    ? "sr-only"
                    : "podium-activity-label flex items-center"
                }
              >
                {liveTool ? (
                  "Working"
                ) : (
                  <ActivityText live>Working…</ActivityText>
                )}
              </div>
            )}

            {!isChildView && awaitingEcho && (
              <UserMessageBubble
                text={preview.text}
                sending={!!outgoing?.pending}
              />
            )}

            {!isChildView && inlineApproval && (
              <div ref={setApprovalHost} className="empty:hidden" />
            )}
            {!isChildView &&
              session.status === "error" &&
              session.lastError &&
              (!errorInTranscript || optimisticUserText) && (
                <div
                  role="alert"
                  data-testid="session-last-error-banner"
                  className="flex flex-wrap items-start justify-between gap-2 rounded-xl border border-red-200 bg-red-50/95 px-3.5 py-2.5 text-xs text-red-800 dark:border-red-900/60 dark:bg-red-950/60 dark:text-red-200"
                >
                  <div className="flex min-w-0 flex-1 items-start gap-2">
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
                    <span className="min-w-0 flex-1 break-words">
                      {session.lastError}
                    </span>
                  </div>
                  {optimisticUserText && onRestoreOptimisticToDraft && (
                    <button
                      type="button"
                      onClick={onRestoreOptimisticToDraft}
                      className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-red-300 bg-white px-2.5 py-1 text-xs font-medium text-red-700 transition hover:bg-red-50 dark:border-red-800 dark:bg-red-950 dark:text-red-200 dark:hover:bg-red-900/60"
                    >
                      <RotateCcw className="h-3 w-3" />
                      <span>Restore to draft</span>
                    </button>
                  )}
                </div>
              )}
          </div>
        </div>

        <div
          role="status"
          aria-live="polite"
          data-testid="live-turn-error-announcer"
          className="sr-only"
        >
          {liveErrorAnnouncement && (
            <span key={liveErrorAnnouncement.seq}>
              {liveErrorAnnouncement.text}
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={jumpToLatest}
          aria-label="Scroll to latest"
          title="Scroll to latest"
          aria-hidden={!showJumpButton}
          tabIndex={showJumpButton ? 0 : -1}
          style={{ bottom: `${Math.max(bottomDockHeight - 8, 12)}px` }}
          className={`absolute left-1/2 z-20 flex h-8 w-8 -translate-x-1/2 items-center justify-center rounded-full border border-slate-300/70 bg-white/35 text-slate-700 shadow-xs backdrop-blur-[2px] transition-all duration-200 hover:bg-white/65 hover:text-slate-900 dark:border-slate-600/65 dark:bg-slate-900/35 dark:text-slate-200 dark:shadow-sm dark:shadow-black/25 dark:hover:bg-slate-800/65 dark:hover:text-white ${
            showJumpButton
              ? "pointer-events-auto translate-y-0 opacity-100"
              : "pointer-events-none translate-y-1 opacity-0"
          }`}
        >
          <ArrowDown className="h-4 w-4" />
        </button>

        <div
          ref={bottomDockRef}
          className={
            compactRequest
              ? "pointer-events-none absolute inset-x-0 bottom-0 z-10 flex max-h-full flex-col border-t border-slate-200 bg-white pb-1 dark:border-slate-800 dark:bg-slate-900"
              : "pointer-events-none absolute inset-x-0 bottom-0 z-10 flex max-lg:max-h-full flex-col bg-gradient-to-t from-white via-white/90 via-55% to-transparent pt-4 max-lg:landscape:pt-0 dark:from-slate-950 dark:via-slate-950/90"
          }
        >
          {isReadOnlySubagent ? (
            <div
              data-testid="subagent-readonly-footer"
              className="pointer-events-auto mx-auto mb-3 flex max-w-3xl items-center justify-center gap-2 rounded-full border border-slate-200/90 bg-white/95 px-3.5 py-1.5 text-xs text-slate-600 shadow-xs backdrop-blur-xs dark:border-slate-800 dark:bg-slate-900/95 dark:text-slate-300"
            >
              <span>Read-only subagent transcript</span>
              {childView && (
                <>
                  <span aria-hidden="true" className="opacity-40">
                    ·
                  </span>
                  <button
                    type="button"
                    data-testid="return-to-parent-button"
                    onClick={childView.onReturnToParent}
                    className="font-medium text-indigo-700 hover:underline dark:text-indigo-300"
                  >
                    Return to parent
                  </button>
                </>
              )}
            </div>
          ) : (
            <>
              {pendingInteractions.length > 0 && !requestsReady && (
                <p
                  role="status"
                  className="mx-auto px-3 py-2 text-xs text-podium-status"
                >
                  Checking the pending request…
                </p>
              )}
              {requestsReady && pendingInteractions.length > 0 && (
                <InteractionTray
                  key={`requests:${session.id}`}
                  hasComposerStop={session.capabilities.interruptTurn}
                  inlineApproval={
                    inlineApproval
                      ? approvalHost && {
                          host: approvalHost,
                          targetRef: setApprovalTarget,
                          visible: approvalVisible,
                          isVisible: isApprovalVisible,
                          reveal: revealApproval,
                        }
                      : undefined
                  }
                  onSelect={onPendingSelect}
                  interactions={pendingInteractions}
                  drafts={drafts}
                  target={
                    pendingTarget?.sessionId === session.id
                      ? pendingTarget
                      : undefined
                  }
                  onRespond={onRespondInteraction}
                  onOpenOrigin={onOpenInteractionOrigin}
                />
              )}

              {!compactRequest &&
                sessionQueue &&
                onUpdateQueueItem &&
                onDeleteQueueItem &&
                onReorderQueueItems &&
                onResumeQueue &&
                onClearQueue && (
                  <SessionQueueTray
                    queue={sessionQueue}
                    disabled={
                      !ownerReady ||
                      globalConnectionState !== "connected" ||
                      connectionState !== "connected"
                    }
                    onUpdateItem={onUpdateQueueItem}
                    onDeleteItem={onDeleteQueueItem}
                    onReorderItems={onReorderQueueItems}
                    onResumeQueue={onResumeQueue}
                    onClearQueue={onClearQueue}
                    onFocusComposer={focusComposerInput}
                  />
                )}

              <Composer
                key={session.id}
                lastEventSeq={events.at(-1)?.seq ?? 0}
                onRefreshLiveSession={onRefreshLiveSession}
                awaitingEcho={awaitingEcho}
                session={session}
                queue={sessionQueue}
                configOptions={configOptions}
                configOptionsLoading={
                  configOptionsLoading && !foregroundPendingInteractions.length
                }
                compactRequest={compactRequest}
                hasPendingInteractions={
                  foregroundPendingInteractions.length > 0
                }
                podiumSettings={podiumSettings}
                globalConnectionState={globalConnectionState}
                replyDrafts={drafts}
                ownerReady={ownerReady}
                deliveryReady={deliveryReady}
                streamConnected={connectionState === "connected"}
                replayComplete={replayComplete}
                onRetryReply={onRetryReply}
                onRefreshSession={onRefreshSession}
                onSendMessage={(text, mode, ...args) => {
                  if (mode === "externalReply" && session.agentId === "codex")
                    jumpToLatest();
                  return onSendMessage(text, mode, ...args);
                }}
                onEnqueueMessage={onEnqueueMessage}
                onUpdateSessionConfig={onUpdateSessionConfig}
                onInterruptTurn={onInterruptTurn}
                onToggleAwayMode={onToggleAwayMode}
                onOpenRemoteApprovalModal={onOpenRemoteApprovalModal}
              />
            </>
          )}
        </div>
      </div>
    </main>
  );
}
