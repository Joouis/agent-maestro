import {
  AlertCircle,
  AlertTriangle,
  ArrowUp,
  Clock3,
  ListPlus,
  Lock,
  RotateCw,
  Shield,
  Square,
} from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import {
  formatAgentSourceBadge,
  hasObservableExternalLock,
} from "../agentMeta";
import { ApiError, checkReplyStatus, generateClientRequestId } from "../api";
import {
  type ConnectionState,
  type PodiumSettings,
  type SendMessageMode,
  type SessionConfigOptions,
  type SessionQueueSnapshot,
  type UnifiedSession,
  type UpdateSessionConfigInput,
  isRemoteSession,
} from "../types";
import { submitOnEnter } from "../utils/messageInput";
import { ComposerBox } from "./ComposerBox";
import { SessionConfigToolbar } from "./SessionConfigToolbar";
import { getComposerState } from "./composerState";
import { type ReplyDraft, ReplyDrafts, useReplyDraft } from "./replyDrafts";

interface ComposerProps {
  replyDrafts?: ReplyDrafts;
  lastEventSeq?: number;
  onRefreshLiveSession?: () => void;
  awaitingEcho?: boolean;
  deliveryReady?: boolean;
  streamConnected?: boolean;
  replayComplete?: boolean;
  onRetryReply?: () => void;
  ownerReady?: boolean;
  session: UnifiedSession;
  queue?: SessionQueueSnapshot | null;
  configOptions?: SessionConfigOptions | null;
  configOptionsLoading?: boolean;
  hasPendingInteractions: boolean;
  compactRequest?: boolean;
  podiumSettings: PodiumSettings | null;
  globalConnectionState: ConnectionState;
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
  onEnqueueMessage?: (text: string, clientRequestId?: string) => Promise<void>;
  onUpdateSessionConfig?: (
    sessionId: string,
    patch: UpdateSessionConfigInput,
  ) => Promise<UnifiedSession>;
  onInterruptTurn: () => Promise<void>;
  onToggleAwayMode: (awayMode: boolean) => Promise<void>;
  onOpenRemoteApprovalModal: () => void;
}

const STALLED_SESSION_MS = 30_000;
const CHECKING_BANNER_DELAY_MS = 4_000;
const noticeActionClass =
  "-mr-2 min-h-11 max-w-[42%] shrink-0 rounded-lg px-2 py-1 text-balance font-semibold underline decoration-current/40 underline-offset-4 hover:decoration-current focus-visible:-outline-offset-2";

function useReplyCheck(
  drafts: ReplyDrafts,
  id: string,
  revision: ReplyDraft,
  connected: boolean,
) {
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<
    "checking" | "pending" | "unknown" | "edited"
  >("checking");
  const enabled = !!revision.lookup && connected;
  useEffect(() => {
    const { lookup } = revision;
    setStatus("checking");
    if (!enabled || !lookup) return;
    let closed = false;
    const request = new AbortController();
    let followUp: number | undefined;
    const check = async (first: boolean) => {
      // App may retire this draft in a layout effect before this effect runs.
      if (drafts.read(id) !== revision) return;
      const timeout = window.setTimeout(() => request.abort(), 20_000);
      try {
        const result = await checkReplyStatus(
          id,
          lookup.clientRequestId,
          (revision.queued?.text ?? revision.text).trim(),
          request.signal,
        );
        if (request.signal.aborted) return;
        if (result === "pending" && first) {
          followUp = window.setTimeout(() => void check(false), 2500);
          return;
        }
        drafts.resolveDelivery(id, revision, result);
        setStatus(
          result === "edited" || result === "pending" ? result : "unknown",
        );
      } catch {
        if (!closed) {
          drafts.resolveDelivery(id, revision, "unknown");
          setStatus("unknown");
        }
      } finally {
        window.clearTimeout(timeout);
      }
    };
    void check(true);
    return () => {
      closed = true;
      request.abort();
      window.clearTimeout(followUp);
    };
  }, [drafts, id, revision, enabled, attempt]);
  return {
    status: enabled ? status : undefined,
    recheck: () => setAttempt((n) => n + 1),
  };
}

export function Composer({
  session,
  queue = null,
  configOptions = null,
  configOptionsLoading = false,
  hasPendingInteractions,
  compactRequest,
  podiumSettings,
  globalConnectionState,
  onRefreshSession,
  onSendMessage,
  onEnqueueMessage,
  onUpdateSessionConfig,
  onInterruptTurn,
  onToggleAwayMode,
  onOpenRemoteApprovalModal,
  replyDrafts,
  lastEventSeq,
  onRefreshLiveSession,
  awaitingEcho = false,
  deliveryReady = true,
  streamConnected = true,
  replayComplete = true,
  onRetryReply,
  ownerReady = true,
}: ComposerProps) {
  const [fallback] = useState(() => new ReplyDrafts());
  const drafts = replyDrafts ?? fallback;
  const revision = useReplyDraft(drafts, session.id);
  const delivery = useReplyCheck(
    drafts,
    session.id,
    revision,
    ownerReady && globalConnectionState === "connected" && streamConnected,
  );
  const [configUpdating, setConfigUpdating] = useState(false);
  const [interrupting, setInterrupting] = useState(false);
  const [togglingAway, setTogglingAway] = useState(false);
  const [recheckingLock, setRecheckingLock] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lockNotice, setLockNotice] = useState<string | null>(null);
  const [retryUnlocked, setRetryUnlocked] = useState(false);
  const [showCheckingBanner, setShowCheckingBanner] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const mountedRef = useRef(true);
  const sessionIdRef = useRef(session.id);
  sessionIdRef.current = session.id;
  const focusTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    const onGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (
        document.querySelector(
          '[role="dialog"][aria-modal="true"], dialog[open], [role="listbox"], [role="menu"]',
        )
      ) {
        return;
      }
      const target =
        event.target instanceof Element ? (event.target as HTMLElement) : null;
      const inInteractive = Boolean(
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable ||
          target.closest(
            '[role="menu"], [role="listbox"], [role="combobox"], [aria-expanded="true"]',
          )),
      );
      if (
        event.key === "/" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !inInteractive
      ) {
        const el = textareaRef.current;
        if (el && !el.disabled && !el.closest("[inert]")) {
          event.preventDefault();
          el.focus();
        }
      }
    };
    window.addEventListener("keydown", onGlobalKeyDown);
    return () => window.removeEventListener("keydown", onGlobalKeyDown);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (focusTimerRef.current !== undefined) {
        window.clearTimeout(focusTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (session.lockState !== "busy") {
      setLockNotice(null);
      if (retryUnlocked) {
        setRetryUnlocked(false);
      }
    }
  }, [session.lockState, retryUnlocked]);

  const state = getComposerState({
    session,
    queue,
    revision,
    globalConnectionState,
    ownerReady,
    deliveryReady,
    streamConnected,
    replayComplete,
    probeFailed: !!onRetryReply,
    awaitingEcho,
    hasPendingInteractions,
    configUpdating,
    retryUnlocked,
    hasError: !!error,
  });
  const {
    draft,
    mode,
    route,
    queueRoute,
    replyToken,
    observation,
    input,
    action,
    secondaryAction,
  } = state;
  const waiting = action.kind === "send" && action.busy && !revision.pending;
  const [stalled, setStalled] = useState(false);
  useEffect(() => {
    setStalled(false);
    if (!waiting || !onRefreshLiveSession) return;
    const since = Date.now();
    const timer = window.setTimeout(() => setStalled(true), STALLED_SESSION_MS);
    // Mobile browsers may suspend timers for the entire background interval.
    const resume = () => {
      if (
        document.visibilityState === "visible" &&
        Date.now() - since >= STALLED_SESSION_MS
      )
        onRefreshLiveSession();
    };
    document.addEventListener("visibilitychange", resume);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [waiting, session.id, session.status, lastEventSeq, onRefreshLiveSession]);
  const refreshStatus = waiting && stalled ? onRefreshLiveSession : undefined;
  useLayoutEffect(() => {
    if (state.clearReceipt) drafts.clearReceipt(session.id);
    if (state.bindDraft) drafts.review(session.id, route);
  }, [drafts, session.id, route, state.clearReceipt, state.bindDraft]);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) {
      return;
    }
    if (input.compact) {
      el.style.height = "";
      return;
    }
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [draft, input.compact]);

  const scheduleFocusTextarea = () => {
    if (focusTimerRef.current !== undefined) {
      window.clearTimeout(focusTimerRef.current);
    }
    focusTimerRef.current = window.setTimeout(() => {
      if (mountedRef.current) {
        textareaRef.current?.focus();
      }
    }, 0);
  };

  // Claude PermissionRequest HTTP Hook & Away Mode remain local-only in v1.
  const showClaudeHookHint =
    !isRemoteSession(session) &&
    session.agentId === "claude" &&
    state.showClaudeHint &&
    podiumSettings !== null;

  const hookState = podiumSettings?.claudeHook.state;

  const submitQueueMessage = async (retry = false, rebindToRoute = false) => {
    if (!onEnqueueMessage || interrupting || recheckingLock) {
      return;
    }
    const allowed = retry
      ? canResend && (state.uncertainQueueRetry || mode === "queue")
      : rebindToRoute
        ? Boolean(
            secondaryAction?.kind === "queue" && secondaryAction.canSubmit,
          )
        : action.canSubmit && mode === "queue";
    if (!allowed) {
      if (!retry && state.showChecking) {
        setShowCheckingBanner(true);
      }
      return;
    }
    const trimmed = draft.trim();
    const clientRequestId =
      retry && revision.attempt?.action === "queue"
        ? revision.attempt.clientRequestId
        : generateClientRequestId();

    setError(null);
    try {
      const sent = await drafts.submit(
        session.id,
        revision,
        queueRoute,
        () => onEnqueueMessage(trimmed, clientRequestId),
        undefined,
        retry,
        {
          attempt: { action: "queue", clientRequestId },
          rebindToRoute,
        },
      );
      if (!sent || !mountedRef.current) return;
      setRetryUnlocked(false);
    } catch (err) {
      if (!mountedRef.current) {
        return;
      }
      if (err instanceof ApiError && err.status === 409) {
        setRetryUnlocked(false);
      }
    }
  };

  const submitMessage = async (retry = false) => {
    if (retry && state.uncertainQueueRetry) {
      await submitQueueMessage(true, false);
      return;
    }
    if (mode === "queue") {
      await submitQueueMessage(retry, false);
      return;
    }
    if (
      !(retry ? canResend : action.canSubmit) ||
      interrupting ||
      recheckingLock
    ) {
      if (!retry && state.showChecking) {
        setShowCheckingBanner(true);
      }
      return;
    }
    const trimmed = draft.trim();
    const external =
      mode === "externalReply" && observation
        ? {
            context: observation,
            clientRequestId: generateClientRequestId(),
            previewAfterSeq:
              session.agentId === "codex" ? lastEventSeq : undefined,
          }
        : undefined;

    setError(null);
    try {
      const sent = await drafts.submit(
        session.id,
        revision,
        route,
        () =>
          mode === "externalReply"
            ? onSendMessage(
                trimmed,
                "externalReply",
                replyToken,
                undefined,
                external?.clientRequestId,
              )
            : mode === "steer"
              ? onSendMessage(trimmed, mode, undefined, session.activeTurnId)
              : onSendMessage(trimmed, mode),
        external,
        retry,
      );
      if (!sent || !mountedRef.current) return;
      setRetryUnlocked(false);
    } catch (err) {
      if (!mountedRef.current) {
        return;
      }
      if (err instanceof ApiError && err.status === 409) {
        // Re-lock composer if the session is still busy on retry; keep draft text.
        setRetryUnlocked(false);
      }
    }
  };

  const handleInterrupt = async () => {
    if (!state.canInterrupt || interrupting) {
      return;
    }
    setInterrupting(true);
    setError(null);
    try {
      await onInterruptTurn();
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : "Failed to stop turn");
      }
    } finally {
      if (mountedRef.current) {
        setInterrupting(false);
      }
    }
  };

  const handleRetryLockCheck = async () => {
    if (recheckingLock) {
      return;
    }
    setRecheckingLock(true);
    setError(null);
    setLockNotice(null);
    try {
      const fresh = await onRefreshSession(state.recheckOwner);
      if (!mountedRef.current || !fresh || fresh.id !== session.id) {
        return;
      }
      if (
        fresh.externalReplyToken ||
        fresh.externalReplyContext ||
        fresh.externalReplyBlockedReason
      ) {
        setRetryUnlocked(false);
      } else if (fresh.lockState !== "busy") {
        setRetryUnlocked(false);
        scheduleFocusTextarea();
      } else if (hasObservableExternalLock(fresh.agentId)) {
        // Claude, Copilot, and Antigravity external locks are directly observable via
        // `GET /sessions/{id}`. Keep the input disabled while the external client holds the lock.
        setLockNotice(
          fresh.lockReason ||
            "Still open in another window — close it to send messages here.",
        );
      } else {
        // Codex writer locks cannot be probed without attempting a resume/send;
        // unlock the composer so the user can retry sending once they closed the other client.
        setRetryUnlocked(true);
        scheduleFocusTextarea();
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(
          err instanceof Error ? err.message : "Failed to check session status",
        );
      }
    } finally {
      if (mountedRef.current) {
        setRecheckingLock(false);
      }
    }
  };

  const waitingForTurnId = mode === "steer" && !session.activeTurnId;
  const noticeId = useId();
  const { failure, uncertain } = revision;
  const showQueued = state.queued;
  const checkingDelivery = delivery.status === "checking";
  const deliveryPending = delivery.status === "pending";
  const canResend = state.canResend && !checkingDelivery && !deliveryPending;
  const canCheck =
    !checkingDelivery && (state.recheckReceipt || !!delivery.status);
  const review =
    state.showReview &&
    (uncertain || state.canReview) &&
    !checkingDelivery &&
    !deliveryPending;
  const checking = state.showChecking && !review;
  const checkingInInput = checking && !draft && !waitingForTurnId;
  const checkingAboveInput = checking && !checkingInInput;
  useEffect(() => {
    if (!checkingAboveInput) {
      setShowCheckingBanner(false);
      return;
    }
    if (waitingForTurnId || showCheckingBanner) {
      return;
    }
    const timer = window.setTimeout(
      () => setShowCheckingBanner(true),
      CHECKING_BANNER_DELAY_MS,
    );
    return () => window.clearTimeout(timer);
  }, [checkingAboveInput, waitingForTurnId, showCheckingBanner]);
  const checkingVisible =
    checking && (checkingInInput || waitingForTurnId || showCheckingBanner);
  const lockHint =
    input.lockHint &&
    (session.externalReplyBlockedReason ??
      lockNotice ??
      (state.showDiscard ? input.lockHint : undefined));
  const noticeError = error ?? (failure?.busy ? undefined : failure?.message);
  const changed =
    state.canReview &&
    revision.route !== (state.uncertainQueueRetry ? queueRoute : route);
  let message: string | undefined;
  if (checkingDelivery) message = "Checking delivery…";
  else if (deliveryPending) message = "Still waiting for a receipt.";
  else if (delivery.status === "edited" || revision.edited)
    message = changed
      ? "Session changed after an edit in Codex. Sending again may duplicate this message."
      : "Edited in Codex. Sending again may duplicate this message.";
  else if (review && uncertain && state.uncertainQueueRetry)
    message =
      "Queue request outcome was uncertain. Check the queue above before sending again.";
  else if (review && uncertain)
    message = changed
      ? "Session changed. Sending again may duplicate this message."
      : "Delivery uncertain. Sending again may duplicate this message.";
  else if (review) message = "Session changed. Review your draft.";
  else if (showQueued) message = "Queued in Codex";
  else if (state.coldCodexQueueNotice && !noticeError)
    message = state.coldCodexQueueNotice;
  else
    message =
      noticeError ??
      lockHint ??
      (failure?.busy ? "Session busy. Your message wasn’t sent." : undefined);
  const neutral =
    checkingDelivery ||
    deliveryPending ||
    showQueued ||
    (!!state.coldCodexQueueNotice && message === state.coldCodexQueueNotice);
  const NoticeIcon = neutral
    ? Clock3
    : review
      ? AlertTriangle
      : noticeError
        ? AlertCircle
        : Lock;
  const showNotice = (!checking || neutral) && !!message;
  const showingReplyBlock =
    !!lockHint && message === session.externalReplyBlockedReason;
  const updateAge = showingReplyBlock
    ? session.externalReplyUpdateAge
    : undefined;
  const confirmDraft = review && changed;

  function getActionButton() {
    if (refreshStatus) {
      return {
        label: "Refresh session status",
        title: "Refresh session status without resending",
        onClick: refreshStatus,
        icon: <RotateCw className="h-3.5 w-3.5" />,
      };
    }
    if (action.kind === "retry") {
      return {
        label: "Retry",
        title: onRetryReply
          ? "Re-check reply availability"
          : "Re-check whether the external session has closed",
        onClick: onRetryReply ?? handleRetryLockCheck,
        icon: <RotateCw className="h-3.5 w-3.5" />,
      };
    }
    if (action.kind === "stop") {
      return {
        label: "Stop turn",
        title: "Stop current turn",
        onClick: handleInterrupt,
        icon: <Square className="h-3 w-3 fill-current" />,
      };
    }
    return {
      label: action.label,
      title: action.title,
      onClick: () => submitMessage(),
      icon:
        mode === "queue" ? (
          <ListPlus className="size-3.5 stroke-[2.25]" />
        ) : (
          <ArrowUp className="size-3.5 stroke-[2.25]" />
        ),
      disabled: !action.canSubmit || (mode === "queue" && !onEnqueueMessage),
      busy: action.busy,
    };
  }
  const button = getActionButton();
  const busy = interrupting || recheckingLock || !!button.busy;

  const secondaryBoxAction =
    !refreshStatus && secondaryAction
      ? secondaryAction.kind === "queue"
        ? onEnqueueMessage
          ? {
              disabled:
                interrupting ||
                recheckingLock ||
                secondaryAction.busy ||
                !secondaryAction.canSubmit,
              busy: secondaryAction.busy,
              label: secondaryAction.label,
              title: secondaryAction.title,
              onClick: () => void submitQueueMessage(false, true),
              icon: <ListPlus className="size-3.5 stroke-[2.25]" />,
            }
          : undefined
        : {
            disabled: interrupting,
            busy: interrupting,
            label: secondaryAction.label,
            title: secondaryAction.title,
            onClick: handleInterrupt,
            icon: <Square className="h-3 w-3 fill-current" />,
          }
      : undefined;

  if (compactRequest) {
    return (
      <div className="pointer-events-auto order-first mx-auto mb-1.5 w-full max-w-3xl shrink-0 px-4 text-xs text-slate-600 md:px-6 dark:text-slate-300">
        <div className="flex min-h-10 items-center justify-between gap-3">
          <span className="truncate">
            {formatAgentSourceBadge(session.agentId, session.source)}
            {session.endpointName && ` · ${session.endpointName}`}
          </span>
          {state.canInterrupt && (
            <button
              type="button"
              onClick={handleInterrupt}
              disabled={interrupting}
              className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-lg px-2 hover:text-slate-950 disabled:opacity-50 dark:hover:text-white"
            >
              <Square className="size-3" />
              Stop turn
            </button>
          )}
        </div>
        {(error || failure?.message) && (
          <p
            role="alert"
            className="mb-2 max-h-12 overflow-y-auto wrap-anywhere text-red-700 dark:text-red-300"
          >
            {error ?? failure?.message}
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="pointer-events-none px-3 pb-3 md:px-6 md:pb-4">
      <div className="pointer-events-auto mx-auto max-w-[46rem]">
        {state.announcement && !showQueued && (
          <span role="status" className="sr-only">
            {state.announcement}
          </span>
        )}
        {checkingVisible && !neutral ? (
          <p
            className={
              checkingInInput
                ? "sr-only"
                : "mb-2 px-1 text-xs text-podium-status"
            }
            role="status"
          >
            {waitingForTurnId
              ? "Waiting for the active turn ID before steering…"
              : "Checking the session before sending…"}
          </p>
        ) : showNotice ? (
          <div
            role={
              showingReplyBlock
                ? undefined
                : !neutral && (uncertain || (!review && noticeError))
                  ? "alert"
                  : "status"
            }
            className={`mb-2 flex min-h-11 flex-wrap items-center gap-x-2 rounded-xl border px-3 text-xs leading-4 ${
              updateAge
                ? "max-[360px]:gap-x-1 max-[360px]:px-1.5 max-[360px]:tracking-tight"
                : ""
            } ${
              review
                ? "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900/70 dark:bg-amber-950/70 dark:text-amber-200"
                : !neutral && noticeError
                  ? "border-red-200 bg-red-50 text-red-800 dark:border-red-900/70 dark:bg-red-950/75 dark:text-red-300"
                  : "border-slate-200 bg-white text-podium-status dark:border-slate-700 dark:bg-slate-900"
            }`}
          >
            <NoticeIcon aria-hidden="true" className="size-4 shrink-0" />
            <span
              id={noticeId}
              className="min-w-0 flex-1 py-2 text-balance wrap-anywhere"
            >
              {showingReplyBlock ? (
                <>
                  {/* Keep minute changes readable without announcing the entire notice again. */}
                  <span role="status">
                    {updateAge ? message?.replace(/\.$/, "") : message}
                  </span>
                  {updateAge && ` (last update ${updateAge}).`}
                </>
              ) : (
                message
              )}
            </span>
            <div
              className={
                canCheck && (canResend || confirmDraft || state.showDiscard)
                  ? "ml-auto flex w-full justify-end gap-3 sm:w-auto"
                  : "contents"
              }
            >
              {canCheck && (
                <button
                  type="button"
                  className={noticeActionClass}
                  onClick={
                    state.recheckReceipt
                      ? () => drafts.recheckReceipt(session.id, revision)
                      : delivery.recheck
                  }
                >
                  Check again
                </button>
              )}
              {canResend && (
                <button
                  type="button"
                  className={noticeActionClass}
                  onClick={() => void submitMessage(true)}
                >
                  Send again
                </button>
              )}
              {(confirmDraft || (state.showDiscard && !neutral)) && (
                <button
                  key={confirmDraft ? "review" : "discard"}
                  type="button"
                  className={noticeActionClass}
                  onClick={(event) => {
                    if (!confirmDraft) {
                      drafts.edit(session.id, "");
                      return;
                    }
                    drafts.review(session.id, route);
                    // Keep keyboard focus in the composer without opening a touch keyboard.
                    if (event.detail === 0)
                      textareaRef.current?.focus({ preventScroll: true });
                  }}
                >
                  {confirmDraft ? "Use current session" : "Discard draft"}
                </button>
              )}
            </div>
          </div>
        ) : null}

        {showClaudeHookHint &&
          podiumSettings &&
          (() => {
            const awayArmed =
              podiumSettings.awayModeEffective &&
              globalConnectionState === "connected";
            return (
              <div
                className={`mb-2 flex min-h-11 items-center gap-2 rounded-xl border px-3 text-xs leading-4 ${
                  hookState === "installed" && awayArmed
                    ? "border-emerald-200/90 bg-emerald-50/90 text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/75 dark:text-emerald-300"
                    : hookState !== "installed" && hookState !== "not_installed"
                      ? "border-amber-200/90 bg-amber-50/90 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/75 dark:text-amber-300"
                      : "border-indigo-200/80 bg-white/85 text-slate-700 dark:border-indigo-500/25 dark:bg-slate-900/85 dark:text-slate-300"
                }`}
              >
                <div className="flex min-w-0 flex-1 items-center gap-2 py-2 text-balance">
                  {hookState !== "installed" &&
                  hookState !== "not_installed" ? (
                    <AlertTriangle
                      aria-hidden="true"
                      className="size-4 shrink-0"
                    />
                  ) : (
                    <Shield
                      aria-hidden="true"
                      className={`size-4 shrink-0 ${
                        hookState === "installed" && awayArmed
                          ? "text-emerald-600 dark:text-emerald-400"
                          : "text-indigo-500 dark:text-indigo-400"
                      }`}
                    />
                  )}
                  <span>
                    {hookState === "not_installed"
                      ? "External Claude session · Remote approvals not enabled"
                      : hookState === "installed"
                        ? awayArmed
                          ? "External Claude session · Remote approvals armed (Away Mode)"
                          : podiumSettings.awayMode
                            ? "External Claude session · Away Mode paused (reconnecting)"
                            : "External Claude session · Turn on Away Mode to approve prompts here"
                        : "External Claude session · Remote approval hook needs attention"}
                  </span>
                </div>

                {hookState === "not_installed" && (
                  <button
                    type="button"
                    onClick={onOpenRemoteApprovalModal}
                    className={`${noticeActionClass} text-indigo-700 dark:text-indigo-300`}
                  >
                    Enable remote approvals
                  </button>
                )}

                {hookState === "installed" && !podiumSettings.awayMode && (
                  <button
                    type="button"
                    disabled={togglingAway}
                    onClick={() => {
                      setTogglingAway(true);
                      setError(null);
                      void onToggleAwayMode(true)
                        .catch((err) => {
                          if (mountedRef.current) {
                            setError(
                              err instanceof Error
                                ? err.message
                                : "Failed to enable Away Mode",
                            );
                          }
                        })
                        .finally(() => {
                          if (mountedRef.current) {
                            setTogglingAway(false);
                          }
                        });
                    }}
                    className={`${noticeActionClass} text-indigo-700 disabled:opacity-50 dark:text-indigo-300`}
                  >
                    Turn on Away Mode
                  </button>
                )}

                {hookState !== "installed" && hookState !== "not_installed" && (
                  <button
                    type="button"
                    onClick={onOpenRemoteApprovalModal}
                    className={noticeActionClass}
                  >
                    Inspect hook
                  </button>
                )}
              </div>
            );
          })()}

        <ComposerBox
          readOnly={input.readOnly}
          secondaryAction={secondaryBoxAction}
          action={{
            disabled: busy || !!button.disabled,
            busy,
            label: button.label,
            title: button.title,
            onClick: button.onClick,
            icon: button.icon,
          }}
          controls={
            <SessionConfigToolbar
              session={session}
              options={configOptions}
              loading={configOptionsLoading}
              disabled={state.configDisabled}
              onUpdateConfig={
                onUpdateSessionConfig
                  ? (patch) => onUpdateSessionConfig(session.id, patch)
                  : undefined
              }
              onUpdatingChange={setConfigUpdating}
              onError={setError}
            />
          }
        >
          {input.lockHint && !showNotice && (
            <span className="flex h-8 shrink-0 items-center">
              <Lock aria-hidden="true" className="h-3.5 w-3.5 text-slate-400" />
            </span>
          )}

          <textarea
            ref={textareaRef}
            rows={1}
            value={draft}
            disabled={input.disabled}
            onChange={(e) => {
              drafts.edit(session.id, e.target.value, state.editRoute);
            }}
            enterKeyHint="enter"
            onKeyDown={(event) => submitOnEnter(event, submitMessage)}
            placeholder={
              checkingInInput ? "Checking the session…" : input.placeholder
            }
            title={input.lockHint}
            aria-describedby={showNotice ? noticeId : undefined}
            aria-label="Message input"
            aria-busy={input.checking || undefined}
            className={
              input.compact
                ? "h-8 min-w-0 flex-1 resize-none overflow-hidden bg-transparent py-1.5 text-xs leading-5 whitespace-nowrap text-slate-400 outline-none disabled:cursor-not-allowed sm:text-sm dark:text-slate-400"
                : "podium-composer-input max-h-40 min-h-8 min-w-0 flex-1 resize-none bg-transparent py-1.5 text-base leading-5 text-slate-900 outline-none disabled:cursor-not-allowed disabled:text-slate-400 sm:text-[15px] dark:text-slate-100"
            }
          />
        </ComposerBox>
      </div>
    </div>
  );
}
