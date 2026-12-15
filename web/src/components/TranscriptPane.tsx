import {
  AlertCircle,
  ArrowDown,
  ArrowLeft,
  Check,
  GitFork,
  Loader2,
  RotateCcw,
  ShieldAlert,
  SquarePen,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { formatAgentSourceBadge } from "../agentMeta";
import { ApiError } from "../api";
import type { ResolvedTheme } from "../theme";
import {
  type ConnectionState,
  type InteractionReply,
  MAX_SESSION_TITLE_LENGTH,
  type PendingInteraction,
  type PodiumSettings,
  type SendMessageMode,
  type SessionConfigOptions,
  type UnifiedEvent,
  type UnifiedSession,
  type UpdateSessionConfigInput,
  isRemoteSession,
  normalizeSessionTitle,
} from "../types";
import { BrandIcon } from "./BrandIcon";
import { Composer } from "./Composer";
import { InteractionCard } from "./InteractionCard";
import { formatEffortDisplay } from "./SessionConfigToolbar";
import { TranscriptBlockView, buildTranscriptBlocks } from "./TranscriptItem";

interface TranscriptPaneProps {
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
  onForkSession?: (sessionId: string, carryDraft?: string) => Promise<void>;
  onComposerDraftChange?: (sessionId: string, draft: string) => void;
  onSelectSession?: (sessionId: string) => void;
  initialComposerDraft?: string;
  onInitialComposerDraftConsumed?: () => void;
  onRenameSession?: (
    sessionId: string,
    title: string,
  ) => Promise<UnifiedSession>;
  onUpdateSessionConfig?: (
    sessionId: string,
    patch: UpdateSessionConfigInput,
  ) => Promise<UnifiedSession>;
  onRefreshSession: () => Promise<UnifiedSession | undefined>;
  onSendMessage: (
    text: string,
    mode?: SendMessageMode,
    token?: string,
  ) => Promise<void>;
  onInterruptTurn: () => Promise<void>;
  onRespondInteraction: (
    requestId: string,
    reply: InteractionReply,
  ) => Promise<void>;
  onToggleAwayMode: (awayMode: boolean) => Promise<void>;
  onOpenRemoteApprovalModal: () => void;
}

const NEAR_BOTTOM_THRESHOLD_PX = 96;
const DEFAULT_BOTTOM_DOCK_HEIGHT_PX = 104;
const SCROLL_STOP_DELAY_MS = 180;
const JUMP_BUTTON_AUTO_HIDE_MS = 3000;

function controlModeLabel(session: UnifiedSession): string {
  if (session.capabilities.replyToExternalSession && session.externalReplyToken)
    return "External · reply available";
  if (session.controlMode === "attached") {
    return "Attached";
  }
  if (session.lockState === "busy") {
    return "Busy · live watch";
  }
  if (session.controlMode === "managed") {
    return "Managed";
  }
  return session.capabilities.sendMessage
    ? "Live watch · interactive"
    : "Read-only live watch";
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
  forking = false,
  forkDisabled = false,
  onForkSession,
  onComposerDraftChange,
  onSelectSession,
  initialComposerDraft,
  onInitialComposerDraftConsumed,
  onRenameSession,
  onUpdateSessionConfig,
  onRefreshSession,
  onSendMessage,
  onInterruptTurn,
  onRespondInteraction,
  onToggleAwayMode,
  onOpenRemoteApprovalModal,
}: TranscriptPaneProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const bottomDockRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);
  const scrollStopTimerRef = useRef<number | undefined>(undefined);
  const hideJumpTimerRef = useRef<number | undefined>(undefined);
  const jumpButtonHoveredRef = useRef(false);
  const jumpButtonFocusedRef = useRef(false);
  const [showJumpButton, setShowJumpButton] = useState(false);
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
  const [forkError, setForkError] = useState<{
    message: string;
    sessionId?: string;
  } | null>(null);
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const renameTriggerRef = useRef<HTMLButtonElement | null>(null);
  const restoreFocusOnCloseRef = useRef(false);
  const renameEpochRef = useRef(0);
  const forkEpochRef = useRef(0);
  const composerDraftRef = useRef<{ sessionId: string; text: string } | null>(
    null,
  );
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
        renameTriggerRef.current?.focus();
      }
      return;
    }
    const input = titleInputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, [editingTitle]);

  useEffect(() => {
    restoreFocusOnCloseRef.current = false;
    renameEpochRef.current += 1;
    forkEpochRef.current += 1;
    if (!session?.id || composerDraftRef.current?.sessionId !== session.id) {
      composerDraftRef.current = session?.id
        ? { sessionId: session.id, text: "" }
        : null;
    }
    setEditingTitle(false);
    setTitleSaving(false);
    setTitleError(null);
    setForkError(null);
  }, [session?.id]);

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

  const isSessionActive =
    session?.status === "running" ||
    session?.status === "waiting_approval" ||
    session?.status === "waiting_question";

  const blocks = useMemo(() => {
    void localTimeZone;
    return buildTranscriptBlocks(events, isSessionActive);
  }, [events, isSessionActive, localTimeZone]);

  const clearJumpTimers = useCallback(() => {
    if (scrollStopTimerRef.current !== undefined) {
      window.clearTimeout(scrollStopTimerRef.current);
      scrollStopTimerRef.current = undefined;
    }
    if (hideJumpTimerRef.current !== undefined) {
      window.clearTimeout(hideJumpTimerRef.current);
      hideJumpTimerRef.current = undefined;
    }
  }, []);

  const scheduleAutoHideJumpButton = useCallback(() => {
    if (hideJumpTimerRef.current !== undefined) {
      window.clearTimeout(hideJumpTimerRef.current);
    }
    hideJumpTimerRef.current = window.setTimeout(() => {
      hideJumpTimerRef.current = undefined;
      if (!jumpButtonHoveredRef.current && !jumpButtonFocusedRef.current) {
        setShowJumpButton(false);
      }
    }, JUMP_BUTTON_AUTO_HIDE_MS);
  }, []);

  const scrollToBottom = useCallback(
    (behavior: ScrollBehavior = "auto") => {
      const el = scrollRef.current;
      if (!el) {
        return;
      }
      clearJumpTimers();
      jumpButtonHoveredRef.current = false;
      jumpButtonFocusedRef.current = false;
      el.scrollTo({ top: el.scrollHeight, behavior });
      pinnedRef.current = true;
      setShowJumpButton(false);
    },
    [clearJumpTimers],
  );

  // Reset auto-scroll and timers when switching sessions or unmounting.
  useEffect(() => {
    clearJumpTimers();
    jumpButtonHoveredRef.current = false;
    jumpButtonFocusedRef.current = false;
    pinnedRef.current = true;
    setShowJumpButton(false);
    return clearJumpTimers;
  }, [session?.id, clearJumpTimers]);

  // Track floating composer/interaction dock height so scroll clearance and
  // the centered scroll-to-latest button sit cleanly right above the composer.
  useEffect(() => {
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
  }, [session?.id]);

  const hasPersistedUserMessage = useMemo(
    () => events.some((e) => e.type === "user_message"),
    [events],
  );
  const showOptimisticUserBubble = Boolean(
    optimisticUserText &&
    !hasPersistedUserMessage &&
    !(session?.status === "error" && session.lastError),
  );

  // Auto-scroll when new events, pending interactions, or dock height change while pinned.
  useEffect(() => {
    if (pinnedRef.current) {
      scrollToBottom("auto");
    }
  }, [
    events.length,
    showOptimisticUserBubble,
    pendingInteractions.length,
    bottomDockHeight,
    scrollToBottom,
  ]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) {
      return;
    }
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom <= NEAR_BOTTOM_THRESHOLD_PX;
    pinnedRef.current = nearBottom;

    clearJumpTimers();
    if (nearBottom) {
      setShowJumpButton(false);
      return;
    }

    scrollStopTimerRef.current = window.setTimeout(() => {
      scrollStopTimerRef.current = undefined;
      if (pinnedRef.current) {
        return;
      }
      setShowJumpButton(true);
      scheduleAutoHideJumpButton();
    }, SCROLL_STOP_DELAY_MS);
  };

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
          sidebar. Messages, reasoning, and tool executions stream
          automatically.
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

  const waitingForApproval =
    session.status === "waiting_approval" ||
    pendingInteractions.some((p) => p.kind !== "user_input");
  const waitingForQuestion =
    !waitingForApproval &&
    (session.status === "waiting_question" || pendingInteractions.length > 0);
  const canRename = Boolean(
    onRenameSession && session.capabilities.renameSession,
  );

  const startHeaderRename = () => {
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

  const headerModelValue =
    session.config?.model ?? configOptions?.current?.model;
  const headerEffortValue =
    session.config?.effort ?? configOptions?.current?.effort;
  const headerModelLabel = headerModelValue
    ? (configOptions?.models.find((m) => m.value === headerModelValue)?.label ??
      headerModelValue)
    : undefined;
  const headerEffortLabel = headerEffortValue
    ? formatEffortDisplay(headerEffortValue)
    : undefined;

  return (
    <main className="relative flex h-full min-w-0 flex-1 flex-col bg-slate-50/70 dark:bg-slate-950">
      <header className="flex min-h-14 shrink-0 items-center gap-2.5 border-b border-slate-200/80 bg-white/90 px-3 py-2 backdrop-blur-sm md:px-5 dark:border-slate-800/80 dark:bg-slate-900/90">
        <button
          type="button"
          data-modal-focus-fallback=""
          onClick={onBackMobile}
          aria-label="Back to sessions"
          className="rounded-lg p-1.5 text-slate-600 transition hover:bg-slate-100 md:hidden dark:text-slate-300 dark:hover:bg-slate-800"
        >
          <ArrowLeft className="h-5 w-5" />
        </button>

        <div className="min-w-0 flex-1">
          {editingTitle ? (
            <div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void submitHeaderRename();
                }}
                className="flex items-center gap-1"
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
                  disabled={titleSaving || !session.capabilities.renameSession}
                  aria-label="Session title"
                  placeholder="Session title"
                  className="min-w-0 flex-1 rounded-md border border-indigo-300 bg-white px-2 py-0.5 text-sm font-semibold text-slate-900 outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 disabled:opacity-60 dark:border-indigo-500/60 dark:bg-slate-950 dark:text-slate-100"
                />
                <button
                  type="submit"
                  disabled={titleSaving || !session.capabilities.renameSession}
                  aria-label="Save title"
                  title="Save title"
                  className="shrink-0 rounded-md p-1 text-emerald-700 transition hover:bg-emerald-100 disabled:opacity-50 dark:text-emerald-400 dark:hover:bg-emerald-950/60"
                >
                  {titleSaving ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Check className="h-3.5 w-3.5" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => cancelHeaderRename(true)}
                  disabled={titleSaving}
                  aria-label="Cancel rename"
                  title="Cancel rename"
                  className="shrink-0 rounded-md p-1 text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 disabled:opacity-50 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </form>
              {titleError && (
                <p
                  role="alert"
                  className="mt-0.5 text-[11px] text-red-600 dark:text-red-400"
                >
                  {titleError}
                </p>
              )}
            </div>
          ) : (
            <div className="flex min-w-0 items-center gap-1.5">
              {canRename ? (
                <button
                  ref={renameTriggerRef}
                  type="button"
                  onClick={startHeaderRename}
                  aria-label={`Rename session: ${session.title}`}
                  title="Rename session"
                  className="-ml-1.5 inline-flex min-w-0 items-center rounded-md px-1.5 py-0.5 text-left transition-colors hover:bg-slate-100 focus-visible:bg-slate-100 dark:hover:bg-slate-800/75 dark:focus-visible:bg-slate-800/75"
                >
                  <h2 className="truncate text-sm font-semibold leading-tight tracking-tight text-slate-900 dark:text-slate-100">
                    {session.title}
                  </h2>
                </button>
              ) : (
                <h2 className="truncate text-sm font-semibold leading-tight tracking-tight text-slate-900 dark:text-slate-100">
                  {session.title}
                </h2>
              )}
              {waitingForApproval ? (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-medium leading-none text-amber-800 ring-1 ring-amber-200/80 dark:bg-amber-950/60 dark:text-amber-300 dark:ring-amber-800/60">
                  <ShieldAlert className="h-3 w-3" />
                  Approval needed
                </span>
              ) : waitingForQuestion ? (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-medium leading-none text-amber-800 ring-1 ring-amber-200/80 dark:bg-amber-950/60 dark:text-amber-300 dark:ring-amber-800/60">
                  <ShieldAlert className="h-3 w-3" />
                  Input needed
                </span>
              ) : session.status === "running" ? (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-medium leading-none text-emerald-700 ring-1 ring-emerald-200/70 dark:bg-emerald-950/60 dark:text-emerald-300 dark:ring-emerald-800/60">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  Running
                </span>
              ) : null}
            </div>
          )}
          <div className="mt-0.5 flex min-w-0 items-center gap-1.5 overflow-hidden text-[11px] leading-tight text-slate-500 dark:text-slate-400">
            <span className="shrink-0 font-medium uppercase tracking-wide text-slate-600 dark:text-slate-300">
              {formatAgentSourceBadge(session.agentId, session.source)}
            </span>
            {hasRemoteEndpoints && (
              <span
                data-testid="transcript-endpoint-badge"
                className={`max-w-[120px] shrink-0 truncate rounded-md border px-1.5 py-0.2 text-[10px] font-medium ${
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
                  className="min-w-0 truncate font-mono"
                >
                  {shortWorkspacePath(session.cwd)}
                </span>
              </>
            )}
            <span
              aria-hidden="true"
              className="hidden shrink-0 opacity-40 sm:inline"
            >
              ·
            </span>
            <span className="hidden shrink-0 text-[11px] text-slate-500 sm:inline dark:text-slate-400">
              {controlModeLabel(session)}
            </span>
            {(headerModelLabel || headerEffortLabel) && (
              <>
                <span aria-hidden="true" className="shrink-0 opacity-40">
                  ·
                </span>
                <span
                  data-testid="header-config-summary"
                  title={[
                    headerModelValue ? `Model: ${headerModelValue}` : undefined,
                    headerEffortLabel
                      ? `Effort: ${headerEffortLabel}`
                      : undefined,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  className="inline-flex max-w-[140px] shrink-0 truncate rounded-md bg-slate-100 px-1.5 py-0.2 text-[10px] font-medium text-slate-600 sm:max-w-[220px] dark:bg-slate-800/80 dark:text-slate-300"
                >
                  {[headerModelLabel, headerEffortLabel]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {session.capabilities.forkSession && onForkSession && (
            <button
              type="button"
              disabled={forking || forkDisabled}
              onClick={() => {
                const startForkEpoch = forkEpochRef.current;
                setForkError(null);
                const activeDraft =
                  composerDraftRef.current?.sessionId === session.id
                    ? composerDraftRef.current.text
                    : "";
                const carryDraft = activeDraft.trim() ? activeDraft : undefined;
                void onForkSession(session.id, carryDraft).catch((err) => {
                  if (
                    mountedRef.current &&
                    forkEpochRef.current === startForkEpoch
                  ) {
                    setForkError({
                      message:
                        err instanceof Error
                          ? err.message
                          : "Failed to fork session",
                      sessionId:
                        err instanceof ApiError ? err.sessionId : undefined,
                    });
                  }
                });
              }}
              aria-label="Fork session"
              title="Fork conversation into a new independent session"
              data-testid="fork-session-button"
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center gap-1 rounded-full border border-slate-200/90 bg-white text-xs font-medium text-slate-700 transition hover:border-indigo-300 hover:bg-indigo-50/70 hover:text-indigo-700 disabled:opacity-50 sm:h-7 sm:w-auto sm:px-2.5 dark:border-slate-700/80 dark:bg-slate-800/70 dark:text-slate-200 dark:hover:border-indigo-500/60 dark:hover:bg-indigo-950/60 dark:hover:text-indigo-200"
            >
              {forking ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <GitFork className="h-3.5 w-3.5" />
              )}
              <span className="hidden sm:inline">Fork</span>
            </button>
          )}

          <div
            className="hidden shrink-0 items-center gap-1.5 rounded-full border border-slate-200/90 bg-slate-50/70 px-2.5 py-1 text-[11px] font-medium text-slate-600 sm:flex dark:border-slate-700/80 dark:bg-slate-800/60 dark:text-slate-300"
            title="SSE connection status"
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                connectionState === "connected"
                  ? "bg-emerald-500"
                  : connectionState === "reconnecting"
                    ? "motion-safe:animate-pulse bg-amber-500"
                    : "bg-slate-400"
              }`}
            />
            {connectionState === "connected"
              ? "Connected"
              : connectionState === "reconnecting"
                ? "Reconnecting..."
                : "Offline"}
          </div>
        </div>
      </header>

      {streamError && (
        <div
          role="alert"
          data-testid="peer-stream-error-banner"
          className="flex items-center justify-between gap-2 border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-xs text-amber-900 md:px-6 dark:border-amber-900/60 dark:bg-amber-950/60 dark:text-amber-200"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 break-words">{streamError.message}</span>
          </div>
          {onRetryStream && (
            <button
              type="button"
              onClick={onRetryStream}
              className="shrink-0 rounded-md border border-amber-300 bg-white px-2 py-0.5 text-[11px] font-medium text-amber-900 transition hover:bg-amber-100 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200 dark:hover:bg-amber-900/60"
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
                  setForkError(null);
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
            onClick={() => setForkError(null)}
            aria-label="Dismiss fork error"
            className="shrink-0 rounded p-0.5 hover:bg-red-100 dark:hover:bg-red-900/60"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="flex-1 overflow-x-hidden overflow-y-auto px-3 pt-5 md:px-6"
        >
          <div
            className="mx-auto max-w-3xl space-y-5"
            style={{ paddingBottom: `${bottomDockHeight + 24}px` }}
          >
            {showOptimisticUserBubble && optimisticUserText && (
              <div
                data-testid="optimistic-user-bubble"
                className="flex justify-end"
              >
                <div className="min-w-0 max-w-[85%] rounded-2xl bg-indigo-600 px-4 py-2.5 text-sm leading-relaxed wrap-anywhere whitespace-pre-wrap text-white shadow-xs dark:bg-indigo-500">
                  {optimisticUserText}
                </div>
              </div>
            )}

            {loading && blocks.length === 0 && !showOptimisticUserBubble ? (
              <div className="flex items-center justify-center gap-2 py-16 text-xs text-slate-500 dark:text-slate-400">
                <Loader2 className="h-4 w-4 animate-spin" />
                Loading transcript...
              </div>
            ) : blocks.length === 0 && !showOptimisticUserBubble ? (
              <div
                data-testid={
                  session.forkedFrom ? "forked-empty-banner" : undefined
                }
                className="py-16 text-center text-xs text-slate-500 dark:text-slate-400"
              >
                {session.forkedFrom
                  ? "Forked conversation ready — prior context is preserved in memory. Send a message below to continue."
                  : "Waiting for messages in this session..."}
              </div>
            ) : (
              blocks.map((block, index) => (
                <TranscriptBlockView
                  key={
                    block.kind === "work_log"
                      ? block.key
                      : `${block.kind}-${block.seq}`
                  }
                  block={block}
                  now={todayDate}
                  resolvedTheme={resolvedTheme}
                  isStreaming={
                    session.status === "running" && index === blocks.length - 1
                  }
                />
              ))
            )}

            {session.status === "error" && session.lastError && (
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
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-red-300 bg-white px-2.5 py-1 text-[11px] font-medium text-red-700 transition hover:bg-red-50 dark:border-red-800 dark:bg-red-950 dark:text-red-200 dark:hover:bg-red-900/60"
                  >
                    <RotateCcw className="h-3 w-3" />
                    <span>Restore to draft</span>
                  </button>
                )}
              </div>
            )}
          </div>
        </div>

        <button
          type="button"
          onClick={() => scrollToBottom("smooth")}
          onMouseEnter={() => {
            jumpButtonHoveredRef.current = true;
            if (hideJumpTimerRef.current !== undefined) {
              window.clearTimeout(hideJumpTimerRef.current);
              hideJumpTimerRef.current = undefined;
            }
          }}
          onMouseLeave={() => {
            jumpButtonHoveredRef.current = false;
            if (showJumpButton && !jumpButtonFocusedRef.current) {
              scheduleAutoHideJumpButton();
            }
          }}
          onFocus={() => {
            jumpButtonFocusedRef.current = true;
            if (hideJumpTimerRef.current !== undefined) {
              window.clearTimeout(hideJumpTimerRef.current);
              hideJumpTimerRef.current = undefined;
            }
          }}
          onBlur={() => {
            jumpButtonFocusedRef.current = false;
            if (showJumpButton && !jumpButtonHoveredRef.current) {
              scheduleAutoHideJumpButton();
            }
          }}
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
          className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex flex-col bg-gradient-to-t from-slate-50/95 via-slate-50/65 via-55% to-transparent pt-4 dark:from-slate-950/95 dark:via-slate-950/65 dark:via-55% dark:to-transparent"
        >
          {pendingInteractions.length > 0 && (
            <div className="pointer-events-auto max-h-[45vh] overflow-y-auto px-3 pb-2 md:px-6">
              <div className="mx-auto max-w-3xl space-y-2">
                {pendingInteractions.map((interaction) => (
                  <InteractionCard
                    key={interaction.requestId}
                    interaction={interaction}
                    onRespond={onRespondInteraction}
                  />
                ))}
              </div>
            </div>
          )}

          <Composer
            key={session.id}
            session={session}
            configOptions={configOptions}
            configOptionsLoading={configOptionsLoading}
            hasPendingInteractions={pendingInteractions.length > 0}
            podiumSettings={podiumSettings}
            globalConnectionState={globalConnectionState}
            initialDraft={initialComposerDraft}
            onInitialDraftConsumed={onInitialComposerDraftConsumed}
            onDraftChange={(nextDraft) => {
              composerDraftRef.current = {
                sessionId: session.id,
                text: nextDraft,
              };
              onComposerDraftChange?.(session.id, nextDraft);
            }}
            onRefreshSession={onRefreshSession}
            onSendMessage={onSendMessage}
            onUpdateSessionConfig={onUpdateSessionConfig}
            onInterruptTurn={onInterruptTurn}
            onToggleAwayMode={onToggleAwayMode}
            onOpenRemoteApprovalModal={onOpenRemoteApprovalModal}
          />
        </div>
      </div>
    </main>
  );
}
