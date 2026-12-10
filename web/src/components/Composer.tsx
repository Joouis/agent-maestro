import {
  AlertCircle,
  AlertTriangle,
  Loader2,
  Lock,
  RotateCw,
  Send,
  Shield,
  Square,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { ApiError } from "../api";
import type {
  ConnectionState,
  PodiumSettings,
  SendMessageMode,
  UnifiedSession,
} from "../types";

interface ComposerProps {
  session: UnifiedSession;
  hasPendingInteractions: boolean;
  podiumSettings: PodiumSettings | null;
  globalConnectionState: ConnectionState;
  onRefreshSession: () => Promise<UnifiedSession | undefined>;
  onSendMessage: (text: string, mode?: SendMessageMode) => Promise<void>;
  onInterruptTurn: () => Promise<void>;
  onToggleAwayMode: (awayMode: boolean) => Promise<void>;
  onOpenRemoteApprovalModal: () => void;
}

const DEFAULT_BUSY_PLACEHOLDER = "Open in another window — live watch only";

export function Composer({
  session,
  hasPendingInteractions,
  podiumSettings,
  globalConnectionState,
  onRefreshSession,
  onSendMessage,
  onInterruptTurn,
  onToggleAwayMode,
  onOpenRemoteApprovalModal,
}: ComposerProps) {
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [interrupting, setInterrupting] = useState(false);
  const [togglingAway, setTogglingAway] = useState(false);
  const [recheckingLock, setRecheckingLock] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lockNotice, setLockNotice] = useState<string | null>(null);
  const [retryUnlocked, setRetryUnlocked] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setDraft("");
    setError(null);
    setLockNotice(null);
    setRetryUnlocked(false);
    setSending(false);
    setInterrupting(false);
    setRecheckingLock(false);
  }, [session.id]);

  useEffect(() => {
    if (session.lockState !== "busy") {
      setLockNotice(null);
      if (retryUnlocked) {
        setRetryUnlocked(false);
      }
    }
  }, [session.lockState, retryUnlocked]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) {
      return;
    }
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [draft]);

  const isBusyLocked = session.lockState === "busy" && !retryUnlocked;
  const canSend = isBusyLocked
    ? false
    : session.capabilities.sendMessage || retryUnlocked;
  const isRunning = session.status === "running";
  const isWaitingInteraction =
    hasPendingInteractions ||
    session.status === "waiting_approval" ||
    session.status === "waiting_question";
  const canSteer = isRunning && session.capabilities.steerTurn;
  const canSubmitNow =
    canSend &&
    !isWaitingInteraction &&
    (!isRunning || session.capabilities.steerTurn);
  const canInterrupt =
    session.capabilities.interruptTurn && (isRunning || isWaitingInteraction);

  const placeholder = isBusyLocked
    ? session.lockReason || DEFAULT_BUSY_PLACEHOLDER
    : !canSend
      ? "Interactive control unavailable for this session"
      : isWaitingInteraction
        ? canInterrupt
          ? "Respond to the pending prompt above or click Stop"
          : "Respond to the pending prompt above"
        : isRunning
          ? canSteer
            ? "Steer this running turn... (Ctrl/Cmd+Enter to send)"
            : "Running — wait for completion or click Stop"
          : "Send a follow-up message... (Ctrl/Cmd+Enter to send)";

  const showClaudeHookHint =
    session.agentId === "claude" &&
    session.lockState === "busy" &&
    !isWaitingInteraction &&
    podiumSettings !== null;

  const hookState = podiumSettings?.claudeHook.state;

  const submitMessage = async () => {
    const trimmed = draft.trim();
    if (!trimmed || !canSubmitNow || sending) {
      return;
    }

    setSending(true);
    setError(null);
    try {
      await onSendMessage(trimmed, "auto");
      setDraft("");
      setRetryUnlocked(false);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        // Re-lock composer if the session is still busy on retry; keep draft text.
        setRetryUnlocked(false);
      }
      setError(err instanceof Error ? err.message : "Failed to send message");
    } finally {
      setSending(false);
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
      setError(err instanceof Error ? err.message : "Failed to stop turn");
    } finally {
      setInterrupting(false);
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
      const fresh = await onRefreshSession();
      if (fresh && fresh.lockState !== "busy") {
        setRetryUnlocked(false);
        window.setTimeout(() => textareaRef.current?.focus(), 0);
      } else if (fresh && fresh.agentId === "claude") {
        // Claude's external PID lock is directly observable via `GET /sessions/{id}`.
        // Keep the input disabled while the external CLI/Desktop process is still alive.
        setLockNotice(
          "Still open in another Claude Code window — close it to send messages here.",
        );
      } else {
        // Codex writer locks cannot be probed without attempting a resume/send;
        // unlock the composer so the user can retry sending once they closed the other client.
        setRetryUnlocked(true);
        window.setTimeout(() => textareaRef.current?.focus(), 0);
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to check session status",
      );
    } finally {
      setRecheckingLock(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void submitMessage();
    }
  };

  return (
    <div className="border-t border-slate-200/80 bg-white/95 px-3 py-2.5 backdrop-blur-sm md:px-6 dark:border-slate-800/80 dark:bg-slate-900/95">
      <div className="mx-auto max-w-3xl">
        {error && (
          <div className="mb-2 flex items-center gap-1.5 rounded-lg border border-red-200 bg-red-50 px-2.5 py-1.5 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 flex-1">{error}</span>
          </div>
        )}

        {lockNotice && !error && (
          <div className="mb-2 flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-[11px] text-slate-600 dark:border-slate-800 dark:bg-slate-950/70 dark:text-slate-300">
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
                className={`mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-1.5 text-[11px] ${
                  hookState === "installed" && awayArmed
                    ? "border-emerald-200/90 bg-emerald-50/70 text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-300"
                    : hookState !== "installed" && hookState !== "not_installed"
                      ? "border-amber-200/90 bg-amber-50/80 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300"
                      : "border-indigo-200/70 bg-indigo-50/50 text-slate-700 dark:border-indigo-500/20 dark:bg-indigo-950/30 dark:text-slate-300"
                }`}
              >
                <div className="flex items-center gap-1.5">
                  {hookState !== "installed" &&
                  hookState !== "not_installed" ? (
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <Shield className="h-3.5 w-3.5 shrink-0 text-indigo-500 dark:text-indigo-400" />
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
                    className="font-medium text-indigo-700 underline decoration-indigo-300 underline-offset-2 transition hover:text-indigo-900 dark:text-indigo-300 dark:decoration-indigo-500/60 dark:hover:text-indigo-200"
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
                          setError(
                            err instanceof Error
                              ? err.message
                              : "Failed to enable Away Mode",
                          );
                        })
                        .finally(() => setTogglingAway(false));
                    }}
                    className="font-medium text-indigo-700 underline decoration-indigo-300 underline-offset-2 transition hover:text-indigo-900 disabled:opacity-50 dark:text-indigo-300 dark:decoration-indigo-500/60 dark:hover:text-indigo-200"
                  >
                    Turn on Away Mode
                  </button>
                )}

                {hookState !== "installed" && hookState !== "not_installed" && (
                  <button
                    type="button"
                    onClick={onOpenRemoteApprovalModal}
                    className="font-medium underline underline-offset-2"
                  >
                    Inspect hook
                  </button>
                )}
              </div>
            );
          })()}

        <div
          className={`flex items-end gap-2 rounded-xl border px-3 py-2 shadow-2xs transition ${
            isBusyLocked || !canSend
              ? "border-slate-200/90 bg-slate-50/90 dark:border-slate-800 dark:bg-slate-950/60"
              : "border-slate-300/90 bg-white focus-within:border-indigo-400 focus-within:ring-2 focus-within:ring-indigo-500/15 dark:border-slate-700 dark:bg-slate-950 dark:focus-within:border-indigo-400/70 dark:focus-within:ring-indigo-400/15"
          }`}
        >
          {isBusyLocked && (
            <Lock className="mb-1.5 h-3.5 w-3.5 shrink-0 text-slate-400" />
          )}

          <textarea
            ref={textareaRef}
            rows={1}
            value={draft}
            disabled={!canSubmitNow || sending}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={placeholder}
            aria-label="Message input"
            className="max-h-40 min-h-[24px] flex-1 resize-none bg-transparent text-xs leading-relaxed text-slate-900 outline-none placeholder:text-slate-400 disabled:cursor-not-allowed disabled:text-slate-400 dark:text-slate-100 dark:placeholder:text-slate-500"
          />

          <div className="flex shrink-0 items-center gap-1.5">
            {isBusyLocked && !isWaitingInteraction && (
              <button
                type="button"
                disabled={recheckingLock}
                title="Re-check whether the external session has closed"
                onClick={() => void handleRetryLockCheck()}
                className="inline-flex h-8 items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-medium text-slate-700 transition hover:border-slate-400 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                <RotateCw
                  className={`h-3 w-3 ${recheckingLock ? "animate-spin" : ""}`}
                />
                Retry
              </button>
            )}

            {canInterrupt && (
              <button
                type="button"
                disabled={interrupting}
                onClick={() => void handleInterrupt()}
                title="Stop current turn"
                aria-label="Stop turn"
                className="inline-flex h-8 items-center gap-1 rounded-lg border border-red-200 bg-red-50 px-2.5 text-xs font-medium text-red-700 transition hover:bg-red-100 disabled:opacity-50 dark:border-red-900/60 dark:bg-red-950/60 dark:text-red-300 dark:hover:bg-red-900/60"
              >
                {interrupting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Square className="h-3 w-3 fill-current" />
                )}
                Stop
              </button>
            )}

            <button
              type="button"
              disabled={!canSubmitNow || sending || !draft.trim()}
              onClick={() => void submitMessage()}
              aria-label={canSteer ? "Steer turn" : "Send message"}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-indigo-600 px-3 text-xs font-medium text-white shadow-2xs transition hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-indigo-500 dark:hover:bg-indigo-400"
            >
              {sending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Send className="h-3.5 w-3.5" />
              )}
              <span>{canSteer ? "Steer" : "Send"}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
