import {
  AlertCircle,
  AlertTriangle,
  ArrowUp,
  Lock,
  RotateCw,
  Shield,
  Square,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import {
  formatAgentSourceBadge,
  hasObservableExternalLock,
} from "../agentMeta";
import { ApiError } from "../api";
import {
  type ConnectionState,
  type PodiumSettings,
  type SendMessageMode,
  type SessionConfigOptions,
  type UnifiedSession,
  type UpdateSessionConfigInput,
  isRemoteSession,
} from "../types";
import { submitOnEnter } from "../utils/messageInput";
import { ComposerBox } from "./ComposerBox";
import { SessionConfigToolbar } from "./SessionConfigToolbar";
import { getComposerState } from "./composerState";
import { ReplyDrafts, useReplyDraft } from "./replyDrafts";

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
  ) => Promise<void>;
  onUpdateSessionConfig?: (
    sessionId: string,
    patch: UpdateSessionConfigInput,
  ) => Promise<UnifiedSession>;
  onInterruptTurn: () => Promise<void>;
  onToggleAwayMode: (awayMode: boolean) => Promise<void>;
  onOpenRemoteApprovalModal: () => void;
}

const STALLED_SESSION_MS = 30_000;

export function Composer({
  session,
  configOptions = null,
  configOptionsLoading = false,
  hasPendingInteractions,
  compactRequest,
  podiumSettings,
  globalConnectionState,
  onRefreshSession,
  onSendMessage,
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
  const [configUpdating, setConfigUpdating] = useState(false);
  const [interrupting, setInterrupting] = useState(false);
  const [togglingAway, setTogglingAway] = useState(false);
  const [recheckingLock, setRecheckingLock] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lockNotice, setLockNotice] = useState<string | null>(null);
  const [retryUnlocked, setRetryUnlocked] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const mountedRef = useRef(true);
  const sessionIdRef = useRef(session.id);
  sessionIdRef.current = session.id;
  const focusTimerRef = useRef<number | undefined>(undefined);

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
  const { draft, mode, route, replyToken, observation, input, action } = state;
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

  const submitMessage = async () => {
    if (!action.canSubmit || interrupting || recheckingLock) return;
    const trimmed = draft.trim();

    setError(null);
    try {
      const sent = await drafts.submit(
        session.id,
        revision,
        route,
        () =>
          mode === "externalReply"
            ? onSendMessage(trimmed, "externalReply", replyToken)
            : mode === "steer"
              ? onSendMessage(trimmed, mode, undefined, session.activeTurnId)
              : onSendMessage(trimmed, mode),
        mode === "externalReply" && observation
          ? {
              context: observation,
              previewAfterSeq:
                session.agentId === "codex" ? lastEventSeq : undefined,
            }
          : undefined,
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
    if (action.kind !== "stop" || interrupting) {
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
  const checkingInInput = state.showChecking && !draft && !waitingForTurnId;
  const replyNotice =
    lockNotice ??
    (input.lockHint && !revision.failure
      ? session.externalReplyBlockedReason
      : undefined);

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
      onClick: submitMessage,
      icon: <ArrowUp className="size-3.5 stroke-[2.25]" />,
      disabled: !action.canSubmit,
      busy: action.busy,
    };
  }
  const button = getActionButton();
  const busy = interrupting || recheckingLock || !!button.busy;

  if (compactRequest) {
    return (
      <div className="pointer-events-auto order-first mx-auto w-full max-w-3xl shrink-0 px-4 text-xs text-slate-600 md:px-6 dark:text-slate-300">
        <div className="flex min-h-10 items-center justify-between gap-3">
          <span className="truncate">
            {formatAgentSourceBadge(session.agentId, session.source)}
            {session.endpointName && ` · ${session.endpointName}`}
          </span>
          {action.kind === "stop" && (
            <button
              type="button"
              onClick={handleInterrupt}
              disabled={interrupting}
              className="inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-lg px-1 hover:text-slate-950 disabled:opacity-50 dark:hover:text-white"
            >
              <Square className="size-3" />
              Stop turn
            </button>
          )}
        </div>
        {(error || revision.failure) && (
          <p
            role="alert"
            className="mb-2 max-h-12 overflow-y-auto wrap-anywhere text-red-700 dark:text-red-300"
          >
            {error ?? revision.failure}
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="pointer-events-none px-3 pb-3 md:px-6 md:pb-4">
      <div className="pointer-events-auto mx-auto max-w-3xl">
        {state.announcement && (
          <span role="status" className="sr-only">
            {state.announcement}
          </span>
        )}
        {state.showDiscard && (
          <button
            type="button"
            className="mb-2 text-xs text-amber-700 underline dark:text-amber-300"
            onClick={() => drafts.edit(session.id, "")}
          >
            Discard unsent draft
          </button>
        )}
        {state.showChecking && (
          <p
            className={
              checkingInInput ? "sr-only" : "mb-2 text-xs text-slate-500"
            }
            role="status"
          >
            {waitingForTurnId
              ? "Waiting for the active turn ID before steering…"
              : "Checking the session before sending…"}
          </p>
        )}
        {state.showReview && (
          <p
            role="status"
            className="mb-2 text-xs text-amber-700 dark:text-amber-300"
          >
            {revision.uncertain
              ? "Delivery uncertain. Check the conversation before retrying."
              : "Session changed. Review your draft before sending."}{" "}
            {state.canReview && (
              <button
                type="button"
                className="underline"
                onClick={() => drafts.review(session.id, route)}
              >
                {revision.uncertain
                  ? "I checked the conversation"
                  : "Use current session"}
              </button>
            )}
          </p>
        )}
        {(error || revision.failure) && (
          <div
            role="alert"
            className="mb-2 flex items-center gap-1.5 rounded-xl border border-red-200/90 bg-red-50/95 px-3 py-1.5 text-xs text-red-700 shadow-xs backdrop-blur-md dark:border-red-900/60 dark:bg-red-950/85 dark:text-red-300"
          >
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 flex-1">{error ?? revision.failure}</span>
          </div>
        )}

        {replyNotice && !error && (
          <div
            role="status"
            aria-live="polite"
            className="mb-2 flex items-center gap-1.5 rounded-xl border border-slate-200/90 bg-white/85 px-3 py-1.5 text-[11px] text-slate-600 shadow-xs backdrop-blur-md dark:border-slate-800 dark:bg-slate-900/85 dark:text-slate-300"
          >
            <Lock className="h-3 w-3 shrink-0 text-slate-400" />
            <span className="min-w-0 flex-1">{replyNotice}</span>
          </div>
        )}

        {showClaudeHookHint &&
          podiumSettings &&
          (() => {
            const awayArmed =
              podiumSettings.awayModeEffective &&
              globalConnectionState === "connected";
            return (
              <div
                className={`mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-1.5 text-[11px] shadow-xs backdrop-blur-md ${
                  hookState === "installed" && awayArmed
                    ? "border-emerald-200/90 bg-emerald-50/90 text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/75 dark:text-emerald-300"
                    : hookState !== "installed" && hookState !== "not_installed"
                      ? "border-amber-200/90 bg-amber-50/90 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/75 dark:text-amber-300"
                      : "border-indigo-200/80 bg-white/85 text-slate-700 dark:border-indigo-500/25 dark:bg-slate-900/85 dark:text-slate-300"
                }`}
              >
                <div className="flex items-center gap-1.5">
                  {hookState !== "installed" &&
                  hookState !== "not_installed" ? (
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <Shield
                      className={`h-3.5 w-3.5 shrink-0 ${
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
                    className="rounded-sm font-medium text-indigo-700 underline decoration-indigo-300 underline-offset-2 transition hover:text-indigo-900 dark:text-indigo-300 dark:decoration-indigo-500/60 dark:hover:text-indigo-200"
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
                    className="rounded-sm font-medium text-indigo-700 underline decoration-indigo-300 underline-offset-2 transition hover:text-indigo-900 disabled:opacity-50 dark:text-indigo-300 dark:decoration-indigo-500/60 dark:hover:text-indigo-200"
                  >
                    Turn on Away Mode
                  </button>
                )}

                {hookState !== "installed" && hookState !== "not_installed" && (
                  <button
                    type="button"
                    onClick={onOpenRemoteApprovalModal}
                    className="rounded-sm font-medium underline underline-offset-2"
                  >
                    Inspect hook
                  </button>
                )}
              </div>
            );
          })()}

        <ComposerBox
          readOnly={input.readOnly}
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
          {input.lockHint && (
            <span className="flex h-8 shrink-0 items-center">
              <Lock className="h-3.5 w-3.5 text-slate-400" />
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
            aria-label="Message input"
            aria-busy={input.checking || undefined}
            className={
              input.compact
                ? "h-8 min-w-0 flex-1 resize-none overflow-hidden bg-transparent py-1.5 text-xs leading-5 whitespace-nowrap text-slate-400 outline-none disabled:cursor-not-allowed sm:text-sm dark:text-slate-400"
                : "max-h-40 min-h-8 min-w-0 flex-1 resize-none bg-transparent py-1.5 text-base leading-5 text-slate-900 outline-none placeholder:text-slate-600 disabled:cursor-not-allowed disabled:text-slate-400 sm:text-sm dark:text-slate-100 dark:placeholder:text-slate-400"
            }
          />
        </ComposerBox>
      </div>
    </div>
  );
}
