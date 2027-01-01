import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  Copy,
  FilePenLine,
  FileText,
  FolderLock,
  FolderOpen,
  Globe,
  ImageIcon,
  Loader2,
  Monitor,
  RefreshCw,
  ShieldAlert,
  Terminal,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  ApiError,
  type FilePreview,
  fetchPreview,
  fetchTaskOutput,
  isAuthOrOriginError,
  updateWorkspaceAccess,
} from "../api";
import type { ResolvedTheme } from "../theme";
import {
  type SessionTaskSnapshot,
  type TaskOutputResult,
  getEndpointIdFromSessionId,
} from "../types";
import { copyTextToClipboard } from "../utils/clipboard";
import { MarkdownContent } from "./MarkdownContent";
import { PreviewSource } from "./PreviewSource";
import { VisualizationFrame } from "./VisualizationFrame";
import { type PreviewLink, PreviewLinks } from "./previewLinks";
import { staticPreview } from "./staticPreview";
import { useNarrowLayout } from "./useNarrowLayout";

interface Entry {
  id: number;
  scope: string;
  link: PreviewLink;
  scroll?: number;
}

export function useResourcePreview(scope: string | undefined) {
  const [stack, setStack] = useState<Entry[]>([]);
  const narrow = useNarrowLayout();
  const serial = useRef(0);
  const focus = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    setStack([]);
  }, [scope]);
  const open = useCallback(
    (link: PreviewLink, scroll?: number) => {
      if (!scope || (link.kind === "file" && !link.path)) return;
      const entry = { scope, link, id: ++serial.current };
      if (scroll === undefined)
        focus.current = document.activeElement as HTMLElement;
      setStack((prev) =>
        scroll === undefined
          ? [entry]
          : [...prev.slice(0, -1), { ...prev[prev.length - 1], scroll }, entry],
      );
    },
    [scope],
  );
  const pop = useCallback(() => setStack((prev) => prev.slice(0, -1)), []);
  useLayoutEffect(() => {
    if (!stack.length && focus.current) {
      focus.current.focus({ preventScroll: true });
      focus.current = null;
    }
  }, [stack]);
  const back = () => {
    if (history.state?.podiumPreview) history.back();
    else pop();
  };
  const close = (
    restoreFocus = true,
    options?: { skipHistoryBack?: boolean },
  ) => {
    if (!restoreFocus) {
      focus.current = null;
    }
    setStack([]);
    if (!options?.skipHistoryBack && history.state?.podiumPreview) {
      history.back();
    }
  };
  const current = stack.at(-1);
  // Never issue a request for the previous session while the layout effect retires it.
  const visible = current?.scope === scope ? current : undefined;
  return {
    current: visible,
    covering: narrow && !!visible,
    depth: visible ? stack.length : 0,
    open,
    back,
    pop,
    close,
  };
}

function scrollInPreview(
  view: HTMLElement,
  target: Element,
  align: "start" | "center",
) {
  // scrollIntoView can also scroll the shared pane and push both headers offscreen.
  const rect = target.getBoundingClientRect();
  const inset =
    align === "center" ? Math.max(0, (view.clientHeight - rect.height) / 2) : 0;
  view.scrollTop += rect.top - view.getBoundingClientRect().top - inset;
}

function scrollToAnchor(view: HTMLElement, anchor: string) {
  const slug = (value: string) =>
    value
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M}_\s-]/gu, "")
      .replace(/\s+/g, "-");
  const target = Array.from(view.querySelectorAll("h1,h2,h3,h4,h5,h6")).find(
    (el) => slug(el.textContent ?? "") === slug(anchor),
  );
  if (target) scrollInPreview(view, target, "start");
}

const outsideSetting = "agent-maestro.allowOutsideWorkspaceAccess";

function ManualAccess({ host }: { host: string }) {
  const [copy, setCopy] = useState("");
  const [extension, setting] = outsideSetting.split(".");
  return (
    <div className="space-y-3 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
      <p>
        In VS Code on <strong>{host}</strong>, search Settings for this ID. Turn
        it on, then refresh the preview.
      </p>
      <div className="flex items-center gap-2 rounded-xl border border-slate-200 pl-3 dark:border-slate-700">
        <code className="min-w-0 flex-1 select-all py-2 text-[11px] leading-4 wrap-anywhere">
          {extension}.<wbr />
          {setting}
        </code>
        <button
          type="button"
          aria-label="Copy setting ID"
          title="Copy setting ID"
          className={control}
          onClick={async () =>
            setCopy(
              (await copyTextToClipboard(outsideSetting))
                ? "Copied"
                : "Select the setting ID to copy",
            )
          }
        >
          {copy === "Copied" ? (
            <Check className="size-4 text-emerald-600 dark:text-emerald-400" />
          ) : (
            <Copy className="size-4" />
          )}
        </button>
      </div>
      <span
        role="status"
        className={copy === "Copied" ? "sr-only" : "empty:hidden"}
      >
        {copy}
      </span>
      <p className="text-[13px]">
        This allows file reads and writes, new chats and workspace changes
        outside open folders for{" "}
        <strong className="whitespace-nowrap">all sessions</strong> until you
        turn it off.
      </p>
    </div>
  );
}

function WorkspaceNotice({
  host,
  onEnable,
  saving,
  ownerReady,
}: {
  host: string;
  ownerReady: boolean;
  onEnable?: () => Promise<void>;
  saving: boolean;
}) {
  const [confirm, setConfirm] = useState(false);
  const [failure, setFailure] = useState("");
  const confirming = confirm && !!onEnable;
  const title = useRef<HTMLHeadingElement>(null);
  const review = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(false);
  useLayoutEffect(() => {
    if (confirming) title.current?.focus();
    else if (wasConfirming.current) review.current?.focus();
    wasConfirming.current = confirming;
  }, [confirming]);
  const enable = async () => {
    if (!ownerReady || !onEnable || saving) return;
    try {
      await onEnable();
    } catch (err) {
      setConfirm(false);
      setFailure(
        err instanceof ApiError &&
          (err.status === 501 || err.code === "endpoint_feature_unsupported")
          ? err.message
          : err instanceof ApiError && err.status === 404
            ? "Update Agent Maestro on this computer or change the setting in VS Code."
            : err instanceof ApiError && err.status === 409
              ? err.message
              : "Could not confirm the change. Refresh the preview before trying again, or change the setting in VS Code.",
      );
    }
  };
  return (
    <div className="mx-auto flex min-h-full max-w-[26rem] flex-col justify-center px-5 py-8 text-sm wrap-anywhere">
      {confirming ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900/60">
          <ShieldAlert
            className="mb-4 size-7 text-amber-600 dark:text-amber-400"
            strokeWidth={1.7}
            aria-hidden="true"
          />
          <h3
            ref={title}
            tabIndex={-1}
            className="text-lg font-semibold tracking-tight text-balance outline-none"
          >
            Enable access on {host}?
          </h3>
          <p className="mt-2 leading-relaxed text-slate-600 dark:text-slate-300">
            Agent Maestro will have these permissions outside your open VS Code
            folders.
          </p>
          <ul className="my-5 space-y-3 font-medium">
            <li className="flex items-start gap-3">
              <FilePenLine
                className="mt-0.5 size-4 shrink-0 text-slate-500 dark:text-slate-400"
                aria-hidden="true"
              />
              Read and write files
            </li>
            <li className="flex items-start gap-3">
              <FolderOpen
                className="mt-0.5 size-4 shrink-0 text-slate-500 dark:text-slate-400"
                aria-hidden="true"
              />
              Start chats and change workspaces
            </li>
          </ul>
          <p className="border-t border-slate-200 pt-4 leading-relaxed text-balance text-slate-600 dark:border-slate-800 dark:text-slate-300">
            This VS Code user setting applies to{" "}
            <strong className="font-semibold whitespace-nowrap text-slate-900 dark:text-slate-100">
              all sessions
            </strong>{" "}
            until you turn it off.
          </p>
          <div className="mt-6 flex flex-wrap justify-end gap-2">
            <button
              type="button"
              disabled={saving}
              className="min-h-11 rounded-xl px-4 font-medium hover:bg-slate-100 disabled:opacity-60 lg:min-h-10 dark:hover:bg-slate-800"
              onClick={() => setConfirm(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={saving || !ownerReady}
              aria-busy={saving || undefined}
              className="inline-flex min-h-11 grow items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 font-medium text-white hover:bg-indigo-700 disabled:opacity-60 lg:min-h-10 lg:grow-0"
              onClick={(event) => {
                if (event.detail > 1) return;
                void enable();
              }}
            >
              {saving && (
                <Loader2
                  className="size-4 motion-safe:animate-spin"
                  aria-hidden="true"
                />
              )}
              {saving ? "Enabling…" : "Enable and retry"}
            </button>
          </div>
        </div>
      ) : (
        <div className="px-2">
          <div className="mb-5 flex size-13 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600 dark:bg-indigo-400/10 dark:text-indigo-300">
            <FolderLock
              className="size-7"
              strokeWidth={1.6}
              aria-hidden="true"
            />
          </div>
          <h3 className="text-xl font-semibold tracking-tight">
            Outside the workspace
          </h3>
          {failure ? (
            <p
              role="alert"
              className="mt-2 mb-6 leading-relaxed text-amber-700 dark:text-amber-300"
            >
              {failure}
            </p>
          ) : (
            <p
              role="status"
              className="mt-2 mb-6 leading-relaxed text-balance text-slate-600 dark:text-slate-300"
            >
              Previews are limited to folders open in VS Code on{" "}
              <strong className="font-semibold text-slate-900 dark:text-slate-100">
                {host}
              </strong>
              .
            </p>
          )}
          {onEnable ? (
            <>
              <button
                type="button"
                ref={review}
                disabled={!ownerReady}
                className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl border border-indigo-200 bg-indigo-50 font-medium text-indigo-700 hover:bg-indigo-100 dark:border-indigo-400/25 dark:bg-indigo-400/10 dark:text-indigo-200 dark:hover:bg-indigo-400/20"
                onClick={() => {
                  setFailure("");
                  setConfirm(true);
                }}
              >
                Review access{" "}
                <ArrowRight className="size-4" aria-hidden="true" />
              </button>
              <details className="group mt-2" open={!!failure}>
                <summary className="flex min-h-11 cursor-pointer list-none items-center justify-center gap-1 text-[13px] font-medium text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200 [&::-webkit-details-marker]:hidden">
                  Set up manually{" "}
                  <ChevronDown
                    className="size-4 group-open:rotate-180"
                    aria-hidden="true"
                  />
                </summary>
                <ManualAccess host={host} />
              </details>
            </>
          ) : (
            <ManualAccess host={host} />
          )}
        </div>
      )}
      {onEnable && !ownerReady && !saving && (
        <p
          role="status"
          className="mt-3 text-center text-xs text-slate-500 dark:text-slate-400"
        >
          Waiting for the session computer…
        </p>
      )}
    </div>
  );
}

function ServerNotice({ address, host }: { address: string; host: string }) {
  const [copy, setCopy] = useState("Copy address");
  return (
    <div className="mx-auto max-w-md space-y-4 px-5 py-14 text-center">
      <Monitor className="mx-auto size-8 text-slate-400" />
      <h2 className="text-base font-semibold">Available on {host} only</h2>
      <p className="text-sm text-slate-500 dark:text-slate-400">
        Open this address on the computer running the session. Podium does not
        forward local ports.
      </p>
      <code className="block select-all rounded-xl bg-slate-100 p-3 text-xs break-all dark:bg-slate-900">
        {address}
      </code>
      <button
        className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-indigo-600 px-4 text-sm text-white"
        type="button"
        onClick={async () => {
          setCopy(
            (await copyTextToClipboard(address))
              ? "Copied"
              : "Select the address to copy",
          );
        }}
      >
        {copy === "Copied" ? (
          <Check className="size-4" />
        ) : (
          <Copy className="size-4" />
        )}
        {copy}
      </button>
    </div>
  );
}

const control =
  "inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-xl text-xs font-medium hover:bg-slate-100 focus-visible:outline-indigo-500 dark:hover:bg-slate-800";

export function ResourcePreview({
  entry,
  preview,
  sessionId,
  ownerNodeId,
  host,
  theme,
  onAuthError,
  ownerReady = true,
  canUpdateAccess = false,
  taskSnapshot,
}: {
  entry: Entry;
  preview: ReturnType<typeof useResourcePreview>;
  sessionId: string;
  ownerNodeId: string;
  host: string;
  theme: ResolvedTheme;
  onAuthError: (error: unknown) => void;
  ownerReady?: boolean;
  canUpdateAccess?: boolean;
  taskSnapshot?: SessionTaskSnapshot | null;
}) {
  const { link } = entry;
  const isTaskOutput = link.kind === "taskOutput";
  const effectiveSessionId =
    isTaskOutput && link.sessionId ? link.sessionId : sessionId;
  const path =
    link.kind === "localServer" || link.kind === "taskOutput" ? "" : link.path;
  const interactive = link.kind === "visualization";
  const dismissPreview = interactive ? preview.close : preview.back;
  const fileName = isTaskOutput
    ? link.label
    : path.split(/[\\/]/).pop() || "Local server";
  const view = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLButtonElement>(null);
  const onAuthErrorRef = useRef(onAuthError);
  onAuthErrorRef.current = onAuthError;
  const [file, setFile] = useState<FilePreview>();
  const [taskOutput, setTaskOutput] = useState<TaskOutputResult>();
  const [taskOutputRefreshing, setTaskOutputRefreshing] = useState(false);
  const [taskOutputFetchNonce, setTaskOutputFetchNonce] = useState(0);
  const [taskOutputPollCycle, setTaskOutputPollCycle] = useState(0);
  const taskOutputInFlightRef = useRef(false);
  const hasAuthoritativeTaskSnapshot = Boolean(
    link.kind === "taskOutput" &&
    taskSnapshot &&
    taskSnapshot.sessionId === effectiveSessionId,
  );
  const liveTask =
    link.kind === "taskOutput" && hasAuthoritativeTaskSnapshot
      ? taskSnapshot!.tasks.find((t) => t.id === link.taskId)
      : undefined;
  const isTaskRunning = isTaskOutput
    ? hasAuthoritativeTaskSnapshot
      ? liveTask?.state === "running"
      : Boolean(link.running)
    : false;
  const [autoFollow, setAutoFollow] = useState(
    () => isTaskOutput && Boolean(link.running),
  );
  const prevIsTaskRunningRef = useRef(isTaskRunning);
  const [error, setError] = useState<string | ApiError>("");
  // Only a rendered Markdown document can open a nested file.
  const [raw, setRaw] = useState(
    entry.scroll === undefined && link.kind === "file" && !!link.line,
  );
  const [zoom, setZoom] = useState(false);
  const [staticOnly, setStaticOnly] = useState(false);
  const reload = () => {
    if (isTaskOutput) {
      setError("");
      setTaskOutputFetchNonce((n) => n + 1);
      return;
    }
    setStaticOnly(false);
    setFile(undefined);
    setError("");
  };
  const [savingAccess, setSavingAccess] = useState(false);
  const enableAccess = async () => {
    setSavingAccess(true);
    try {
      await updateWorkspaceAccess(
        ownerNodeId,
        true,
        getEndpointIdFromSessionId(sessionId),
      );
      reload();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthError(err);
      throw err;
    } finally {
      setSavingAccess(false);
    }
  };
  useEffect(() => {
    // A reconnect pauses reads. Keep a loaded preview mounted for the same owner.
    if (
      link.kind === "localServer" ||
      link.kind === "taskOutput" ||
      !ownerReady ||
      file ||
      error
    )
      return;
    const controller = new AbortController();
    let closed = false;
    const timer = window.setTimeout(() => controller.abort(), 30000);
    void fetchPreview(
      sessionId,
      interactive
        ? {
            ownerNodeId,
            path,
            kind: "visualization",
            messageId: link.messageId,
          }
        : { ownerNodeId, path, relativeTo: link.relativeTo },
      controller.signal,
    )
      .then((result) => {
        if (closed) return;
        if (interactive !== (result.kind === "visualization")) {
          setError(
            "Unexpected preview type from the session computer. Update Agent Maestro and try again.",
          );
          return;
        }
        setFile(result);
      })
      .catch((err) => {
        if (closed) return;
        if (isAuthOrOriginError(err)) onAuthError(err);
        if (
          interactive &&
          err instanceof ApiError &&
          ((err.status === 400 && err.code !== "preview_unsupported") ||
            err.code === "preview_outside_workspace")
        ) {
          setError(
            "Interactive preview unavailable. Update Agent Maestro on the session computer.",
          );
          return;
        }
        setError(
          controller.signal.aborted
            ? "Preview timed out. Try again."
            : err instanceof ApiError &&
                (err.status === 501 ||
                  err.code === "endpoint_feature_unsupported")
              ? err.message
              : err instanceof ApiError &&
                  err.status === 404 &&
                  err.code !== "preview_not_found"
                ? "Preview unavailable. Check the session and update Agent Maestro on its computer."
                : err instanceof ApiError
                  ? err
                  : "Could not load this file.",
        );
      })
      .finally(() => window.clearTimeout(timer));
    return () => {
      closed = true;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [sessionId, ownerNodeId, link, ownerReady, file, error, onAuthError]);

  const taskOutputTaskId = link.kind === "taskOutput" ? link.taskId : "";
  useEffect(() => {
    if (!isTaskOutput || !taskOutputTaskId || !ownerReady) return;
    const controller = new AbortController();
    let closed = false;
    const timer = window.setTimeout(() => controller.abort(), 30000);
    taskOutputInFlightRef.current = true;
    setTaskOutputRefreshing(true);
    void fetchTaskOutput(
      effectiveSessionId,
      taskOutputTaskId,
      { ownerNodeId },
      controller.signal,
    )
      .then((result) => {
        if (closed) return;
        setTaskOutput(result);
        setError("");
      })
      .catch((err) => {
        if (closed) return;
        if (isAuthOrOriginError(err)) onAuthErrorRef.current(err);
        setError(
          controller.signal.aborted
            ? "Task output timed out. Try again."
            : err instanceof ApiError
              ? err
              : "Could not load task output.",
        );
      })
      .finally(() => {
        window.clearTimeout(timer);
        if (!closed) {
          taskOutputInFlightRef.current = false;
          setTaskOutputRefreshing(false);
          setTaskOutputPollCycle((c) => c + 1);
        }
      });
    return () => {
      closed = true;
      taskOutputInFlightRef.current = false;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [
    isTaskOutput,
    effectiveSessionId,
    taskOutputTaskId,
    ownerNodeId,
    ownerReady,
    taskOutputFetchNonce,
  ]);

  // Trigger one final refresh when a followed task transitions from running to finished.
  useEffect(() => {
    const wasRunning = prevIsTaskRunningRef.current;
    prevIsTaskRunningRef.current = isTaskRunning;
    if (
      isTaskOutput &&
      ownerReady &&
      autoFollow &&
      wasRunning &&
      !isTaskRunning
    ) {
      setTaskOutputFetchNonce((n) => n + 1);
    }
  }, [isTaskOutput, ownerReady, autoFollow, isTaskRunning]);

  // Bounded 2s auto-follow while the task is actively running and visible.
  // Schedules the next poll only AFTER the prior fetch settles so slow (>2s)
  // remote reads are never aborted in a loop.
  useEffect(() => {
    if (
      !isTaskOutput ||
      !autoFollow ||
      !isTaskRunning ||
      !ownerReady ||
      taskOutputRefreshing
    ) {
      return;
    }
    let timer: number | undefined;
    const schedule = () => {
      if (timer !== undefined) {
        window.clearTimeout(timer);
      }
      timer = window.setTimeout(() => {
        timer = undefined;
        if (
          document.visibilityState === "visible" &&
          !taskOutputInFlightRef.current
        ) {
          setTaskOutputFetchNonce((n) => n + 1);
        }
      }, 2000);
    };
    if (document.visibilityState === "visible") {
      schedule();
    }
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        if (!taskOutputInFlightRef.current) {
          setTaskOutputFetchNonce((n) => n + 1);
        }
      } else if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      if (timer !== undefined) {
        window.clearTimeout(timer);
      }
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [
    isTaskOutput,
    autoFollow,
    isTaskRunning,
    ownerReady,
    taskOutputRefreshing,
    taskOutputPollCycle,
  ]);

  const lastScrolledOutputRef = useRef<{
    content: string;
    totalBytes?: number;
  } | null>(null);
  useLayoutEffect(() => {
    if (!isTaskOutput || !autoFollow) {
      lastScrolledOutputRef.current = null;
      return;
    }
    if (!taskOutput) return;
    const prev = lastScrolledOutputRef.current;
    if (
      prev &&
      prev.content === taskOutput.content &&
      prev.totalBytes === taskOutput.totalBytes
    ) {
      return;
    }
    lastScrolledOutputRef.current = {
      content: taskOutput.content,
      totalBytes: taskOutput.totalBytes,
    };
    const el = view.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [isTaskOutput, autoFollow, taskOutput]);
  const dismissOnEscape = (event?: KeyboardEvent) => {
    if (
      !event?.defaultPrevented &&
      !document.getElementById("root")?.inert &&
      !document.querySelector("dialog[open]")
    ) {
      event?.preventDefault();
      dismissPreview();
    }
  };
  useLayoutEffect(() => {
    heading.current?.focus({ preventScroll: true });
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === "Escape") dismissOnEscape(event);
    };
    document.addEventListener("keydown", dismiss);
    return () => document.removeEventListener("keydown", dismiss);
  }, [entry.id]);
  const html = useMemo(
    () =>
      file?.kind === "html" || (staticOnly && file?.kind === "visualization")
        ? staticPreview(file.content)
        : undefined,
    [file, staticOnly],
  );
  const sourceOnly = staticOnly && html?.needsScripts;
  useLayoutEffect(() => {
    const el = view.current;
    if (!el || !file || link.kind !== "file") return;
    el.scrollTop = entry.scroll ?? 0;
    if (entry.scroll !== undefined) return;
    if (link.line) {
      const target = el.querySelector("[data-preview-target]");
      if (target) scrollInPreview(el, target, "center");
    } else if (link.anchor) scrollToAnchor(el, link.anchor);
  }, [file, link, entry.scroll, raw]);
  const follow = (next: PreviewLink) => {
    if (!file || !view.current) return;
    if (next.kind === "file" && !next.path) {
      if (next.line)
        preview.open({ ...next, path: file.path }, view.current.scrollTop);
      else if (next.anchor) scrollToAnchor(view.current, next.anchor);
      else view.current.scrollTop = 0;
      return;
    }
    preview.open(
      next.kind === "file" ? { ...next, relativeTo: file.path } : next,
      view.current.scrollTop,
    );
  };
  const nested = preview.depth > 1;
  const icon = isTaskOutput ? (
    <Terminal className="size-4" />
  ) : link.kind === "localServer" || interactive || html ? (
    <Globe className="size-4" />
  ) : file?.kind === "image" ? (
    <ImageIcon className="size-4" />
  ) : (
    <FileText className="size-4" />
  );
  return (
    <aside
      aria-label="Resource preview"
      role={preview.covering ? "dialog" : undefined}
      aria-modal={preview.covering || undefined}
      className="absolute inset-0 z-30 flex min-h-0 min-w-0 flex-col bg-white text-slate-800 lg:relative lg:w-[calc(50%_-_10rem)] lg:max-w-3xl lg:shrink-0 lg:border-l lg:border-slate-200 dark:bg-slate-950 dark:text-slate-100 lg:dark:border-slate-800"
    >
      <header className="flex min-h-14 shrink-0 items-center gap-1 border-b border-slate-200 bg-slate-50 px-2 dark:border-slate-800 dark:bg-slate-900">
        <button
          ref={heading}
          type="button"
          className={control}
          aria-label={nested ? "Back to previous file" : "Back to conversation"}
          onClick={() => dismissPreview()}
        >
          <ArrowLeft className="size-4" />
        </button>
        <span className="mr-1 hidden text-indigo-500 sm:block">{icon}</span>
        <div className="min-w-0 flex-1">
          <h2
            className="truncate text-sm font-semibold"
            title={isTaskOutput ? link.label : (file?.path ?? path)}
          >
            {fileName}
          </h2>
          <div className="truncate text-[11px] text-slate-500 dark:text-slate-400">
            {host} ·{" "}
            {isTaskOutput
              ? isTaskRunning
                ? "Task output (running)"
                : "Task output"
              : staticOnly
                ? sourceOnly
                  ? "HTML source"
                  : "Static preview"
                : interactive
                  ? "Interactive preview"
                  : path
                    ? "Current file"
                    : "Local server"}
          </div>
        </div>
        {isTaskOutput && isTaskRunning && (
          <button
            type="button"
            aria-pressed={autoFollow}
            data-testid="task-output-autofollow"
            className={`${control} px-2 ${
              autoFollow
                ? "text-indigo-600 dark:text-indigo-300"
                : "text-slate-500 dark:text-slate-400"
            }`}
            onClick={() => setAutoFollow((v) => !v)}
          >
            {autoFollow ? "Following" : "Follow"}
          </button>
        )}
        {!sourceOnly &&
          (file?.kind === "markdown" ||
            file?.kind === "visualization" ||
            html) && (
            <button
              type="button"
              className={control + " px-2 text-indigo-600 dark:text-indigo-300"}
              onClick={() => setRaw((v) => !v)}
            >
              {raw ? "Preview" : "Raw"}
            </button>
          )}
        {file?.kind === "image" && (
          <button
            type="button"
            className={control}
            aria-label={zoom ? "Fit image" : "Actual size"}
            onClick={() => setZoom((v) => !v)}
          >
            {zoom ? (
              <ZoomOut className="size-4" />
            ) : (
              <ZoomIn className="size-4" />
            )}
          </button>
        )}
        {((path && (file || error)) || isTaskOutput) && (
          <button
            type="button"
            aria-label={
              isTaskOutput ? "Refresh task output" : "Refresh preview"
            }
            disabled={
              savingAccess ||
              !ownerReady ||
              (isTaskOutput && taskOutputRefreshing)
            }
            className={control}
            onClick={reload}
          >
            <RefreshCw
              className={`size-4 ${
                isTaskOutput && taskOutputRefreshing
                  ? "motion-safe:animate-spin"
                  : ""
              }`}
            />
          </button>
        )}
        {nested && (
          <button
            className={control}
            type="button"
            aria-label="Close preview"
            onClick={() => preview.close()}
          >
            <X className="size-4" />
          </button>
        )}
      </header>
      {isTaskOutput && taskOutput?.truncated && (
        <div
          data-testid="task-output-truncated-notice"
          className="border-b border-slate-200 px-4 py-2 text-xs text-slate-600 dark:border-slate-800 dark:text-slate-400"
        >
          Showing the latest bounded output tail
          {taskOutput.totalBytes !== undefined
            ? ` (${taskOutput.totalBytes.toLocaleString()} bytes total)`
            : ""}
          . Older output is omitted.
        </div>
      )}
      {!raw && (staticOnly || (html?.scripts && !html.needsScripts)) && (
        <div className="border-b border-slate-200 px-4 py-2 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
          {staticOnly
            ? "Scripts are off because this browser could not confirm network isolation."
            : "Scripts are off. Some content may only appear in Raw."}
        </div>
      )}
      <div
        ref={view}
        className="min-h-0 flex-1 overflow-auto overscroll-contain"
        data-preview-body=""
      >
        {isTaskOutput ? (
          error && !taskOutput ? (
            <div
              role="alert"
              className="mx-auto flex max-w-sm flex-col items-center gap-3 px-6 py-16 text-center text-sm wrap-anywhere"
            >
              <p>{typeof error === "string" ? error : error.message}</p>
              <button
                type="button"
                onClick={reload}
                className="inline-flex min-h-10 items-center rounded-xl border border-slate-300 bg-white px-4 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                Try again
              </button>
            </div>
          ) : !taskOutput ? (
            <div
              role="status"
              className="flex items-center justify-center gap-2 py-16 text-sm text-slate-500"
            >
              <Loader2 className="size-4 motion-safe:animate-spin" />
              {ownerReady
                ? "Loading task output…"
                : "Waiting for the session computer…"}
            </div>
          ) : taskOutput.content.length === 0 ? (
            <>
              {error && (
                <div
                  role="alert"
                  className="border-b border-amber-200 bg-amber-50/80 px-4 py-2 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200"
                >
                  {typeof error === "string" ? error : error.message}
                </div>
              )}
              <div
                data-testid="task-output-empty"
                className="mx-auto max-w-sm px-6 py-16 text-center text-sm text-slate-500 dark:text-slate-400"
              >
                {isTaskRunning
                  ? "No output yet. New lines will appear as the task writes."
                  : "No output recorded for this task."}
              </div>
            </>
          ) : (
            <>
              {error && (
                <div
                  role="alert"
                  className="border-b border-amber-200 bg-amber-50/80 px-4 py-2 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200"
                >
                  {typeof error === "string" ? error : error.message}
                </div>
              )}
              <pre
                data-testid="task-output-content"
                className="w-max min-w-full whitespace-pre p-4 font-mono text-xs leading-5 text-slate-800 dark:text-slate-100"
              >
                {taskOutput.content}
              </pre>
            </>
          )
        ) : link.kind === "localServer" ? (
          <ServerNotice address={link.address} host={host} />
        ) : error instanceof ApiError &&
          !interactive &&
          error.code === "preview_outside_workspace" ? (
          <WorkspaceNotice
            host={host}
            saving={savingAccess}
            ownerReady={ownerReady}
            onEnable={canUpdateAccess ? enableAccess : undefined}
          />
        ) : error ? (
          <div
            role="alert"
            className="mx-auto flex max-w-sm flex-col items-center gap-3 px-6 py-16 text-center text-sm wrap-anywhere"
          >
            <p>{typeof error === "string" ? error : error.message}</p>
            <button
              type="button"
              onClick={reload}
              className="inline-flex min-h-10 items-center rounded-xl border border-slate-300 bg-white px-4 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              Try again
            </button>
          </div>
        ) : !file ? (
          <div
            role="status"
            className="flex items-center justify-center gap-2 py-16 text-sm text-slate-500"
          >
            <Loader2 className="size-4 motion-safe:animate-spin" />
            {ownerReady
              ? "Loading preview…"
              : "Waiting for the session computer…"}
          </div>
        ) : file.kind === "image" ? (
          <button
            className={
              zoom ? "flex min-h-full min-w-full" : "flex h-full w-full"
            }
            type="button"
            onClick={() => setZoom((v) => !v)}
            aria-label={zoom ? "Fit to window" : "Zoom image"}
          >
            <img
              alt={fileName}
              className={
                zoom
                  ? "m-auto max-w-none cursor-zoom-out"
                  : "m-auto max-h-full max-w-full cursor-zoom-in object-contain"
              }
              src={`data:${file.mime};base64,${file.content}`}
            />
          </button>
        ) : raw || sourceOnly || file.kind === "text" ? (
          <PreviewSource
            text={file.content}
            line={link.kind === "file" ? link.line : undefined}
            endLine={link.kind === "file" ? link.endLine : undefined}
          />
        ) : file.kind === "visualization" && interactive && !staticOnly ? (
          <VisualizationFrame
            content={file.content}
            theme={theme}
            onEscape={dismissOnEscape}
            onStatic={() => setStaticOnly(true)}
          />
        ) : html?.needsScripts ? (
          <div className="mx-auto max-w-sm px-6 py-16 text-center">
            <h3 className="text-sm font-semibold">
              This page needs JavaScript
            </h3>
            <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">
              Scripts are off for HTML links. Open Raw to read the source.
            </p>
            <button
              type="button"
              className={
                control + " mt-4 px-4 text-indigo-600 dark:text-indigo-300"
              }
              onClick={() => setRaw(true)}
            >
              View source
            </button>
          </div>
        ) : html ? (
          <iframe
            title="Static HTML preview"
            sandbox=""
            referrerPolicy="no-referrer"
            className="block h-full w-full border-0 bg-white"
            srcDoc={html.srcDoc}
          />
        ) : (
          <PreviewLinks.Provider value={follow}>
            <div className="podium-markdown mx-auto max-w-3xl p-5 text-sm leading-relaxed wrap-anywhere sm:p-7">
              <MarkdownContent text={file.content} resolvedTheme={theme} />
            </div>
          </PreviewLinks.Provider>
        )}
      </div>
    </aside>
  );
}
