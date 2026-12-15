import {
  AlertCircle,
  AlertTriangle,
  ArrowUp,
  Loader2,
  Lock,
  RotateCw,
  Shield,
  Square,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { hasObservableExternalLock } from "../agentMeta";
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
import { SessionConfigToolbar } from "./SessionConfigToolbar";
import { ReplyDrafts, useReplyDraft } from "./replyDrafts";

interface ComposerProps {
  replyDrafts?: ReplyDrafts;
  deliveryReady?: boolean;
  ownerReady?: boolean;
  session: UnifiedSession;
  configOptions?: SessionConfigOptions | null;
  configOptionsLoading?: boolean;
  hasPendingInteractions: boolean;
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

const SUBMITTED_PLACEHOLDER =
  "Submitted to the original client. Waiting for the conversation to update.";
const CHECKING_IDLE_ROUTE = "checking-idle";
const DEFAULT_BUSY_PLACEHOLDER = "Open in another window — live watch only";

export function Composer({
  session,
  configOptions = null,
  configOptionsLoading = false,
  hasPendingInteractions,
  podiumSettings,
  globalConnectionState,
  onRefreshSession,
  onSendMessage,
  onUpdateSessionConfig,
  onInterruptTurn,
  onToggleAwayMode,
  onOpenRemoteApprovalModal,
  replyDrafts,
  deliveryReady = true,
  ownerReady = true,
}: ComposerProps) {
  const [fallback] = useState(() => new ReplyDrafts());
  const drafts = replyDrafts ?? fallback;
  const revision = useReplyDraft(drafts, session.id);
  const draft = revision.text;
  const sending = !!revision.pending;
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

  const submitted = revision.submitted;

  const replyToken =
    session.status === "idle" &&
    session.capabilities.replyToExternalSession &&
    globalConnectionState === "connected"
      ? session.externalReplyToken
      : undefined;
  // Older peers only provide the single-use token. Keep their stricter review behavior.
  const observation = replyToken
    ? (session.externalReplyContext ?? replyToken)
    : undefined;
  const external = !!replyToken && submitted !== observation;
  const mode = external
    ? "externalReply"
    : session.status === "running"
      ? "steer"
      : "start";
  const route = JSON.stringify([
    session.controlMode,
    mode,
    mode === "steer" ? session.activeTurnId : observation,
  ]);
  const ready =
    ownerReady &&
    deliveryReady &&
    globalConnectionState === "connected" &&
    (mode !== "steer" ||
      !session.capabilities.steerTurn ||
      !!session.activeTurnId);
  const idleLookup =
    session.status === "idle" &&
    session.controlMode === "discovered" &&
    (session.agentId === "codex" || session.agentId === "copilot");
  const editRoute =
    idleLookup && !ready && !replyToken ? CHECKING_IDLE_ROUTE : route;
  // Before the first lookup, the list row cannot tell us who will receive
  // the reply. Never overwrite a route already confirmed for this draft.
  const firstLookup =
    (revision.route === CHECKING_IDLE_ROUTE && idleLookup) ||
    (mode === "steer" &&
      !!session.activeTurnId &&
      revision.route === JSON.stringify([session.controlMode, "steer", null]));
  const staleDraft =
    !!revision.uncertain ||
    (ready && !!revision.route && !firstLookup && revision.route !== route);
  const isBusyLocked =
    session.lockState === "busy" &&
    !external &&
    (!retryUnlocked || !!replyToken);
  const canSend =
    isBusyLocked || (submitted && !external)
      ? false
      : external || session.capabilities.sendMessage || retryUnlocked;
  const isRunning = session.status === "running";
  const isWaitingInteraction =
    hasPendingInteractions ||
    session.status === "waiting_approval" ||
    session.status === "waiting_question";
  // The selected idle session is probed periodically by App. A timeout alone
  // does not tell us that the original client has picked up a submission.
  const receiptResolved =
    session.status !== "idle" ||
    isWaitingInteraction ||
    (ready &&
      (external ||
        (!isBusyLocked &&
          (session.capabilities.sendMessage || retryUnlocked))));
  useLayoutEffect(() => {
    if (submitted && receiptResolved) drafts.clearReceipt(session.id);
  }, [submitted, receiptResolved, drafts, session.id]);
  const canSteer = isRunning && session.capabilities.steerTurn;
  const canSubmitNow =
    canSend &&
    !isWaitingInteraction &&
    (!isRunning || session.capabilities.steerTurn);
  const canInterrupt =
    session.capabilities.interruptTurn && (isRunning || isWaitingInteraction);
  const hasDraftText = draft.trim().length > 0;
  // A lock alone says nothing about the eventual delivery path.
  const bindDraft =
    ready &&
    canSubmitNow &&
    hasDraftText &&
    (!revision.route || firstLookup) &&
    !revision.uncertain &&
    !sending;
  useLayoutEffect(() => {
    if (bindDraft) drafts.review(session.id, route);
  }, [bindDraft, drafts, session.id, route]);
  const waitingForUpdate =
    !!submitted &&
    !external &&
    !error &&
    !isWaitingInteraction &&
    session.status === "idle";
  const showRetry =
    isBusyLocked &&
    !isWaitingInteraction &&
    (!waitingForUpdate ||
      (ready &&
        session.agentId === "codex" &&
        !replyToken &&
        !session.externalReplyContext));
  const isCompactReadOnlyBar =
    !waitingForUpdate && (isBusyLocked || !canSend) && !hasDraftText;

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) {
      return;
    }
    if (isCompactReadOnlyBar) {
      // Keep disabled empty inputs single-line so long read-only lock reasons
      // never inflate the bottom dock to 3+ rows on narrow mobile viewports.
      el.style.height = "";
      return;
    }
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [draft, isCompactReadOnlyBar, waitingForUpdate, showRetry]);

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

  const placeholder = waitingForUpdate
    ? SUBMITTED_PLACEHOLDER
    : isBusyLocked
      ? session.lockReason || DEFAULT_BUSY_PLACEHOLDER
      : !canSend
        ? "Interactive control unavailable for this session"
        : isWaitingInteraction
          ? canInterrupt
            ? "Respond to the pending prompt above or click Stop"
            : "Respond to the pending prompt above"
          : isRunning
            ? canSteer
              ? "Steer this running turn..."
              : "Running..."
            : external
              ? "Reply in the open " +
                (session.agentId === "codex" ? "Codex" : "Copilot") +
                " session…"
              : "Send a follow-up message...";

  // Claude PermissionRequest HTTP Hook & Away Mode remain local-only in v1.
  const showClaudeHookHint =
    !isRemoteSession(session) &&
    session.agentId === "claude" &&
    session.lockState === "busy" &&
    !isWaitingInteraction &&
    podiumSettings !== null;

  const hookState = podiumSettings?.claudeHook.state;

  const submitMessage = async () => {
    const trimmed = draft.trim();
    if (
      !ready ||
      !trimmed ||
      staleDraft ||
      !canSubmitNow ||
      sending ||
      configUpdating
    ) {
      return;
    }

    setError(null);
    try {
      const sent = await drafts.submit(
        session.id,
        revision,
        route,
        () =>
          external
            ? onSendMessage(trimmed, "externalReply", replyToken)
            : mode === "steer"
              ? onSendMessage(trimmed, mode, undefined, session.activeTurnId)
              : onSendMessage(trimmed, mode),
        external ? observation : undefined,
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
    if (!canInterrupt || interrupting) {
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
      const fresh = await onRefreshSession(!!submitted);
      if (!mountedRef.current || !fresh || fresh.id !== session.id) {
        return;
      }
      if (fresh.externalReplyToken || fresh.externalReplyContext) {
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

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void submitMessage();
    }
  };

  return (
    <div className="pointer-events-none px-3 pb-3 md:px-6 md:pb-4">
      <div className="pointer-events-auto mx-auto max-w-3xl">
        {waitingForUpdate && (
          <span role="status" className="sr-only">
            {SUBMITTED_PLACEHOLDER}
          </span>
        )}
        {isBusyLocked && hasDraftText && !sending && (
          <button
            type="button"
            className="mb-2 text-xs text-amber-700 underline dark:text-amber-300"
            onClick={() => drafts.edit(session.id, "")}
          >
            Discard unsent draft
          </button>
        )}
        {!waitingForUpdate &&
          !ready &&
          (hasDraftText || !ownerReady) &&
          !sending && (
            <p className="mb-2 text-xs text-slate-500" role="status">
              {mode === "steer" && !session.activeTurnId
                ? "Waiting for the active turn ID before steering…"
                : "Checking the session before sending…"}
            </p>
          )}
        {staleDraft && !sending && (
          <p
            role="status"
            className="mb-2 text-xs text-amber-700 dark:text-amber-300"
          >
            {revision.uncertain
              ? "Delivery uncertain. Check the conversation before retrying."
              : "Session changed. Review your draft before sending."}{" "}
            {canSubmitNow && ready && !sending && (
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

        {lockNotice && !error && (
          <div
            role="status"
            aria-live="polite"
            className="mb-2 flex items-center gap-1.5 rounded-xl border border-slate-200/90 bg-white/85 px-3 py-1.5 text-[11px] text-slate-600 shadow-xs backdrop-blur-md dark:border-slate-800 dark:bg-slate-900/85 dark:text-slate-300"
          >
            <Lock className="h-3 w-3 shrink-0 text-slate-400" />
            <span className="min-w-0 flex-1">{lockNotice}</span>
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

        <div
          className={`flex gap-2 rounded-2xl border px-3.5 backdrop-blur-xl transition ${
            isCompactReadOnlyBar ? "items-center py-1.5" : "items-end py-2"
          } ${
            isBusyLocked || !canSend
              ? "border-slate-200/90 bg-white/75 shadow-sm shadow-slate-900/5 dark:border-slate-800/90 dark:bg-slate-900/75 dark:shadow-lg dark:shadow-black/30"
              : "border-slate-200/95 bg-white/85 shadow-lg shadow-slate-900/8 focus-within:border-indigo-400 focus-within:bg-white/95 focus-within:ring-2 focus-within:ring-indigo-500/15 dark:border-slate-700/80 dark:bg-slate-900/80 dark:shadow-xl dark:shadow-black/40 dark:ring-1 dark:ring-white/5 dark:focus-within:border-indigo-400/70 dark:focus-within:bg-slate-900/95 dark:focus-within:ring-indigo-400/20"
          }`}
        >
          {isBusyLocked && !waitingForUpdate && (
            <span className="flex h-8 shrink-0 items-center">
              <Lock className="h-3.5 w-3.5 text-slate-400" />
            </span>
          )}

          <textarea
            ref={textareaRef}
            rows={1}
            value={draft}
            disabled={
              !ownerReady ||
              sending ||
              (!canSubmitNow && (!draft || isBusyLocked))
            }
            onChange={(e) => {
              drafts.edit(session.id, e.target.value, editRoute);
            }}
            onKeyDown={handleKeyDown}
            placeholder={placeholder}
            title={isCompactReadOnlyBar ? placeholder : undefined}
            aria-label="Message input"
            className={
              waitingForUpdate
                ? "min-w-0 flex-1 resize-none bg-transparent py-1.5 text-sm leading-5 placeholder:text-slate-600 disabled:opacity-100 dark:placeholder:text-slate-300"
                : isCompactReadOnlyBar
                  ? "h-8 min-w-0 flex-1 resize-none overflow-hidden bg-transparent py-1.5 text-xs leading-5 whitespace-nowrap text-slate-400 outline-none placeholder:truncate placeholder:text-slate-400 disabled:cursor-not-allowed sm:text-sm dark:text-slate-400 dark:placeholder:text-slate-500"
                  : "max-h-40 min-h-8 min-w-0 flex-1 resize-none bg-transparent py-1.5 text-base leading-5 text-slate-900 outline-none placeholder:text-slate-400 disabled:cursor-not-allowed disabled:text-slate-400 sm:text-sm dark:text-slate-100 dark:placeholder:text-slate-500"
            }
          />

          <div className="flex shrink-0 items-center gap-1.5">
            {showRetry && (
              <button
                type="button"
                disabled={recheckingLock}
                title="Re-check whether the external session has closed"
                aria-label="Retry"
                onClick={() => void handleRetryLockCheck()}
                className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-slate-300 bg-white text-slate-700 transition hover:border-slate-400 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                <RotateCw
                  className={`h-3.5 w-3.5 ${recheckingLock ? "animate-spin" : ""}`}
                />
              </button>
            )}

            {canInterrupt && (
              <button
                type="button"
                disabled={interrupting}
                onClick={() => void handleInterrupt()}
                title="Stop current turn"
                aria-label="Stop turn"
                className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-red-200 bg-red-50 text-red-600 shadow-2xs transition hover:bg-red-100 disabled:opacity-50 dark:border-red-900/60 dark:bg-red-950/70 dark:text-red-400 dark:hover:bg-red-900/70"
              >
                {interrupting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Square className="h-3 w-3 fill-current" />
                )}
              </button>
            )}

            {(!canInterrupt || canSteer) && canSubmitNow && (
              <button
                type="button"
                disabled={
                  !ready ||
                  staleDraft ||
                  sending ||
                  configUpdating ||
                  !draft.trim()
                }
                onClick={() => void submitMessage()}
                title={
                  canSteer
                    ? "Steer turn (Ctrl/Cmd+Enter)"
                    : "Send message (Ctrl/Cmd+Enter)"
                }
                aria-label={canSteer ? "Steer turn" : "Send message"}
                className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-indigo-600 text-white shadow-2xs transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-35 dark:bg-indigo-600 dark:hover:bg-indigo-500"
              >
                {sending ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <ArrowUp className="h-4 w-4 stroke-[2.25]" />
                )}
              </button>
            )}
          </div>
        </div>

        <SessionConfigToolbar
          session={session}
          options={configOptions}
          loading={configOptionsLoading}
          disabled={
            sending || isBusyLocked || isWaitingInteraction || isRunning
          }
          onUpdateConfig={
            onUpdateSessionConfig
              ? (patch) => onUpdateSessionConfig(session.id, patch)
              : undefined
          }
          onUpdatingChange={setConfigUpdating}
          onError={setError}
        />
      </div>
    </div>
  );
}
