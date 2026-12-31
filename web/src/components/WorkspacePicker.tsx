import {
  AlertCircle,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  History,
  Loader2,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { fetchPodiumDirectories } from "../api";
import type {
  PodiumDirectoriesResponse,
  PodiumWorkspacesResponse,
} from "../types";

export interface WorkspacePickerProps {
  value: string;
  endpointId?: string;
  workspaces: PodiumWorkspacesResponse | null;
  loading?: boolean;
  disabled?: boolean;
  onChange: (nextPath: string) => void;
  onAuthError?: (err: unknown) => void;
}

function basenameOf(rawPath: string): string {
  const cleaned = rawPath.replace(/[/\\]+$/, "");
  if (!cleaned) {
    return rawPath;
  }
  const parts = cleaned.split(/[/\\]/);
  return parts[parts.length - 1] || cleaned;
}

export function WorkspacePicker({
  value,
  endpointId = "local",
  workspaces,
  loading = false,
  disabled = false,
  onChange,
  onAuthError,
}: WorkspacePickerProps) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"suggested" | "browse">("suggested");
  const [customPath, setCustomPath] = useState(value);
  const [listing, setListing] = useState<PodiumDirectoriesResponse | null>(
    null,
  );
  const [browseLoading, setBrowseLoading] = useState(false);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDialogElement>(null);
  const folderPathRef = useRef<HTMLSpanElement>(null);
  const browseEpochRef = useRef(0);
  const mountedRef = useRef(true);
  const panelId = useId();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setCustomPath(value);
  }, [value]);

  const vscodeWorkspaces = workspaces?.vscodeWorkspaces ?? [];
  const recentWorkspaces = workspaces?.recentWorkspaces ?? [];
  const allowOutside = Boolean(workspaces?.allowOutsideWorkspaceAccess);
  const canBrowse = vscodeWorkspaces.length > 0 || allowOutside;

  // Reset browse state and advance epoch whenever endpointId changes so a
  // delayed Linux listing can never populate a Windows remote picker.
  useEffect(() => {
    browseEpochRef.current += 1;
    setListing(null);
    setBrowseError(null);
    setBrowseLoading(false);
    setTab("suggested");
  }, [endpointId]);

  const loadDirectory = useCallback(
    async (targetPath?: string, nextShowHidden = showHidden) => {
      const epoch = ++browseEpochRef.current;
      setBrowseLoading(true);
      setBrowseError(null);
      try {
        const res = await fetchPodiumDirectories({
          path: targetPath || undefined,
          showHidden: nextShowHidden,
          endpointId: endpointId !== "local" ? endpointId : undefined,
        });
        if (mountedRef.current && browseEpochRef.current === epoch) {
          setListing(res);
          setCustomPath(res.path);
        }
      } catch (err) {
        onAuthError?.(err);
        if (mountedRef.current && browseEpochRef.current === epoch) {
          setBrowseError(
            err instanceof Error ? err.message : "Failed to load directory",
          );
        }
      } finally {
        if (mountedRef.current && browseEpochRef.current === epoch) {
          setBrowseLoading(false);
        }
      }
    },
    [showHidden, onAuthError, endpointId],
  );

  const closePicker = useCallback(() => {
    panelRef.current?.close();
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  }, []);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!open || !panel) return;
    const mobile = window.matchMedia("(width < 48rem)");
    const syncLayout = () => {
      if (panel.open) panel.close();
      if (mobile.matches) {
        panel.showModal();
        panel.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
      } else {
        // The desktop popover leaves focus on the trigger and the page interactive.
        panel.open = true;
      }
    };
    syncLayout();
    // Release the modal before App restores list focus on the next animation frame.
    window.addEventListener("popstate", closePicker);
    // Opening another session can also hide the draft without a history event.
    const visibility = new ResizeObserver(([entry]) => {
      if (entry.contentRect.height === 0) setOpen(false);
    });
    visibility.observe(panel);
    const handlePointerDown = (e: PointerEvent) => {
      if (
        !mobile.matches &&
        rootRef.current &&
        !rootRef.current.contains(e.target as Node)
      ) {
        setOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (!mobile.matches && !panel.contains(document.activeElement)) {
          setOpen(false);
          return;
        }
        e.preventDefault();
        closePicker();
      } else if (mobile.matches && e.key === "Tab") {
        const controls = panel.querySelectorAll<HTMLElement>(
          "button:not([disabled]), input:not([disabled])",
        );
        const first = controls[0];
        const last = controls[controls.length - 1];
        if (document.activeElement === (e.shiftKey ? first : last)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        }
      }
    };
    mobile.addEventListener("change", syncLayout);
    document.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      visibility.disconnect();
      window.removeEventListener("popstate", closePicker);
      mobile.removeEventListener("change", syncLayout);
      document.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
      panel.close();
    };
  }, [open, closePicker]);

  const selectPath = (nextPath: string) => {
    const trimmed = nextPath.trim();
    if (!trimmed) {
      return;
    }
    onChange(trimmed);
    closePicker();
  };

  const navigateDirectory = (path: string) => {
    // The path stays mounted before the browse controls while folder rows reload.
    folderPathRef.current?.focus({ preventScroll: true });
    void loadDirectory(path);
  };

  const openBrowseTab = () => {
    setTab("browse");
    const valueWithinVscode =
      Boolean(value) &&
      vscodeWorkspaces.some((ws) => {
        const prefix =
          ws.path.endsWith("/") || ws.path.endsWith("\\")
            ? ws.path
            : `${ws.path}/`;
        const winPrefix = ws.path.endsWith("\\") ? ws.path : `${ws.path}\\`;
        return (
          value === ws.path ||
          value.startsWith(prefix) ||
          value.startsWith(winPrefix)
        );
      });
    const initialDir =
      (allowOutside || valueWithinVscode) && value
        ? value
        : vscodeWorkspaces[0]?.path ||
          (allowOutside ? (workspaces?.homeDir ?? undefined) : undefined);
    void loadDirectory(initialDir, showHidden);
  };

  const noEligibleWorkspaces =
    workspaces !== null &&
    vscodeWorkspaces.length === 0 &&
    recentWorkspaces.length === 0 &&
    !allowOutside;

  const displayName = value ? basenameOf(value) : "Select workspace";

  const panelBody = (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-200/80 px-3 py-2 dark:border-slate-800">
        <div
          role="tablist"
          aria-label="Workspace selection mode"
          className="flex items-center gap-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === "suggested"}
            onClick={() => setTab("suggested")}
            className={`rounded-md px-2 py-1 text-xs font-medium transition ${
              tab === "suggested"
                ? "bg-indigo-100 text-indigo-800 dark:bg-indigo-500/25 dark:text-indigo-200"
                : "text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
            }`}
          >
            Suggested
          </button>
          {canBrowse && (
            <button
              type="button"
              role="tab"
              aria-selected={tab === "browse"}
              onClick={openBrowseTab}
              className={`rounded-md px-2 py-1 text-xs font-medium transition ${
                tab === "browse"
                  ? "bg-indigo-100 text-indigo-800 dark:bg-indigo-500/25 dark:text-indigo-200"
                  : "text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
              }`}
            >
              Browse folders
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={closePicker}
          aria-label="Close workspace picker"
          className="-mr-1 grid size-11 shrink-0 place-items-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-700 md:hidden dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {tab === "suggested" ? (
        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {vscodeWorkspaces.length > 0 && (
            <div className="mb-2">
              <div className="px-2 py-1 text-[10.5px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                Open in VS Code
              </div>
              <ul className="space-y-0.5">
                {vscodeWorkspaces.map((ws) => {
                  const selected = ws.path === value;
                  return (
                    <li key={ws.path}>
                      <button
                        type="button"
                        onClick={() => selectPath(ws.path)}
                        className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition ${
                          selected
                            ? "bg-indigo-50 text-indigo-900 dark:bg-indigo-500/20 dark:text-indigo-100"
                            : "text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
                        }`}
                      >
                        <FolderOpen className="h-3.5 w-3.5 shrink-0 text-indigo-500 dark:text-indigo-400" />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-xs font-medium">
                              {ws.name}
                            </span>
                            <span className="shrink-0 rounded bg-indigo-100/90 px-1 py-0.2 text-[9.5px] font-medium text-indigo-700 dark:bg-indigo-500/25 dark:text-indigo-300">
                              VS Code
                            </span>
                          </div>
                          <div className="truncate font-mono text-[10.5px] text-slate-400 dark:text-slate-500">
                            {ws.path}
                          </div>
                        </div>
                        {selected && (
                          <Check className="h-3.5 w-3.5 shrink-0 text-indigo-600 dark:text-indigo-400" />
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {recentWorkspaces.length > 0 && (
            <div className="mb-2">
              <div className="px-2 py-1 text-[10.5px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                Recent Projects
              </div>
              <ul className="space-y-0.5">
                {recentWorkspaces.map((ws) => {
                  const selected = ws.path === value;
                  return (
                    <li key={ws.path}>
                      <button
                        type="button"
                        onClick={() => selectPath(ws.path)}
                        className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition ${
                          selected
                            ? "bg-indigo-50 text-indigo-900 dark:bg-indigo-500/20 dark:text-indigo-100"
                            : "text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
                        }`}
                      >
                        <History className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-medium">
                            {ws.name}
                          </div>
                          <div className="truncate font-mono text-[10.5px] text-slate-400 dark:text-slate-500">
                            {ws.path}
                          </div>
                        </div>
                        {selected && (
                          <Check className="h-3.5 w-3.5 shrink-0 text-indigo-600 dark:text-indigo-400" />
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {noEligibleWorkspaces && (
            <div className="rounded-lg border border-amber-200 bg-amber-50/90 p-2.5 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-200">
              No open VS Code workspaces or eligible recent projects found. Open
              a folder in VS Code or enable{" "}
              <code className="font-mono text-[11px]">
                agent-maestro.allowOutsideWorkspaceAccess
              </code>{" "}
              in VS Code settings.
            </div>
          )}

          {canBrowse && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                selectPath(customPath);
              }}
              className="mt-2 border-t border-slate-200/80 pt-2 dark:border-slate-800"
            >
              <label
                htmlFor={`${panelId}-custom-path`}
                className="mb-1 block px-1 text-[10.5px] font-medium text-slate-500 dark:text-slate-400"
              >
                Custom path
              </label>
              <div className="flex items-center gap-1.5">
                <input
                  id={`${panelId}-custom-path`}
                  type="text"
                  value={customPath}
                  onChange={(e) => setCustomPath(e.target.value)}
                  placeholder="/path/to/project"
                  className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-mono text-xs text-slate-800 outline-none focus:border-indigo-400 focus:bg-white dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
                <button
                  type="submit"
                  disabled={!customPath.trim()}
                  className="shrink-0 rounded-lg bg-indigo-600 px-2.5 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-500 disabled:opacity-50"
                >
                  Use
                </button>
              </div>
            </form>
          )}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-200/70 bg-slate-50/70 px-3 py-1.5 dark:border-slate-800 dark:bg-slate-950/60">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              {listing?.parent !== null && listing?.parent !== undefined && (
                <button
                  type="button"
                  onClick={() => navigateDirectory(listing.parent!)}
                  title="Parent directory"
                  aria-label="Go to parent directory"
                  className="inline-flex shrink-0 items-center gap-0.5 rounded-md border border-slate-200 bg-white px-1.5 py-0.5 text-[11px] font-medium text-slate-600 transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <ArrowUp className="h-3 w-3" />
                  <span>..</span>
                </button>
              )}
              <span
                ref={folderPathRef}
                tabIndex={-1}
                title={listing?.path ?? ""}
                className="min-w-0 truncate font-mono text-[11px] text-slate-600 dark:text-slate-300"
              >
                {listing?.path ?? "Loading..."}
              </span>
            </div>
            <label className="flex shrink-0 cursor-pointer items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400">
              <input
                type="checkbox"
                checked={showHidden}
                onChange={(e) => {
                  const next = e.target.checked;
                  setShowHidden(next);
                  void loadDirectory(listing?.path, next);
                }}
                className="h-3 w-3 rounded border-slate-300"
              />
              <span>Hidden</span>
            </label>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {browseError && (
              <div
                role="alert"
                className="mb-2 flex items-start gap-1.5 rounded-lg border border-red-200 bg-red-50 px-2.5 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300"
              >
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{browseError}</span>
              </div>
            )}

            {browseLoading ? (
              <div className="flex items-center justify-center gap-2 py-8 text-xs text-slate-500">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>Loading folders...</span>
              </div>
            ) : listing && listing.directories.length === 0 ? (
              <div className="py-8 text-center text-xs text-slate-400 dark:text-slate-500">
                No subdirectories here
              </div>
            ) : (
              <ul className="space-y-0.5">
                {listing?.directories.map((dir) => (
                  <li key={dir.path}>
                    <button
                      type="button"
                      onClick={() => navigateDirectory(dir.path)}
                      className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-slate-700 transition hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      <Folder className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                      <span className="min-w-0 flex-1 truncate font-medium">
                        {dir.name}
                      </span>
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                    </button>
                  </li>
                ))}
              </ul>
            )}

            {listing?.truncated && (
              <p className="mt-2 px-2 text-[11px] text-slate-400 dark:text-slate-500">
                Showing first 200 folders
              </p>
            )}
          </div>

          <div className="flex shrink-0 items-center justify-between gap-2 border-t border-slate-200/80 px-3 py-2 dark:border-slate-800">
            <span className="min-w-0 truncate font-mono text-[11px] text-slate-500 dark:text-slate-400">
              {listing?.path ?? ""}
            </span>
            <button
              type="button"
              disabled={!listing?.path || browseLoading}
              onClick={() =>
                !browseLoading && listing?.path && selectPath(listing.path)
              }
              className="shrink-0 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-500 disabled:opacity-50"
            >
              Use this folder
            </button>
          </div>
        </div>
      )}
    </div>
  );

  return (
    <div ref={rootRef} className="relative min-w-0 flex-1">
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-label="Workspace"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((prev) => !prev)}
        className="flex w-full min-w-0 items-center gap-2 rounded-lg border border-slate-200/90 bg-slate-50/80 px-2.5 py-1.5 text-left transition hover:border-slate-300 hover:bg-white disabled:cursor-not-allowed disabled:opacity-60 dark:border-slate-700/80 dark:bg-slate-950/70 dark:hover:border-slate-600 dark:hover:bg-slate-900"
      >
        <FolderOpen className="h-3.5 w-3.5 shrink-0 text-indigo-500 dark:text-indigo-400" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span
              className={`truncate text-xs font-medium ${
                value
                  ? "text-slate-800 dark:text-slate-100"
                  : "text-slate-400 dark:text-slate-500"
              }`}
            >
              {displayName}
            </span>
            {value && (
              <span
                title={value}
                className="hidden min-w-0 truncate font-mono text-[11px] text-slate-400 sm:inline dark:text-slate-500"
              >
                {value}
              </span>
            )}
          </div>
        </div>
        {loading ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-slate-400" />
        ) : (
          <ChevronDown
            className={`h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform ${
              open ? "rotate-180" : ""
            }`}
          />
        )}
      </button>

      {open && (
        <dialog
          ref={panelRef}
          id={panelId}
          aria-label="Select workspace"
          onCancel={closePicker}
          className="fixed inset-0 z-50 m-0 flex h-full max-h-none w-full max-w-none flex-col bg-white p-0 text-inherit md:absolute md:inset-auto md:top-full md:left-0 md:mt-1.5 md:h-auto md:max-h-[min(420px,60vh)] md:w-[min(440px,calc(100vw-2rem))] md:rounded-xl md:border md:border-slate-200/90 md:bg-white/95 md:shadow-xl md:backdrop-blur-xl dark:bg-slate-900 dark:md:border-slate-700/80 dark:md:bg-slate-900/95"
        >
          {panelBody}
        </dialog>
      )}
    </div>
  );
}
