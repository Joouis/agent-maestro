import {
  AlertCircle,
  Loader2,
  Lock,
  RotateCw,
  Send,
  Square,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { ApiError } from "../api";
import type { SendMessageMode, UnifiedSession } from "../types";

interface ComposerProps {
  session: UnifiedSession;
  onSendMessage: (text: string, mode?: SendMessageMode) => Promise<void>;
  onInterruptTurn: () => Promise<void>;
}

const DEFAULT_BUSY_PLACEHOLDER = "Open in another window — live watch only";

export function Composer({
  session,
  onSendMessage,
  onInterruptTurn,
}: ComposerProps) {
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [interrupting, setInterrupting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryUnlocked, setRetryUnlocked] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setDraft("");
    setError(null);
    setRetryUnlocked(false);
    setSending(false);
    setInterrupting(false);
  }, [session.id]);

  useEffect(() => {
    if (session.lockState !== "busy" && retryUnlocked) {
      setRetryUnlocked(false);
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
        ? "Respond to the pending prompt above or click Stop"
        : isRunning
          ? canSteer
            ? "Steer this running turn... (Ctrl/Cmd+Enter to send)"
            : "Running — wait for completion or click Stop"
          : "Send a follow-up message... (Ctrl/Cmd+Enter to send)";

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

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void submitMessage();
    }
  };

  return (
    <div className="border-t border-zinc-200 bg-white px-3 py-2.5 md:px-6 dark:border-zinc-800 dark:bg-zinc-900">
      <div className="mx-auto max-w-3xl">
        {error && (
          <div className="mb-2 flex items-center gap-1.5 rounded-lg border border-red-200 bg-red-50 px-2.5 py-1.5 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 flex-1">{error}</span>
          </div>
        )}

        <div
          className={`flex items-end gap-2 rounded-xl border px-3 py-2 transition ${
            isBusyLocked || !canSend
              ? "border-zinc-200 bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-950/60"
              : "border-zinc-300 bg-white focus-within:border-zinc-500 dark:border-zinc-700 dark:bg-zinc-950 dark:focus-within:border-zinc-500"
          }`}
        >
          {isBusyLocked && (
            <Lock className="mb-1.5 h-3.5 w-3.5 shrink-0 text-zinc-400" />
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
            className="max-h-40 min-h-[24px] flex-1 resize-none bg-transparent text-xs leading-relaxed text-zinc-900 outline-none placeholder:text-zinc-400 disabled:cursor-not-allowed disabled:text-zinc-400 dark:text-zinc-100 dark:placeholder:text-zinc-500"
          />

          <div className="flex shrink-0 items-center gap-1.5">
            {isBusyLocked && (
              <button
                type="button"
                onClick={() => {
                  setRetryUnlocked(true);
                  setError(null);
                  window.setTimeout(() => textareaRef.current?.focus(), 0);
                }}
                className="inline-flex h-8 items-center gap-1 rounded-lg border border-zinc-300 bg-white px-2.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
              >
                <RotateCw className="h-3 w-3" />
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
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-zinc-900 px-3 text-xs font-medium text-white transition hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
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
