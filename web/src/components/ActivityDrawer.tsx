import {
  Activity,
  ArrowRight,
  Bot,
  CheckCircle2,
  ChevronRight,
  Clock,
  CornerDownRight,
  FileText,
  HelpCircle,
  Layers,
  Loader2,
  MessageCircleQuestion,
  ShieldCheck,
  Square,
  Terminal,
  X,
  XCircle,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type {
  PendingInteraction,
  SessionTask,
  SessionTaskKind,
  SessionTaskSnapshot,
  UnifiedSession,
} from "../types";
import type { TaskTranscriptTarget } from "./TranscriptItem";
import { acquireAppRootInert } from "./modalRootInert";
import {
  formatCompactTokenCount,
  formatElapsedDuration,
  useElapsedNow,
} from "./useElapsedTicker";

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

export interface HeaderTaskCounts {
  activeCount: number;
  unknownCount: number;
  finishedCount: number;
  childPendingCount: number;
  totalCount: number;
}

export function formatCappedCount(count: number): string {
  return count > 9 ? "9+" : String(count);
}

export function formatRuntimeActivityBreakdown(
  backgroundRunning: number,
  subagentsRunning: number,
): string {
  const parts: string[] = [];
  if (subagentsRunning > 0) {
    parts.push(
      `${subagentsRunning} ${subagentsRunning === 1 ? "subagent" : "subagents"} running`,
    );
  }
  if (backgroundRunning > 0) {
    parts.push(
      `${backgroundRunning} background ${backgroundRunning === 1 ? "command" : "commands"}`,
    );
  }
  return parts.join(", ");
}

/**
 * Derive conversation-header activity counts from the live `SessionTaskSnapshot`
 * when available, falling back to `session.activity` before `task_state` arrives.
 * When `runtimeLive` is false (disconnected stream or unreachable owner host),
 * cached `"runtime"` active counts are downgraded to unverified `"unknown"`.
 */
export function summarizeHeaderTasks(
  session: UnifiedSession | null,
  taskSnapshot: SessionTaskSnapshot | null | undefined,
  pendingInteractions: readonly PendingInteraction[],
  runtimeLive = true,
): HeaderTaskCounts {
  const childPendingCount = pendingInteractions.filter((p) =>
    Boolean(p.origin),
  ).length;
  if (taskSnapshot && (!session || taskSnapshot.sessionId === session.id)) {
    const rawRuntimeActive =
      taskSnapshot.counts.evidence === "runtime"
        ? taskSnapshot.counts.backgroundRunning +
          taskSnapshot.counts.subagentsRunning
        : 0;
    const activeCount = runtimeLive ? rawRuntimeActive : 0;
    const unknownCount =
      taskSnapshot.counts.unknown + (runtimeLive ? 0 : rawRuntimeActive);
    const listedFinished = taskSnapshot.tasks.filter(
      (t) => t.state !== "running" && t.state !== "unknown",
    ).length;
    const finishedCount =
      listedFinished + (taskSnapshot.truncatedFinished ?? 0);
    return {
      activeCount,
      unknownCount,
      finishedCount,
      childPendingCount,
      totalCount: activeCount + unknownCount + finishedCount,
    };
  }
  const activity = session?.activity;
  const rawRuntimeActive =
    activity?.evidence === "runtime"
      ? activity.backgroundRunning + activity.subagentsRunning
      : 0;
  const activeCount = runtimeLive ? rawRuntimeActive : 0;
  const unknownCount =
    (activity?.unknown ?? 0) + (runtimeLive ? 0 : rawRuntimeActive);
  return {
    activeCount,
    unknownCount,
    finishedCount: 0,
    childPendingCount,
    totalCount: activeCount + unknownCount,
  };
}

export type ActivityDrawerSurfaceMode = "split" | "overlay" | "sheet";

function readSurfaceMode(): ActivityDrawerSurfaceMode {
  if (window.matchMedia("(width < 48rem)").matches) {
    return "sheet";
  }
  if (window.matchMedia("(width >= 80rem)").matches) {
    return "split";
  }
  return "overlay";
}

function useActivityDrawerSurfaceMode(): ActivityDrawerSurfaceMode {
  const [mode, setMode] = useState<ActivityDrawerSurfaceMode>(readSurfaceMode);
  useLayoutEffect(() => {
    const sheetMedia = window.matchMedia("(width < 48rem)");
    const splitMedia = window.matchMedia("(width >= 80rem)");
    const sync = () => {
      if (sheetMedia.matches) setMode("sheet");
      else if (splitMedia.matches) setMode("split");
      else setMode("overlay");
    };
    sheetMedia.addEventListener("change", sync);
    splitMedia.addEventListener("change", sync);
    return () => {
      sheetMedia.removeEventListener("change", sync);
      splitMedia.removeEventListener("change", sync);
    };
  }, []);
  return mode;
}

function taskKindIcon(kind: SessionTaskKind) {
  if (kind === "subagent") {
    return (
      <Bot
        aria-hidden="true"
        className="size-4 shrink-0 text-indigo-600 dark:text-indigo-400"
      />
    );
  }
  if (kind === "timer") {
    return (
      <Clock
        aria-hidden="true"
        className="size-4 shrink-0 text-slate-600 dark:text-slate-300"
      />
    );
  }
  return (
    <Terminal
      aria-hidden="true"
      className="size-4 shrink-0 text-slate-600 dark:text-slate-300"
    />
  );
}

function taskElapsedMs(task: SessionTask, nowMs: number): number | undefined {
  if (task.state !== "running" && task.durationMs !== undefined) {
    return task.durationMs;
  }
  if (!task.startedAt) return undefined;
  const start = Date.parse(task.startedAt);
  if (!Number.isFinite(start)) return undefined;
  if (task.state !== "running") {
    if (!task.endedAt) return undefined;
    const end = Date.parse(task.endedAt);
    if (!Number.isFinite(end)) return undefined;
    return Math.max(0, end - start);
  }
  return Math.max(0, nowMs - start);
}

function finishedOutcomeBadge(task: SessionTask) {
  if (task.state === "completed") {
    return (
      <span className="inline-flex items-center gap-1 rounded-md bg-emerald-50 px-1.5 py-0.5 text-[11px] font-medium text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300">
        <CheckCircle2 aria-hidden="true" className="size-3" />
        Completed
      </span>
    );
  }
  if (task.state === "failed") {
    return (
      <span className="inline-flex items-center gap-1 rounded-md bg-red-50 px-1.5 py-0.5 text-[11px] font-medium text-red-700 dark:bg-red-950/60 dark:text-red-300">
        <XCircle aria-hidden="true" className="size-3" />
        Failed
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-700 dark:bg-slate-800 dark:text-slate-300">
      <Square aria-hidden="true" className="size-2.5" />
      Stopped
    </span>
  );
}

export interface ActivityDrawerProps {
  open: boolean;
  session: UnifiedSession;
  /** Optional subtitle override (e.g. active child subagent label). */
  subtitle?: string;
  /** When viewing a child transcript, accepts `taskSnapshot` even when its `sessionId` is the child's ID. */
  isChildView?: boolean;
  taskSnapshot: SessionTaskSnapshot | null;
  pendingInteractions: PendingInteraction[];
  loadedToolCallIds: ReadonlySet<string>;
  /** Whether the owning session host & live stream are fresh enough to trust `"runtime"` liveness evidence. */
  runtimeLive?: boolean;
  returnFocusTo?: HTMLElement | null;
  onClose: (restoreFocus?: boolean) => void;
  onJumpToCall: (callId: string) => void;
  onJumpToInteraction: (requestId: string) => void;
  onOpenTaskTranscript?: (target: TaskTranscriptTarget) => void;
  onOpenTaskOutput?: (task: SessionTask) => void;
  onStopTask?: (
    task: SessionTask,
    snapshot: SessionTaskSnapshot,
  ) => Promise<void>;
}

export function ActivityDrawer({
  open,
  session,
  subtitle,
  isChildView = false,
  taskSnapshot,
  pendingInteractions,
  loadedToolCallIds,
  runtimeLive = true,
  returnFocusTo,
  onClose,
  onJumpToCall,
  onJumpToInteraction,
  onOpenTaskTranscript,
  onOpenTaskOutput,
  onStopTask,
}: ActivityDrawerProps) {
  const mode = useActivityDrawerSurfaceMode();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const overlayPanelRef = useRef<HTMLDivElement | null>(null);
  const splitAsideRef = useRef<HTMLElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const suppressRestoreOnCloseRef = useRef(false);
  const [finishedOpen, setFinishedOpen] = useState(false);
  const [stoppingTaskKeys, setStoppingTaskKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const [stopErrorsByTaskKey, setStopErrorsByTaskKey] = useState<
    Record<string, string>
  >({});
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Reset collapsed Finished section when switching sessions or child views.
  useEffect(() => {
    setFinishedOpen(false);
  }, [session.id, isChildView, subtitle]);

  const effectiveSnapshot =
    taskSnapshot && (isChildView || taskSnapshot.sessionId === session.id)
      ? taskSnapshot
      : null;
  const stopScopePrefix = `${effectiveSnapshot?.sessionId ?? session.id}:`;

  const {
    runningTasks,
    unknownTasks,
    finishedTasks,
    childPendingInteractions,
    extraRuntimeBackground,
    extraRuntimeSubagents,
    effectiveUnknownTotal,
  } = useMemo(() => {
    const childPending = pendingInteractions.filter((p) => Boolean(p.origin));
    const tasks = effectiveSnapshot?.tasks ?? [];
    const running: SessionTask[] = [];
    const unknown: SessionTask[] = [];
    const finished: SessionTask[] = [];
    for (const task of tasks) {
      if (
        runtimeLive &&
        task.state === "running" &&
        task.stateEvidence === "runtime"
      ) {
        running.push(task);
      } else if (task.state === "unknown" || task.state === "running") {
        unknown.push(task);
      } else {
        finished.push(task);
      }
    }
    const counts =
      effectiveSnapshot?.counts ?? (isChildView ? undefined : session.activity);
    const rawRuntimeBg =
      counts?.evidence === "runtime" ? counts.backgroundRunning : 0;
    const rawRuntimeSub =
      counts?.evidence === "runtime" ? counts.subagentsRunning : 0;
    const listedRunningBg = running.filter((t) => t.kind !== "subagent").length;
    const listedRunningSub = running.filter(
      (t) => t.kind === "subagent",
    ).length;
    const extraBg = runtimeLive
      ? Math.max(0, rawRuntimeBg - listedRunningBg)
      : 0;
    const extraSub = runtimeLive
      ? Math.max(0, rawRuntimeSub - listedRunningSub)
      : 0;
    const unknownTotal =
      (counts?.unknown ?? 0) + (runtimeLive ? 0 : rawRuntimeBg + rawRuntimeSub);
    return {
      runningTasks: running,
      unknownTasks: unknown,
      finishedTasks: finished,
      childPendingInteractions: childPending,
      extraRuntimeBackground: extraBg,
      extraRuntimeSubagents: extraSub,
      effectiveUnknownTotal: unknownTotal,
    };
  }, [
    effectiveSnapshot,
    isChildView,
    pendingInteractions,
    runtimeLive,
    session.activity,
  ]);

  const rawTruncatedActive = effectiveSnapshot?.truncatedActive ?? 0;
  const truncatedActive = runtimeLive ? rawTruncatedActive : 0;
  const truncatedUnknown =
    (effectiveSnapshot?.truncatedUnknown ?? 0) +
    (runtimeLive ? 0 : rawTruncatedActive);
  const truncatedFinished = effectiveSnapshot?.truncatedFinished ?? 0;
  const totalFinishedCount = finishedTasks.length + truncatedFinished;

  // Exclude overflow already accounted for by `truncatedActive` so count-only
  // fallback rows represent genuinely unindexed runtime work (e.g. Claude's
  // `pendingBackgroundAgentCount` before a subagent record hits disk).
  const unindexedRuntimeBg = Math.max(
    0,
    extraRuntimeBackground - truncatedActive,
  );
  const remainingTruncatedForSub = Math.max(
    0,
    truncatedActive - extraRuntimeBackground,
  );
  const unindexedRuntimeSub = Math.max(
    0,
    extraRuntimeSubagents - remainingTruncatedForSub,
  );
  const unindexedUnknown = Math.max(
    0,
    effectiveUnknownTotal - unknownTasks.length - truncatedUnknown,
  );

  const hasLiveRunning = open && runningTasks.length > 0;
  const nowMs = useElapsedNow(hasLiveRunning);

  const closeAndRestore = (restoreFocus: boolean) => {
    suppressRestoreOnCloseRef.current = !restoreFocus;
    if (mode === "sheet") {
      dialogRef.current?.close?.();
    } else if (mode === "split" && restoreFocus) {
      const target = returnFocusRef.current ?? returnFocusTo ?? null;
      returnFocusRef.current = null;
      if (target?.isConnected) {
        target.focus({ preventScroll: true });
      }
    }
    onClose(restoreFocus);
  };

  // Close the modal surface synchronously BEFORE focusing or scrolling the
  // transcript target so native `<dialog>` top-layer and focus restoration
  // never fight the target action.
  const runCloseBeforeNavigate = (navigate: () => void) => {
    if (mode === "sheet" || mode === "overlay") {
      suppressRestoreOnCloseRef.current = true;
      if (mode === "sheet") {
        dialogRef.current?.close?.();
      }
      onClose(false);
      window.requestAnimationFrame(() => {
        navigate();
      });
      return;
    }
    navigate();
  };

  // Manage mobile native `<dialog>` bottom sheet lifecycle & focus restoration.
  useLayoutEffect(() => {
    if (!open || mode !== "sheet") return;
    suppressRestoreOnCloseRef.current = false;
    returnFocusRef.current =
      returnFocusTo ??
      (document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body
        ? document.activeElement
        : null);
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (dialog.showModal) {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.open = true;
    }
    closeButtonRef.current?.focus({ preventScroll: true });
    return () => {
      dialog.close?.();
      const target = returnFocusRef.current;
      returnFocusRef.current = null;
      if (!suppressRestoreOnCloseRef.current && target?.isConnected) {
        target.focus({ preventScroll: true });
      }
    };
  }, [open, mode, returnFocusTo]);

  // Manage overlay drawer: #root inert, Tab focus trap, Escape dismissal & focus restoration.
  useLayoutEffect(() => {
    if (!open || mode !== "overlay") return;
    suppressRestoreOnCloseRef.current = false;
    returnFocusRef.current =
      returnFocusTo ??
      (document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body
        ? document.activeElement
        : null);
    const releaseInert = acquireAppRootInert();
    closeButtonRef.current?.focus({ preventScroll: true });
    const isTopmostModal = () => {
      if (document.querySelector("dialog[open]")) {
        return false;
      }
      const panel = overlayPanelRef.current;
      if (!panel) return false;
      const openModals = Array.from(
        document.querySelectorAll<HTMLElement>('[aria-modal="true"]'),
      );
      return openModals.length === 0 || openModals.at(-1) === panel;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isTopmostModal()) {
        return;
      }
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        onCloseRef.current(true);
        return;
      }
      if (event.key !== "Tab") {
        return;
      }
      const container = overlayPanelRef.current;
      if (!container) {
        return;
      }
      const focusables = Array.from(
        container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
      );
      if (focusables.length === 0) {
        event.preventDefault();
        container.focus({ preventScroll: true });
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (event.shiftKey) {
        if (
          !container.contains(active) ||
          active === container ||
          active === first
        ) {
          event.preventDefault();
          last.focus({ preventScroll: true });
        }
      } else if (
        !container.contains(active) ||
        active === container ||
        active === last
      ) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      releaseInert();
      const target = returnFocusRef.current;
      returnFocusRef.current = null;
      if (!suppressRestoreOnCloseRef.current && target?.isConnected) {
        target.focus({ preventScroll: true });
      }
    };
  }, [open, mode, returnFocusTo]);

  // Wide split pane: track return-focus trigger and allow Escape dismissal when
  // no modal dialog or #root-inert portal modal is open.
  useLayoutEffect(() => {
    if (!open || mode !== "split") return;
    returnFocusRef.current =
      returnFocusTo ??
      (document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body
        ? document.activeElement
        : null);
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !document.getElementById("root")?.inert &&
        !document.querySelector('dialog[open], [role="menu"]')
      ) {
        event.preventDefault();
        const focusWasInside = Boolean(
          splitAsideRef.current &&
          document.activeElement instanceof Node &&
          splitAsideRef.current.contains(document.activeElement),
        );
        if (focusWasInside) {
          const target = returnFocusRef.current;
          returnFocusRef.current = null;
          if (target?.isConnected) {
            target.focus({ preventScroll: true });
          }
        }
        onCloseRef.current(focusWasInside);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, mode, returnFocusTo]);

  if (!open) return null;

  const hasActiveOrUnknownSection =
    runningTasks.length > 0 ||
    unknownTasks.length > 0 ||
    unindexedRuntimeBg > 0 ||
    unindexedRuntimeSub > 0 ||
    unindexedUnknown > 0 ||
    truncatedActive > 0 ||
    truncatedUnknown > 0;

  const hasAnyContent =
    childPendingInteractions.length > 0 ||
    hasActiveOrUnknownSection ||
    totalFinishedCount > 0;

  const touchButtonClass =
    mode === "sheet"
      ? "inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
      : "inline-flex min-h-8 items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800";

  const stopButtonClass =
    mode === "sheet"
      ? "inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-red-200 bg-red-50/70 px-3 py-2 text-xs font-medium text-red-700 transition-colors hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-60 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300 dark:hover:bg-red-950/70"
      : "inline-flex min-h-8 items-center gap-1 rounded-lg border border-red-200 bg-red-50/70 px-2.5 py-1 text-xs font-medium text-red-700 transition-colors hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-60 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300 dark:hover:bg-red-950/70";

  const openTaskOutputFromDrawer = (task: SessionTask) => {
    if (!onOpenTaskOutput || !task.capabilities.readOutput) return;
    runCloseBeforeNavigate(() => onOpenTaskOutput(task));
  };

  const handleStopTaskClick = async (task: SessionTask) => {
    if (!onStopTask || !effectiveSnapshot) {
      return;
    }
    const stopKey = `${effectiveSnapshot.sessionId}:${task.id}`;
    if (stoppingTaskKeys.has(stopKey)) {
      return;
    }
    setStoppingTaskKeys((prev) => {
      const next = new Set(prev);
      next.add(stopKey);
      return next;
    });
    setStopErrorsByTaskKey((prev) => {
      if (!(stopKey in prev)) return prev;
      const next = { ...prev };
      delete next[stopKey];
      return next;
    });
    try {
      await onStopTask(task, effectiveSnapshot);
    } catch (err) {
      if (!mountedRef.current) return;
      const message =
        err instanceof Error && err.message
          ? err.message
          : "Could not stop this task.";
      setStopErrorsByTaskKey((prev) => ({ ...prev, [stopKey]: message }));
    } finally {
      if (!mountedRef.current) return;
      setStoppingTaskKeys((prev) => {
        const next = new Set(prev);
        next.delete(stopKey);
        return next;
      });
    }
  };

  const openTaskFromDrawer = (task: SessionTask) => {
    if (!onOpenTaskTranscript || !task.capabilities.openTranscript) return;
    runCloseBeforeNavigate(() =>
      onOpenTaskTranscript({
        taskId: task.id,
        label: task.label,
        ...(task.detail ? { detail: task.detail } : {}),
        ...(task.childSessionId ? { childSessionId: task.childSessionId } : {}),
        ...(task.originCallId ? { originCallId: task.originCallId } : {}),
      }),
    );
  };

  const drawerHeader = (
    <header className="flex min-h-14 shrink-0 items-center justify-between gap-2 border-b border-slate-200 bg-slate-50/90 px-4 py-2 dark:border-slate-800 dark:bg-slate-900/90">
      <div className="flex min-w-0 items-center gap-2">
        <Activity
          aria-hidden="true"
          className="size-4 shrink-0 text-indigo-600 dark:text-indigo-400"
        />
        <div className="min-w-0">
          <h2 className="truncate text-sm font-semibold text-slate-900 dark:text-slate-100">
            Activity
          </h2>
          <p className="truncate text-[11px] text-slate-500 dark:text-slate-400">
            {subtitle ?? session.title}
          </p>
        </div>
      </div>
      <button
        ref={closeButtonRef}
        type="button"
        aria-label="Close activity"
        title="Close activity"
        onClick={() => closeAndRestore(true)}
        className="grid size-11 shrink-0 place-items-center rounded-lg text-slate-500 transition-colors hover:bg-slate-200/70 hover:text-slate-800 md:size-8 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
      >
        <X className="size-4" />
      </button>
    </header>
  );

  const drawerBody = (
    <div
      data-testid="activity-drawer-body"
      role="region"
      aria-label="Activity list"
      tabIndex={0}
      className={`min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-500/40 ${
        mode === "sheet" ? "pb-[calc(1rem+env(safe-area-inset-bottom))]" : ""
      }`}
    >
      {!hasAnyContent && (
        <p className="py-8 text-center text-xs text-slate-500 dark:text-slate-400">
          No background commands or subagents recorded for this session.
        </p>
      )}

      {childPendingInteractions.length > 0 && (
        <section
          aria-label="Needs you"
          data-testid="activity-section-needs-you"
          className="space-y-2"
        >
          <h3 className="flex items-center justify-between text-[11px] font-semibold tracking-wider text-slate-600 uppercase dark:text-slate-400">
            <span>Needs you</span>
            <span className="tabular-nums">
              {childPendingInteractions.length}
            </span>
          </h3>
          <ul className="space-y-2">
            {childPendingInteractions.map((interaction) => {
              const isQuestion = interaction.kind === "user_input";
              const originLabel = interaction.origin?.label?.trim();
              return (
                <li
                  key={interaction.requestId}
                  className="rounded-xl border border-sky-200/90 bg-sky-50/70 p-3 dark:border-indigo-400/30 dark:bg-indigo-950/30"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-900 dark:text-slate-100">
                        {isQuestion ? (
                          <MessageCircleQuestion
                            aria-hidden="true"
                            className="podium-pending-icon size-3.5 shrink-0"
                          />
                        ) : (
                          <ShieldCheck
                            aria-hidden="true"
                            className="podium-pending-icon size-3.5 shrink-0"
                          />
                        )}
                        <span className="truncate">
                          {originLabel
                            ? `From subagent ${originLabel}`
                            : "From subagent"}
                        </span>
                      </div>
                      <p className="mt-1 line-clamp-2 text-xs text-slate-700 dark:text-slate-300">
                        {interaction.title}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        runCloseBeforeNavigate(() =>
                          onJumpToInteraction(interaction.requestId),
                        )
                      }
                      className={touchButtonClass}
                    >
                      Review
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {hasActiveOrUnknownSection && (
        <section
          aria-label="Active and unverified"
          data-testid="activity-section-active"
          className="space-y-2"
        >
          <h3 className="flex items-center justify-between text-[11px] font-semibold tracking-wider text-slate-600 uppercase dark:text-slate-400">
            <span>Active &amp; unverified</span>
            <span className="tabular-nums">
              {runningTasks.length +
                unindexedRuntimeBg +
                unindexedRuntimeSub +
                truncatedActive +
                unknownTasks.length +
                unindexedUnknown +
                truncatedUnknown}
            </span>
          </h3>
          <ul className="space-y-2">
            {runningTasks.map((task) => {
              const durationMs = taskElapsedMs(task, nowMs);
              const durationText =
                durationMs !== undefined
                  ? `Running · ${formatElapsedDuration(durationMs, { live: true })}`
                  : "Running";
              const canJump = Boolean(
                task.originCallId && loadedToolCallIds.has(task.originCallId),
              );
              const canOpen = Boolean(
                onOpenTaskTranscript && task.capabilities.openTranscript,
              );
              const canReadOutput = Boolean(
                onOpenTaskOutput && task.capabilities.readOutput,
              );
              const canStop = Boolean(
                onStopTask &&
                effectiveSnapshot &&
                runtimeLive &&
                task.capabilities.stop &&
                (task.kind !== "subagent" || Boolean(task.activeChildTurnId)),
              );
              const stopKey = `${stopScopePrefix}${task.id}`;
              const isStopping = stoppingTaskKeys.has(stopKey);
              const stopError = stopErrorsByTaskKey[stopKey];
              return (
                <li
                  key={task.id}
                  data-task-id={task.id}
                  className="rounded-xl border border-emerald-200/80 bg-emerald-50/40 p-3 dark:border-emerald-900/60 dark:bg-emerald-950/20"
                >
                  <div className="flex items-start gap-2.5">
                    <span className="mt-0.5">{taskKindIcon(task.kind)}</span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                        {task.label}
                      </p>
                      {task.detail && (
                        <p className="mt-0.5 truncate font-mono text-[11px] text-slate-600 dark:text-slate-400">
                          {task.detail}
                        </p>
                      )}
                      <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] tabular-nums">
                        <span className="inline-flex items-center gap-1.5 font-medium text-emerald-800 dark:text-emerald-300">
                          <span
                            aria-hidden="true"
                            className="size-1.5 rounded-full bg-emerald-600 motion-safe:animate-pulse dark:bg-emerald-400"
                          />
                          {durationText}
                        </span>
                      </div>
                      {stopError && (
                        <p
                          role="alert"
                          data-testid="activity-stop-error"
                          className="mt-1.5 text-xs text-red-700 wrap-anywhere dark:text-red-300"
                        >
                          {stopError}
                        </p>
                      )}
                      {(canOpen || canReadOutput || canStop || canJump) && (
                        <div className="mt-2 flex flex-wrap items-center gap-1.5">
                          {canOpen && (
                            <button
                              type="button"
                              data-testid="activity-open-transcript"
                              onClick={() => openTaskFromDrawer(task)}
                              className={touchButtonClass}
                            >
                              <span>Open transcript</span>
                              <ArrowRight
                                aria-hidden="true"
                                className="size-3.5"
                              />
                            </button>
                          )}
                          {canReadOutput && (
                            <button
                              type="button"
                              data-testid="activity-view-log"
                              onClick={() => openTaskOutputFromDrawer(task)}
                              className={touchButtonClass}
                            >
                              <FileText
                                aria-hidden="true"
                                className="size-3.5"
                              />
                              <span>View log</span>
                            </button>
                          )}
                          {canStop && (
                            <button
                              type="button"
                              data-testid="activity-stop-task"
                              disabled={isStopping}
                              onClick={() => void handleStopTaskClick(task)}
                              className={stopButtonClass}
                            >
                              {isStopping ? (
                                <Loader2
                                  aria-hidden="true"
                                  className="size-3.5 motion-safe:animate-spin"
                                />
                              ) : (
                                <Square aria-hidden="true" className="size-3" />
                              )}
                              <span>
                                {task.kind === "subagent"
                                  ? "Interrupt turn"
                                  : "Stop"}
                              </span>
                            </button>
                          )}
                          {canJump && (
                            <button
                              type="button"
                              onClick={() =>
                                runCloseBeforeNavigate(() =>
                                  onJumpToCall(task.originCallId!),
                                )
                              }
                              className={touchButtonClass}
                            >
                              <CornerDownRight
                                aria-hidden="true"
                                className="size-3.5"
                              />
                              Jump to call
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}

            {(unindexedRuntimeSub > 0 || unindexedRuntimeBg > 0) && (
              <li
                data-testid="activity-runtime-count-fallback"
                className="rounded-xl border border-emerald-200/70 bg-emerald-50/30 p-3 dark:border-emerald-900/50 dark:bg-emerald-950/15"
              >
                <div className="flex items-start gap-2.5">
                  {unindexedRuntimeSub > 0 && unindexedRuntimeBg > 0 ? (
                    <Layers
                      aria-hidden="true"
                      className="mt-0.5 size-4 shrink-0 text-emerald-700 dark:text-emerald-300"
                    />
                  ) : unindexedRuntimeSub > 0 ? (
                    <Bot
                      aria-hidden="true"
                      className="mt-0.5 size-4 shrink-0 text-indigo-600 dark:text-indigo-400"
                    />
                  ) : (
                    <Terminal
                      aria-hidden="true"
                      className="mt-0.5 size-4 shrink-0 text-slate-600 dark:text-slate-300"
                    />
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                      {formatRuntimeActivityBreakdown(
                        unindexedRuntimeBg,
                        unindexedRuntimeSub,
                      )}
                    </p>
                    <p className="mt-0.5 text-[11px] text-slate-600 dark:text-slate-400">
                      Confirmed active by runtime; details appear as records are
                      written.
                    </p>
                  </div>
                </div>
              </li>
            )}

            {truncatedActive > 0 && (
              <li
                data-testid="activity-truncated-active"
                className="rounded-lg border border-dashed border-slate-200 px-3 py-2 text-[11px] text-slate-600 dark:border-slate-700 dark:text-slate-400"
              >
                +{truncatedActive} more active{" "}
                {truncatedActive === 1 ? "task" : "tasks"} omitted from snapshot
              </li>
            )}

            {unknownTasks.map((task) => {
              const canJump = Boolean(
                task.originCallId && loadedToolCallIds.has(task.originCallId),
              );
              const canOpen = Boolean(
                onOpenTaskTranscript && task.capabilities.openTranscript,
              );
              const canReadOutput = Boolean(
                onOpenTaskOutput && task.capabilities.readOutput,
              );
              return (
                <li
                  key={task.id}
                  data-task-id={task.id}
                  className="rounded-xl border border-amber-200/80 bg-amber-50/40 p-3 dark:border-amber-900/50 dark:bg-amber-950/20"
                >
                  <div className="flex items-start gap-2.5">
                    <span className="mt-0.5">{taskKindIcon(task.kind)}</span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                        {task.label}
                      </p>
                      {task.detail && (
                        <p className="mt-0.5 truncate font-mono text-[11px] text-slate-600 dark:text-slate-400">
                          {task.detail}
                        </p>
                      )}
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] font-medium text-amber-800 dark:text-amber-300">
                        <HelpCircle aria-hidden="true" className="size-3.5" />
                        <span>No completion recorded</span>
                      </div>
                      {(canOpen || canReadOutput || canJump) && (
                        <div className="mt-2 flex flex-wrap items-center gap-1.5">
                          {canOpen && (
                            <button
                              type="button"
                              data-testid="activity-open-transcript"
                              onClick={() => openTaskFromDrawer(task)}
                              className={touchButtonClass}
                            >
                              <span>Open transcript</span>
                              <ArrowRight
                                aria-hidden="true"
                                className="size-3.5"
                              />
                            </button>
                          )}
                          {canReadOutput && (
                            <button
                              type="button"
                              data-testid="activity-view-log"
                              onClick={() => openTaskOutputFromDrawer(task)}
                              className={touchButtonClass}
                            >
                              <FileText
                                aria-hidden="true"
                                className="size-3.5"
                              />
                              <span>View log</span>
                            </button>
                          )}
                          {canJump && (
                            <button
                              type="button"
                              onClick={() =>
                                runCloseBeforeNavigate(() =>
                                  onJumpToCall(task.originCallId!),
                                )
                              }
                              className={touchButtonClass}
                            >
                              <CornerDownRight
                                aria-hidden="true"
                                className="size-3.5"
                              />
                              Jump to call
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}

            {unindexedUnknown > 0 && (
              <li
                data-testid="activity-unknown-count-fallback"
                className="rounded-xl border border-amber-200/80 bg-amber-50/40 p-3 dark:border-amber-900/50 dark:bg-amber-950/20"
              >
                <div className="flex items-start gap-2.5">
                  <HelpCircle
                    aria-hidden="true"
                    className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-300"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                      {unindexedUnknown}{" "}
                      {unindexedUnknown === 1
                        ? "unverified task"
                        : "unverified tasks"}
                    </p>
                    <p className="mt-0.5 text-[11px] text-amber-800 dark:text-amber-300">
                      {runtimeLive
                        ? "No completion recorded; task details appear once the session stream loads."
                        : "Live status is unavailable until the session reconnects."}
                    </p>
                  </div>
                </div>
              </li>
            )}

            {truncatedUnknown > 0 && (
              <li
                data-testid="activity-truncated-unknown"
                className="rounded-lg border border-dashed border-amber-200/80 px-3 py-2 text-[11px] text-amber-800 dark:border-amber-900/60 dark:text-amber-300"
              >
                +{truncatedUnknown} more unverified{" "}
                {truncatedUnknown === 1 ? "task" : "tasks"} omitted from
                snapshot
              </li>
            )}
          </ul>
        </section>
      )}

      {totalFinishedCount > 0 && (
        <section
          aria-label="Finished"
          data-testid="activity-section-finished"
          className="space-y-2"
        >
          <button
            type="button"
            aria-expanded={finishedOpen}
            onClick={() => setFinishedOpen((prev) => !prev)}
            className="flex min-h-11 w-full items-center justify-between gap-2 rounded-xl border border-slate-200/80 bg-slate-50/80 px-3 py-2 text-left text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-100 md:min-h-9 dark:border-slate-800 dark:bg-slate-900/70 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <ChevronRight
                aria-hidden="true"
                className={`size-3.5 shrink-0 transition-transform ${
                  finishedOpen ? "rotate-90" : ""
                }`}
              />
              <span className="tabular-nums">
                Finished · {totalFinishedCount}
              </span>
            </span>
            {truncatedFinished > 0 && (
              <span className="shrink-0 text-[11px] font-normal text-slate-500 tabular-nums dark:text-slate-400">
                +{truncatedFinished} older omitted
              </span>
            )}
          </button>

          {finishedOpen && (
            <ul className="space-y-2">
              {finishedTasks.map((task) => {
                const durationMs = taskElapsedMs(task, nowMs);
                const canJump = Boolean(
                  task.originCallId && loadedToolCallIds.has(task.originCallId),
                );
                const canOpen = Boolean(
                  onOpenTaskTranscript && task.capabilities.openTranscript,
                );
                const canReadOutput = Boolean(
                  onOpenTaskOutput && task.capabilities.readOutput,
                );
                const metaParts: string[] = [];
                if (task.exitCode !== undefined) {
                  metaParts.push(`exit ${task.exitCode}`);
                }
                if (durationMs !== undefined) {
                  metaParts.push(formatElapsedDuration(durationMs));
                }
                if (task.usage?.toolCalls !== undefined) {
                  metaParts.push(
                    `${task.usage.toolCalls} ${task.usage.toolCalls === 1 ? "tool" : "tools"}`,
                  );
                }
                if (task.usage?.tokens !== undefined) {
                  metaParts.push(
                    `${formatCompactTokenCount(task.usage.tokens)} tokens`,
                  );
                }
                return (
                  <li
                    key={task.id}
                    data-task-id={task.id}
                    className="rounded-xl border border-slate-200/80 bg-white p-3 dark:border-slate-800 dark:bg-slate-900/50"
                  >
                    <div className="flex items-start gap-2.5">
                      <span className="mt-0.5">{taskKindIcon(task.kind)}</span>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                          {task.label}
                        </p>
                        {task.detail && (
                          <p className="mt-0.5 truncate font-mono text-[11px] text-slate-600 dark:text-slate-400">
                            {task.detail}
                          </p>
                        )}
                        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-600 tabular-nums dark:text-slate-400">
                          {finishedOutcomeBadge(task)}
                          {metaParts.length > 0 && (
                            <span>{metaParts.join(" · ")}</span>
                          )}
                        </div>
                        {task.resultSummary && (
                          <p className="mt-1.5 line-clamp-3 text-xs leading-relaxed text-slate-600 wrap-anywhere dark:text-slate-300">
                            {task.resultSummary}
                          </p>
                        )}
                        {(canOpen || canReadOutput || canJump) && (
                          <div className="mt-2 flex flex-wrap items-center gap-1.5">
                            {canOpen && (
                              <button
                                type="button"
                                data-testid="activity-open-transcript"
                                onClick={() => openTaskFromDrawer(task)}
                                className={touchButtonClass}
                              >
                                <span>Open transcript</span>
                                <ArrowRight
                                  aria-hidden="true"
                                  className="size-3.5"
                                />
                              </button>
                            )}
                            {canReadOutput && (
                              <button
                                type="button"
                                data-testid="activity-view-log"
                                onClick={() => openTaskOutputFromDrawer(task)}
                                className={touchButtonClass}
                              >
                                <FileText
                                  aria-hidden="true"
                                  className="size-3.5"
                                />
                                <span>View log</span>
                              </button>
                            )}
                            {canJump && (
                              <button
                                type="button"
                                onClick={() =>
                                  runCloseBeforeNavigate(() =>
                                    onJumpToCall(task.originCallId!),
                                  )
                                }
                                className={touchButtonClass}
                              >
                                <CornerDownRight
                                  aria-hidden="true"
                                  className="size-3.5"
                                />
                                Jump to call
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  </li>
                );
              })}
              {truncatedFinished > 0 && (
                <li
                  data-testid="activity-truncated-finished"
                  className="rounded-lg border border-dashed border-slate-200 px-3 py-2 text-[11px] text-slate-500 dark:border-slate-700 dark:text-slate-400"
                >
                  +{truncatedFinished} older finished{" "}
                  {truncatedFinished === 1 ? "task" : "tasks"} omitted
                </li>
              )}
            </ul>
          )}
        </section>
      )}
    </div>
  );

  if (mode === "split") {
    return (
      <aside
        ref={splitAsideRef}
        aria-label="Session activity"
        data-testid="activity-drawer"
        data-surface-mode="split"
        className="flex h-full w-[22.5rem] shrink-0 flex-col border-l border-slate-200 bg-white text-slate-900 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-100"
      >
        {drawerHeader}
        {drawerBody}
      </aside>
    );
  }

  if (mode === "overlay") {
    return createPortal(
      <div
        data-testid="activity-drawer-backdrop"
        className="fixed inset-0 z-40 flex justify-end bg-slate-950/35"
        onClick={(event) => {
          if (event.target === event.currentTarget) {
            closeAndRestore(true);
          }
        }}
      >
        <div
          ref={overlayPanelRef}
          tabIndex={-1}
          role="dialog"
          aria-modal="true"
          aria-label="Session activity"
          data-testid="activity-drawer"
          data-surface-mode="overlay"
          className="flex h-full w-full max-w-[22.5rem] flex-col border-l border-slate-200 bg-white text-slate-900 shadow-2xl outline-none dark:border-slate-800 dark:bg-slate-950 dark:text-slate-100"
        >
          {drawerHeader}
          {drawerBody}
        </div>
      </div>,
      document.body,
    );
  }

  return createPortal(
    <dialog
      ref={dialogRef}
      aria-label="Session activity"
      data-testid="activity-drawer"
      data-surface-mode="sheet"
      onCancel={(event) => {
        event.preventDefault();
        closeAndRestore(true);
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          closeAndRestore(true);
        }
      }}
      className="fixed inset-x-0 top-auto bottom-0 m-0 flex max-h-[85dvh] w-full max-w-none flex-col overflow-hidden rounded-t-2xl bg-white p-0 text-slate-900 shadow-2xl ring-1 ring-slate-200 backdrop:bg-slate-950/45 dark:bg-slate-950 dark:text-slate-100 dark:ring-slate-700"
    >
      {drawerHeader}
      {drawerBody}
    </dialog>,
    document.body,
  );
}
