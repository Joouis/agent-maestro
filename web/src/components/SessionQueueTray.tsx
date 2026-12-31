import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  Copy,
  ListOrdered,
  Loader2,
  Pencil,
  Play,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type {
  QueuePauseReason,
  QueuedMessageItem,
  ResumeSessionQueueInput,
  SessionQueueSnapshot,
} from "../types";

export interface SessionQueueTrayProps {
  queue: SessionQueueSnapshot | null;
  disabled?: boolean;
  onUpdateItem: (itemId: string, text: string) => Promise<void>;
  onDeleteItem: (itemId: string) => Promise<void>;
  onReorderItems: (itemIds: string[]) => Promise<void>;
  onResumeQueue: (input?: ResumeSessionQueueInput) => Promise<void>;
  onClearQueue: () => Promise<void>;
  onFocusComposer?: () => void;
}

interface PreservedEdit {
  text: string;
  reason: string;
  copied?: boolean;
}

const iconButtonClass =
  "inline-flex size-7 items-center justify-center rounded-lg text-slate-500 transition hover:bg-slate-200/70 hover:text-slate-800 disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:size-11 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100";

const textActionClass =
  "inline-flex min-h-7 items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:min-h-11";

function pauseReasonSummary(
  pauseReason: QueuePauseReason | undefined,
  lastError: string | undefined,
  backend: SessionQueueSnapshot["backend"],
): string {
  if (lastError) {
    return lastError;
  }
  switch (pauseReason) {
    case "turn_failed":
      return "Queue paused because the last turn failed.";
    case "interrupted":
      return "Queue paused after you stopped the turn.";
    case "session_busy":
      return "Queue paused because this session is open in another window.";
    case "dispatch_failed":
      return "Queue paused because sending the next message failed.";
    case "restarted":
      return "Queue paused after Agent Maestro restarted.";
    case "delivery_uncertain":
      return "Delivery of the next queued message could not be confirmed. Check the conversation before sending it again.";
    case "read_only_owner":
      return "Managed by another running Agent Maestro instance (read-only here).";
    case "native_resumes_on_load":
      return backend === "native"
        ? "Codex has queued messages waiting for this thread."
        : "Queue is paused.";
    default:
      return "Queue is paused.";
  }
}

export function SessionQueueTray({
  queue,
  disabled = false,
  onUpdateItem,
  onDeleteItem,
  onReorderItems,
  onResumeQueue,
  onClearQueue,
  onFocusComposer,
}: SessionQueueTrayProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [preservedEdit, setPreservedEdit] = useState<PreservedEdit | null>(
    null,
  );
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState<{
    seq: number;
    text: string;
  } | null>(null);

  const editInputRef = useRef<HTMLTextAreaElement | null>(null);
  const removeButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const moveButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const pendingFocusRef = useRef<
    | {
        kind: "remove";
        itemId: string;
        fromItems: QueuedMessageItem[] | undefined;
      }
    | {
        kind: "move";
        key: string;
        fromItems: QueuedMessageItem[] | undefined;
        expectedOrder: string[];
      }
    | { kind: "composer"; fromItems: QueuedMessageItem[] | undefined }
    | null
  >(null);
  const prevSessionIdRef = useRef<string | undefined>(queue?.sessionId);
  const activeSessionIdRef = useRef<string | undefined>(queue?.sessionId);
  activeSessionIdRef.current = queue?.sessionId;
  const actionEpochRef = useRef(0);
  const prevCountRef = useRef<number>(queue?.items.length ?? 0);
  const prevPausedRef = useRef<boolean>(queue?.paused ?? false);
  const selfMutatingEditRef = useRef<string | null>(null);
  const announceSeqRef = useRef(0);
  const mountedRef = useRef(true);

  const announce = (text: string) => {
    announceSeqRef.current += 1;
    setAnnouncement({ seq: announceSeqRef.current, text });
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Reset local editor/error state on session change.
  useEffect(() => {
    if (prevSessionIdRef.current !== queue?.sessionId) {
      prevSessionIdRef.current = queue?.sessionId;
      actionEpochRef.current += 1;
      prevCountRef.current = queue?.items.length ?? 0;
      prevPausedRef.current = queue?.paused ?? false;
      setEditingId(null);
      setEditDraft("");
      setPreservedEdit(null);
      setBusyAction(null);
      setActionError(null);
      pendingFocusRef.current = null;
      selfMutatingEditRef.current = null;
    }
  }, [queue?.sessionId, queue?.items.length, queue?.paused]);

  // Announce concise queue state transitions from SSE / HTTP updates.
  useEffect(() => {
    if (!queue) {
      prevCountRef.current = 0;
      prevPausedRef.current = false;
      return;
    }
    const nextCount = queue.items.length;
    const prevCount = prevCountRef.current;
    const nextPaused = queue.paused;
    const prevPaused = prevPausedRef.current;
    prevCountRef.current = nextCount;
    prevPausedRef.current = nextPaused;

    if (nextCount > prevCount) {
      announce(`Message queued (${nextCount} in queue)`);
    } else if (nextCount > 0 && nextPaused && !prevPaused) {
      announce("Queue paused");
    } else if (nextCount > 0 && !nextPaused && prevPaused) {
      announce("Queue resumed");
    }
  }, [queue]);

  // Preserve unsaved inline edit if SSE dispatches or removes the item under us.
  useEffect(() => {
    if (!editingId) return;
    if (
      selfMutatingEditRef.current === editingId ||
      selfMutatingEditRef.current === "__clear__"
    ) {
      return;
    }
    const current = queue?.items.find((item) => item.id === editingId);
    if (!current) {
      if (editDraft.trim().length > 0) {
        setPreservedEdit({
          text: editDraft,
          reason:
            "This queued message was sent or removed while you were editing it.",
        });
      }
      setEditingId(null);
      setEditDraft("");
      return;
    }
    if (current.status === "dispatching" || !current.editable) {
      if (editDraft.trim().length > 0 && editDraft !== current.text) {
        setPreservedEdit({
          text: editDraft,
          reason:
            "This queued message started sending while you were editing it.",
        });
      }
      setEditingId(null);
      setEditDraft("");
    }
  }, [editingId, editDraft, queue]);

  useEffect(() => {
    if (editingId) {
      editInputRef.current?.focus();
    }
  }, [editingId]);

  // Restore focus after delete / reorder / clear once the updated list renders
  // and the action is no longer busy (controls re-enabled).
  useEffect(() => {
    const target = pendingFocusRef.current;
    if (!target || target.fromItems === queue?.items) return;
    if (busyAction !== null) return;
    if (target.kind === "move") {
      const currentIds = (queue?.items ?? []).map((entry) => entry.id);
      const matchesExpected =
        currentIds.length === target.expectedOrder.length &&
        currentIds.every((id, idx) => id === target.expectedOrder[idx]);
      if (!matchesExpected) {
        return;
      }
      const btn = moveButtonRefs.current.get(target.key);
      if (btn && btn.disabled) {
        return;
      }
      pendingFocusRef.current = null;
      if (btn) {
        btn.focus();
      }
      return;
    }
    pendingFocusRef.current = null;
    if (target.kind === "composer") {
      onFocusComposer?.();
      return;
    }
    if (target.kind === "remove") {
      const btn = removeButtonRefs.current.get(target.itemId);
      if (btn && !btn.disabled) {
        btn.focus();
      } else {
        onFocusComposer?.();
      }
    }
  }, [queue?.items, busyAction, onFocusComposer]);

  const items = queue?.items ?? [];
  const hasVisibleContent =
    items.length > 0 || Boolean(queue?.error) || Boolean(preservedEdit);

  if (!hasVisibleContent) {
    return (
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
      >
        {announcement && (
          <span key={announcement.seq}>{announcement.text}</span>
        )}
      </div>
    );
  }

  const writable = Boolean(queue?.writable) && !disabled;
  const isBusy = busyAction !== null;
  const hasDispatching = items.some((item) => item.status === "dispatching");
  const headItem: QueuedMessageItem | undefined = items[0];
  const headUncertain = Boolean(headItem?.deliveryUncertain);
  const showPausedBanner =
    Boolean(queue?.paused || headUncertain) && items.length > 0;
  const showContinueButton =
    Boolean(queue?.canResume) && writable && !headUncertain;
  const continueLabel = queue?.backend === "native" ? "Start next" : "Continue";

  const runAction = async (
    actionKey: string,
    fn: () => Promise<void>,
    onSuccess?: () => void,
    onError?: () => void,
  ) => {
    if (busyAction !== null) return;
    const originSessionId = queue?.sessionId;
    const originEpoch = ++actionEpochRef.current;
    const isStillActive = () =>
      mountedRef.current &&
      activeSessionIdRef.current === originSessionId &&
      actionEpochRef.current === originEpoch;
    setBusyAction(actionKey);
    setActionError(null);
    try {
      await fn();
      if (isStillActive()) {
        onSuccess?.();
      }
    } catch (err) {
      if (isStillActive()) {
        onError?.();
        setActionError(
          err instanceof Error ? err.message : "Queue action failed",
        );
      }
    } finally {
      if (isStillActive()) {
        setBusyAction(null);
      }
    }
  };

  const handleSaveEdit = async (item: QueuedMessageItem) => {
    const trimmed = editDraft.trim();
    if (!trimmed) {
      setActionError("Queued message cannot be empty.");
      return;
    }
    if (trimmed === item.text) {
      setEditingId(null);
      setEditDraft("");
      return;
    }
    await runAction(
      `edit:${item.id}`,
      () => onUpdateItem(item.id, trimmed),
      () => {
        setEditingId(null);
        setEditDraft("");
      },
    );
  };

  const handleDelete = async (item: QueuedMessageItem, index: number) => {
    const nextNeighbor = items[index + 1]?.id ?? items[index - 1]?.id;
    const wasEditingThis = editingId === item.id;
    const nextFocusTarget = nextNeighbor
      ? ({
          kind: "remove",
          itemId: nextNeighbor,
          fromItems: queue?.items,
        } as const)
      : ({ kind: "composer", fromItems: queue?.items } as const);
    await runAction(
      `delete:${item.id}`,
      async () => {
        if (wasEditingThis) {
          selfMutatingEditRef.current = item.id;
        }
        pendingFocusRef.current = nextFocusTarget;
        await onDeleteItem(item.id);
      },
      () => {
        selfMutatingEditRef.current = null;
        if (wasEditingThis) {
          setEditingId(null);
          setEditDraft("");
        }
        announce("Queued message removed");
      },
      () => {
        selfMutatingEditRef.current = null;
        pendingFocusRef.current = null;
      },
    );
  };

  const handleMove = async (index: number, direction: -1 | 1) => {
    const targetIndex = index + direction;
    if (targetIndex < 0 || targetIndex >= items.length) return;
    const item = items[index];
    const nextOrder = items.map((entry) => entry.id);
    [nextOrder[index], nextOrder[targetIndex]] = [
      nextOrder[targetIndex],
      nextOrder[index],
    ];
    const preferUp =
      direction === -1 ? targetIndex > 0 : targetIndex === items.length - 1;
    const focusKey = `${item.id}:${preferUp ? "up" : "down"}`;
    const nextFocusTarget = {
      kind: "move",
      key: focusKey,
      fromItems: queue?.items,
      expectedOrder: nextOrder,
    } as const;
    await runAction(
      `move:${item.id}`,
      async () => {
        pendingFocusRef.current = nextFocusTarget;
        await onReorderItems(nextOrder);
      },
      undefined,
      () => {
        pendingFocusRef.current = null;
      },
    );
  };

  const handleClear = async () => {
    const hadEdit = Boolean(editingId);
    const nextFocusTarget = {
      kind: "composer",
      fromItems: queue?.items,
    } as const;
    await runAction(
      "clear",
      async () => {
        if (hadEdit) {
          selfMutatingEditRef.current = "__clear__";
        }
        pendingFocusRef.current = nextFocusTarget;
        await onClearQueue();
      },
      () => {
        selfMutatingEditRef.current = null;
        setEditingId(null);
        setEditDraft("");
        announce("Queue cleared");
      },
      () => {
        selfMutatingEditRef.current = null;
        pendingFocusRef.current = null;
      },
    );
  };

  const handleResume = async (input?: ResumeSessionQueueInput) => {
    const wasPaused = Boolean(queue?.paused);
    await runAction(
      "resume",
      () => onResumeQueue(input),
      () => {
        // When `queue.paused` transitions `true -> false`, the state-transition
        // effect already announces "Queue resumed"; announce here only when the
        // queue was not marked paused (e.g. idle loaded Codex Start next).
        if (!wasPaused) {
          announce("Queue resumed");
        }
      },
    );
  };

  const handleCopyPreserved = async () => {
    if (!preservedEdit) return;
    const writeText = navigator.clipboard?.writeText;
    if (typeof writeText !== "function") {
      setActionError("Could not copy text to clipboard.");
      return;
    }
    try {
      await writeText.call(navigator.clipboard, preservedEdit.text);
      if (mountedRef.current) {
        setPreservedEdit((prev) => (prev ? { ...prev, copied: true } : null));
      }
    } catch {
      if (mountedRef.current) {
        setActionError("Could not copy text to clipboard.");
      }
    }
  };

  return (
    <div className="pointer-events-none px-3 pb-2 md:px-6">
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
      >
        {announcement && (
          <span key={announcement.seq}>{announcement.text}</span>
        )}
      </div>

      <section
        aria-label="Queued messages"
        data-testid="session-queue-tray"
        className="pointer-events-auto mx-auto max-w-[46rem] rounded-2xl border border-slate-200 bg-white/95 shadow-xs dark:border-slate-700/80 dark:bg-slate-900/95"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-3 py-1.5 text-xs dark:border-slate-800">
          <div className="flex min-w-0 items-center gap-1.5 font-medium text-slate-700 dark:text-slate-200">
            <ListOrdered
              aria-hidden="true"
              className="size-3.5 shrink-0 text-indigo-600 dark:text-indigo-400"
            />
            <span>
              Queued ({items.length})
              {queue?.backend === "native" ? " · Codex queue" : ""}
            </span>
            {queue?.paused && items.length > 0 && (
              <span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-950/80 dark:text-amber-200">
                Paused
              </span>
            )}
          </div>

          <div className="flex items-center gap-1">
            {showContinueButton && (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleResume()}
                className={`${textActionClass} bg-indigo-600 text-white hover:bg-indigo-700 dark:bg-indigo-500 dark:hover:bg-indigo-400`}
              >
                {busyAction === "resume" ? (
                  <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />
                ) : (
                  <Play className="size-3 fill-current" />
                )}
                <span>{continueLabel}</span>
              </button>
            )}
            {items.length > 0 && writable && (
              <button
                type="button"
                disabled={isBusy || hasDispatching}
                onClick={() => void handleClear()}
                className={`${textActionClass} text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white`}
              >
                Clear
              </button>
            )}
          </div>
        </div>

        {showPausedBanner && queue && (
          <div
            role={headUncertain ? "alert" : "status"}
            data-testid="queue-paused-banner"
            className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-200/80 bg-amber-50/90 px-3 py-2 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/60 dark:text-amber-200"
          >
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <AlertTriangle
                aria-hidden="true"
                className="mt-0.5 size-3.5 shrink-0"
              />
              <span className="min-w-0 flex-1 break-words">
                {pauseReasonSummary(
                  queue.pauseReason,
                  queue.lastError,
                  queue.backend,
                )}
              </span>
            </div>
            {headUncertain && headItem && writable && (
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void handleDelete(headItem, 0)}
                  className={`${textActionClass} border border-amber-300 bg-white text-amber-900 hover:bg-amber-100/70 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100 dark:hover:bg-amber-900/70`}
                >
                  Dismiss
                </button>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() =>
                    void handleResume({
                      confirmUncertainHead: true,
                      expectedUncertainItemId: headItem.id,
                    })
                  }
                  className={`${textActionClass} bg-amber-700 text-white hover:bg-amber-800 dark:bg-amber-600 dark:hover:bg-amber-500`}
                >
                  Send again
                </button>
              </div>
            )}
          </div>
        )}

        {preservedEdit && (
          <div
            role="alert"
            data-testid="queue-preserved-edit"
            className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-200/80 bg-amber-50/90 px-3 py-2 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/60 dark:text-amber-200"
          >
            <div className="min-w-0 flex-1">
              <p className="font-medium">{preservedEdit.reason}</p>
              <p className="mt-0.5 line-clamp-2 break-words text-amber-800/90 dark:text-amber-300/90">
                {preservedEdit.text}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => void handleCopyPreserved()}
                className={`${textActionClass} border border-amber-300 bg-white text-amber-900 hover:bg-amber-100/70 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100`}
              >
                {preservedEdit.copied ? (
                  <>
                    <Check className="size-3" />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="size-3" />
                    <span>Copy</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => setPreservedEdit(null)}
                className={`${textActionClass} text-amber-900 hover:bg-amber-100/70 dark:text-amber-200 dark:hover:bg-amber-900/60`}
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {(actionError || queue?.error) && (
          <div
            role="alert"
            className="flex items-start justify-between gap-2 border-b border-red-200/80 bg-red-50/90 px-3 py-2 text-xs text-red-800 dark:border-red-900/60 dark:bg-red-950/60 dark:text-red-200"
          >
            <div className="flex min-w-0 flex-1 items-start gap-1.5">
              <AlertCircle
                aria-hidden="true"
                className="mt-0.5 size-3.5 shrink-0"
              />
              <span className="min-w-0 flex-1 break-words">
                {actionError ?? queue?.error}
              </span>
            </div>
            {actionError && (
              <button
                type="button"
                aria-label="Dismiss queue error"
                onClick={() => setActionError(null)}
                className={iconButtonClass}
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>
        )}

        {items.length > 0 && (
          <ol className="max-h-44 divide-y divide-slate-100 overflow-y-auto dark:divide-slate-800">
            {items.map((item, index) => {
              const isEditing = editingId === item.id;
              const isDispatching = item.status === "dispatching";
              const itemMutable = writable && !isDispatching && !isBusy;
              const canEditItem = itemMutable && item.editable;
              const canMoveUp = itemMutable && !hasDispatching && index > 0;
              const canMoveDown =
                itemMutable && !hasDispatching && index < items.length - 1;

              return (
                <li
                  key={item.id}
                  data-queue-item-id={item.id}
                  className="px-3 py-2 text-xs"
                >
                  {isEditing ? (
                    <div className="space-y-2">
                      <textarea
                        ref={editInputRef}
                        rows={2}
                        disabled={isBusy}
                        aria-label={`Edit queued message ${index + 1}`}
                        value={editDraft}
                        onChange={(e) => setEditDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (isBusy) {
                            return;
                          }
                          if (e.key === "Escape") {
                            e.preventDefault();
                            setEditingId(null);
                            setEditDraft("");
                          } else if (
                            (e.metaKey || e.ctrlKey) &&
                            e.key === "Enter"
                          ) {
                            e.preventDefault();
                            void handleSaveEdit(item);
                          }
                        }}
                        className="w-full resize-y rounded-lg border border-indigo-400 bg-white px-2.5 py-1.5 text-xs leading-5 text-slate-900 outline-none disabled:cursor-not-allowed disabled:opacity-60 dark:border-indigo-500/70 dark:bg-slate-950 dark:text-slate-100"
                      />
                      <div className="flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => {
                            setEditingId(null);
                            setEditDraft("");
                          }}
                          className={`${textActionClass} text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800`}
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          disabled={isBusy || !editDraft.trim()}
                          onClick={() => void handleSaveEdit(item)}
                          className={`${textActionClass} bg-indigo-600 text-white hover:bg-indigo-700 dark:bg-indigo-500 dark:hover:bg-indigo-400`}
                        >
                          {busyAction === `edit:${item.id}` ? (
                            <Loader2 className="size-3 animate-spin motion-reduce:animate-none" />
                          ) : (
                            <Check className="size-3" />
                          )}
                          <span>Save</span>
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-start gap-2">
                      <span className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-slate-100 text-[11px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                        {index + 1}
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="line-clamp-3 break-words whitespace-pre-wrap text-slate-800 dark:text-slate-100">
                          {item.text || "(Non-text queued item)"}
                        </p>
                        {(isDispatching ||
                          item.deliveryUncertain ||
                          item.attachmentSummary) && (
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]">
                            {isDispatching && (
                              <span className="inline-flex items-center gap-1 font-medium text-indigo-600 dark:text-indigo-400">
                                <Loader2 className="size-3 animate-spin motion-reduce:animate-none" />
                                Sending…
                              </span>
                            )}
                            {item.deliveryUncertain && (
                              <span className="font-medium text-amber-700 dark:text-amber-300">
                                Delivery uncertain
                              </span>
                            )}
                            {item.attachmentSummary && (
                              <span className="text-slate-500 dark:text-slate-400">
                                {item.attachmentSummary}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                      {writable && (
                        <div className="flex shrink-0 items-center">
                          {items.length > 1 && (
                            <>
                              <button
                                ref={(el) => {
                                  const key = `${item.id}:up`;
                                  if (el) moveButtonRefs.current.set(key, el);
                                  else moveButtonRefs.current.delete(key);
                                }}
                                type="button"
                                disabled={!canMoveUp}
                                aria-label={`Move queued message ${index + 1} up`}
                                title="Move up"
                                onClick={() => void handleMove(index, -1)}
                                className={iconButtonClass}
                              >
                                <ArrowUp className="size-3.5" />
                              </button>
                              <button
                                ref={(el) => {
                                  const key = `${item.id}:down`;
                                  if (el) moveButtonRefs.current.set(key, el);
                                  else moveButtonRefs.current.delete(key);
                                }}
                                type="button"
                                disabled={!canMoveDown}
                                aria-label={`Move queued message ${index + 1} down`}
                                title="Move down"
                                onClick={() => void handleMove(index, 1)}
                                className={iconButtonClass}
                              >
                                <ArrowDown className="size-3.5" />
                              </button>
                            </>
                          )}
                          {item.editable && (
                            <button
                              type="button"
                              disabled={!canEditItem}
                              aria-label={`Edit queued message ${index + 1}`}
                              title="Edit"
                              onClick={() => {
                                setActionError(null);
                                setEditingId(item.id);
                                setEditDraft(item.text);
                              }}
                              className={iconButtonClass}
                            >
                              <Pencil className="size-3.5" />
                            </button>
                          )}
                          <button
                            ref={(el) => {
                              if (el) removeButtonRefs.current.set(item.id, el);
                              else removeButtonRefs.current.delete(item.id);
                            }}
                            type="button"
                            disabled={!itemMutable}
                            aria-label={`Remove queued message ${index + 1}`}
                            title="Remove"
                            onClick={() => void handleDelete(item, index)}
                            className={iconButtonClass}
                          >
                            <Trash2 className="size-3.5" />
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </section>
    </div>
  );
}
