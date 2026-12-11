import {
  AlertCircle,
  Check,
  Code2,
  Copy,
  Eye,
  GitBranch,
  Loader2,
  Maximize2,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { ResolvedTheme } from "../theme";
import { copyTextToClipboard } from "../utils/clipboard";
import {
  MermaidRenderError,
  type MermaidRenderResult,
  cancelMermaidRender,
  scheduleMermaidRender,
} from "../utils/mermaidLoader";

const STREAMING_DEBOUNCE_MS = 250;
const STREAMING_ERROR_SETTLE_MS = 1_500;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 3;
const ZOOM_STEP = 0.25;

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function isElementFocusable(el: HTMLElement | null): el is HTMLElement {
  return Boolean(
    el &&
    el.isConnected &&
    el.getClientRects().length > 0 &&
    !el.hasAttribute("disabled") &&
    el.getAttribute("aria-disabled") !== "true",
  );
}

function MermaidLightbox({
  open,
  blobUrl,
  width,
  height,
  alt,
  returnFocusRef,
  onClose,
}: {
  open: boolean;
  blobUrl: string;
  width: number;
  height: number;
  alt: string;
  returnFocusRef: React.RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}) {
  const [zoom, setZoom] = useState(1);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) {
      return;
    }
    setZoom(1);

    const rootEl = document.getElementById("root") as
      (HTMLElement & { inert?: boolean }) | null;
    const prevInert = rootEl?.inert ?? false;
    if (rootEl) {
      rootEl.inert = true;
    }
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    // Move initial focus inside dialog synchronously.
    closeBtnRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key === "Tab" && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter(isElementFocusable);
        if (focusables.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (event.shiftKey) {
          if (
            !active ||
            active === first ||
            !dialogRef.current.contains(active)
          ) {
            event.preventDefault();
            last.focus();
          }
        } else {
          if (
            !active ||
            active === last ||
            !dialogRef.current.contains(active)
          ) {
            event.preventDefault();
            first.focus();
          }
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      if (rootEl) {
        rootEl.inert = prevInert;
      }
      document.body.style.overflow = prevOverflow;

      const trigger = returnFocusRef.current;
      if (isElementFocusable(trigger)) {
        trigger.focus();
      } else {
        const fallbacks = Array.from(
          document.querySelectorAll<HTMLElement>("[data-modal-focus-fallback]"),
        );
        const visibleFallback = fallbacks.find(isElementFocusable);
        if (visibleFallback) {
          visibleFallback.focus();
        }
      }
    };
  }, [open, returnFocusRef]);

  if (!open || typeof document === "undefined") {
    return null;
  }

  const baseWidth = Math.max(width, 240);
  const scaledWidth = Math.round(baseWidth * zoom);

  return createPortal(
    <div
      data-testid="mermaid-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label="Mermaid diagram preview"
      className="fixed inset-0 z-50 flex flex-col bg-slate-950/75 p-3 backdrop-blur-xs sm:p-6"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        className="mx-auto flex h-full w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-2xl dark:border-slate-800 dark:bg-slate-900"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-200/80 px-3 py-2 dark:border-slate-800">
          <div className="flex items-center gap-1.5 text-xs font-medium text-slate-700 dark:text-slate-200">
            <GitBranch className="h-3.5 w-3.5 text-indigo-500 dark:text-indigo-400" />
            <span>Mermaid diagram</span>
            <span className="font-mono text-[11px] text-slate-400">
              {Math.round(zoom * 100)}%
            </span>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              data-testid="mermaid-zoom-out"
              disabled={zoom <= MIN_ZOOM}
              onClick={() => {
                const next = Math.max(
                  MIN_ZOOM,
                  Number((zoom - ZOOM_STEP).toFixed(2)),
                );
                setZoom(next);
                if (next <= MIN_ZOOM) {
                  closeBtnRef.current?.focus();
                }
              }}
              aria-label="Zoom out"
              title="Zoom out"
              className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-slate-200 text-slate-600 transition hover:bg-slate-100 disabled:opacity-40 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              <ZoomOut className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              data-testid="mermaid-zoom-reset"
              disabled={zoom === 1}
              onClick={() => {
                setZoom(1);
                closeBtnRef.current?.focus();
              }}
              aria-label="Reset zoom"
              title="Reset zoom"
              className="inline-flex h-7 items-center gap-1 rounded-md border border-slate-200 px-2 text-[11px] font-medium text-slate-600 transition hover:bg-slate-100 disabled:opacity-40 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              <RotateCcw className="h-3 w-3" />
              <span className="hidden sm:inline">Reset</span>
            </button>
            <button
              type="button"
              data-testid="mermaid-zoom-in"
              disabled={zoom >= MAX_ZOOM}
              onClick={() => {
                const next = Math.min(
                  MAX_ZOOM,
                  Number((zoom + ZOOM_STEP).toFixed(2)),
                );
                setZoom(next);
                if (next >= MAX_ZOOM) {
                  closeBtnRef.current?.focus();
                }
              }}
              aria-label="Zoom in"
              title="Zoom in"
              className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-slate-200 text-slate-600 transition hover:bg-slate-100 disabled:opacity-40 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              <ZoomIn className="h-3.5 w-3.5" />
            </button>
            <button
              ref={closeBtnRef}
              type="button"
              data-testid="mermaid-lightbox-close"
              onClick={onClose}
              aria-label="Close diagram preview"
              title="Close (Esc)"
              className="ml-1 inline-flex h-7 w-7 items-center justify-center rounded-md text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-auto bg-white p-4 dark:bg-slate-900">
          <div className="flex min-h-full min-w-max items-center justify-center">
            <img
              src={blobUrl}
              alt={alt}
              style={{
                width: `${scaledWidth}px`,
                maxWidth: "none",
                aspectRatio: `${width} / ${height}`,
              }}
              className="block h-auto rounded"
            />
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export interface MermaidBlockProps {
  code: string;
  resolvedTheme: ResolvedTheme;
  isStreaming?: boolean;
}

export function MermaidBlock({
  code,
  resolvedTheme,
  isStreaming = false,
}: MermaidBlockProps) {
  const blockKey = useId();
  const srSourceId = useId();
  const [viewMode, setViewMode] = useState<"diagram" | "source">("diagram");
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [retryCounter, setRetryCounter] = useState(0);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle",
  );
  const [renderState, setRenderState] = useState<{
    status: "loading" | "ready" | "streaming_wait" | "error";
    result?: MermaidRenderResult;
    errorMessage?: string;
    canRetry?: boolean;
  }>({ status: "loading" });
  const [blobUrl, setBlobUrl] = useState<string | null>(null);

  const expandBtnRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef(true);
  const generationRef = useRef(0);
  const lastCodeChangeAtRef = useRef<number>(Date.now());
  const prevCodeRef = useRef<string>(code);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const lastCommittedReadyRef = useRef<{
    code: string;
    theme: ResolvedTheme;
  } | null>(null);
  const lastHandledRetryRef = useRef(0);

  const handleCloseLightbox = useCallback(() => {
    setLightboxOpen(false);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelMermaidRender(blockKey);
      if (copyTimerRef.current !== undefined) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, [blockKey]);

  // Create and revoke Blob URLs strictly inside effects (React 19 <StrictMode>
  // safe): each effect invocation owns its created URL and revokes it in cleanup
  // on replacement or unmount.
  const svgMarkup = renderState.result?.svg;
  useEffect(() => {
    if (!svgMarkup) {
      setBlobUrl(null);
      return;
    }

    const blob = new Blob([svgMarkup], {
      type: "image/svg+xml;charset=utf-8",
    });
    const nextUrl = URL.createObjectURL(blob);
    setBlobUrl(nextUrl);

    return () => {
      URL.revokeObjectURL(nextUrl);
    };
  }, [svgMarkup]);

  // Close lightbox automatically if source becomes empty or diagram is no longer renderable.
  useEffect(() => {
    if (
      lightboxOpen &&
      (!code.trim() || !svgMarkup || renderState.status === "error")
    ) {
      setLightboxOpen(false);
    }
  }, [code, lightboxOpen, renderState.status, svgMarkup]);

  useEffect(() => {
    const codeChanged = prevCodeRef.current !== code;
    if (codeChanged) {
      prevCodeRef.current = code;
      lastCodeChangeAtRef.current = Date.now();
    }
    const retryTriggered = lastHandledRetryRef.current !== retryCounter;
    if (retryTriggered) {
      lastHandledRetryRef.current = retryCounter;
    }

    // Skip redundant ELK re-layout when `isStreaming` flips false for an already
    // rendered (code, resolvedTheme) pair.
    if (
      !codeChanged &&
      !retryTriggered &&
      lastCommittedReadyRef.current?.code === code &&
      lastCommittedReadyRef.current?.theme === resolvedTheme
    ) {
      return;
    }

    const gen = ++generationRef.current;
    let settleTimer: number | undefined;
    let debounceTimer: number | undefined;

    const runRender = () => {
      setRenderState((prev) => {
        if (prev.status === "ready" && prev.result) {
          return prev;
        }
        // Preserve existing error / streaming_wait UI across theme-only re-renders.
        if (
          !codeChanged &&
          (prev.status === "error" || prev.status === "streaming_wait")
        ) {
          return prev;
        }
        return { status: "loading" };
      });
      void scheduleMermaidRender(blockKey, code, resolvedTheme)
        .then((res) => {
          if (!mountedRef.current || generationRef.current !== gen) {
            return;
          }
          lastCommittedReadyRef.current = { code, theme: resolvedTheme };
          setRenderState({
            status: "ready",
            result: res,
          });
        })
        .catch((err: unknown) => {
          if (!mountedRef.current || generationRef.current !== gen) {
            return;
          }
          if (err instanceof MermaidRenderError && err.code === "cancelled") {
            return;
          }
          lastCommittedReadyRef.current = null;
          const message =
            err instanceof Error
              ? err.message
              : "Failed to render Mermaid diagram";
          const canRetry =
            err instanceof MermaidRenderError && err.code === "queue_full";

          const elapsedSinceChange = Date.now() - lastCodeChangeAtRef.current;
          if (isStreaming && elapsedSinceChange < STREAMING_ERROR_SETTLE_MS) {
            setRenderState({
              status: "streaming_wait",
              errorMessage: message,
              canRetry,
            });
            settleTimer = window.setTimeout(() => {
              if (!mountedRef.current || generationRef.current !== gen) {
                return;
              }
              setRenderState((prev) =>
                prev.status === "streaming_wait"
                  ? {
                      status: "error",
                      errorMessage: message,
                      canRetry,
                    }
                  : prev,
              );
            }, STREAMING_ERROR_SETTLE_MS - elapsedSinceChange);
            return;
          }

          setRenderState({
            status: "error",
            errorMessage: message,
            canRetry,
          });
        });
    };

    if (isStreaming && codeChanged) {
      debounceTimer = window.setTimeout(runRender, STREAMING_DEBOUNCE_MS);
    } else {
      runRender();
    }

    return () => {
      if (debounceTimer !== undefined) {
        window.clearTimeout(debounceTimer);
      }
      if (settleTimer !== undefined) {
        window.clearTimeout(settleTimer);
      }
    };
  }, [blockKey, code, resolvedTheme, isStreaming, retryCounter]);

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(code);
    if (!mountedRef.current) {
      return;
    }
    setCopyState(ok ? "copied" : "failed");
    if (copyTimerRef.current !== undefined) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      if (mountedRef.current) {
        setCopyState("idle");
      }
      copyTimerRef.current = undefined;
    }, 1500);
  };

  const canExpand =
    renderState.status === "ready" &&
    Boolean(blobUrl) &&
    Boolean(renderState.result);
  const altLabel = renderState.result?.ariaLabel || "Mermaid diagram";

  return (
    <div
      data-testid="mermaid-block"
      className="my-2.5 overflow-hidden rounded-xl border border-slate-200/90 bg-white dark:border-slate-800 dark:bg-slate-900/95"
    >
      <div className="flex items-center justify-between gap-2 border-b border-slate-200/80 bg-slate-50/90 px-3 py-1.5 text-[11px] dark:border-slate-800 dark:bg-slate-900">
        <div className="flex items-center gap-1.5 font-medium text-slate-600 dark:text-slate-300">
          <GitBranch className="h-3.5 w-3.5 text-indigo-500 dark:text-indigo-400" />
          <span>Mermaid</span>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            data-testid="mermaid-toggle-source"
            onClick={() =>
              setViewMode((m) => (m === "diagram" ? "source" : "diagram"))
            }
            aria-label={
              viewMode === "diagram" ? "View Mermaid source" : "View diagram"
            }
            className="inline-flex h-6 items-center gap-1 rounded-md border border-slate-200/90 bg-white px-2 text-[11px] font-medium text-slate-600 transition hover:bg-slate-100 hover:text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700 dark:hover:text-slate-100"
          >
            {viewMode === "diagram" ? (
              <>
                <Code2 className="h-3 w-3" />
                <span>Source</span>
              </>
            ) : (
              <>
                <Eye className="h-3 w-3" />
                <span>Diagram</span>
              </>
            )}
          </button>

          <button
            type="button"
            data-testid="mermaid-copy"
            onClick={() => void handleCopy()}
            aria-label="Copy Mermaid source"
            title={
              copyState === "copied"
                ? "Copied"
                : copyState === "failed"
                  ? "Copy failed"
                  : "Copy source"
            }
            className="inline-flex h-6 w-6 items-center justify-center rounded-md text-slate-500 transition hover:bg-slate-200/80 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          >
            {copyState === "copied" ? (
              <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
            ) : copyState === "failed" ? (
              <AlertCircle className="h-3.5 w-3.5 text-red-500 dark:text-red-400" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
          </button>

          <button
            ref={expandBtnRef}
            type="button"
            data-testid="mermaid-expand"
            disabled={!canExpand}
            onClick={() => setLightboxOpen(true)}
            aria-label="Expand Mermaid diagram"
            title="Expand diagram"
            className="inline-flex h-6 w-6 items-center justify-center rounded-md text-slate-500 transition hover:bg-slate-200/80 hover:text-slate-800 disabled:opacity-40 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </button>
        </div>

        <span className="sr-only" aria-live="polite">
          {copyState === "copied"
            ? "Copied Mermaid source to clipboard"
            : copyState === "failed"
              ? "Failed to copy Mermaid source"
              : ""}
        </span>
      </div>

      {viewMode === "source" ? (
        <pre className="!m-0 !rounded-none !border-0 overflow-x-auto bg-slate-900 p-3 font-mono text-xs leading-relaxed text-slate-100">
          <code>{code}</code>
        </pre>
      ) : renderState.status === "ready" && blobUrl && renderState.result ? (
        <div
          data-testid="mermaid-svg-container"
          className="overflow-x-auto bg-white p-3 dark:bg-slate-900"
        >
          <span id={srSourceId} className="sr-only">
            Mermaid diagram ({code.split("\n").length} lines). Use the Source
            button to read the full diagram source.
          </span>
          <img
            src={blobUrl}
            alt={altLabel}
            aria-describedby={srSourceId}
            width={Math.round(renderState.result.width)}
            height={Math.round(renderState.result.height)}
            style={{
              maxWidth: "100%",
              height: "auto",
            }}
            className="mx-auto block"
          />
        </div>
      ) : renderState.status === "loading" ? (
        <div className="flex min-h-24 items-center justify-center gap-2 p-4 text-xs text-slate-500 dark:text-slate-400">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>Rendering diagram...</span>
        </div>
      ) : renderState.status === "streaming_wait" ? (
        <div>
          <div className="flex items-center gap-2 border-b border-slate-200/80 bg-slate-50/70 px-3 py-1.5 text-[11px] text-slate-500 dark:border-slate-800 dark:bg-slate-900/60 dark:text-slate-400">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>Waiting for diagram...</span>
          </div>
          <pre className="!m-0 !rounded-none !border-0 overflow-x-auto bg-slate-900 p-3 font-mono text-xs leading-relaxed text-slate-100">
            <code>{code}</code>
          </pre>
        </div>
      ) : (
        <div>
          <div
            data-testid="mermaid-error"
            role="status"
            className="flex items-center justify-between gap-2 border-b border-amber-200/80 bg-amber-50/80 px-3 py-1.5 text-[11px] text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/50 dark:text-amber-200"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 break-words">
                Unable to render diagram: {renderState.errorMessage}
              </span>
            </div>
            {renderState.canRetry && (
              <button
                type="button"
                onClick={() => setRetryCounter((n) => n + 1)}
                className="shrink-0 rounded border border-amber-300 bg-white px-2 py-0.5 text-[10px] font-medium text-amber-900 hover:bg-amber-100 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200"
              >
                Retry
              </button>
            )}
          </div>
          <pre className="!m-0 !rounded-none !border-0 overflow-x-auto bg-slate-900 p-3 font-mono text-xs leading-relaxed text-slate-100">
            <code>{code}</code>
          </pre>
        </div>
      )}

      {canExpand && blobUrl && renderState.result && (
        <MermaidLightbox
          open={lightboxOpen}
          blobUrl={blobUrl}
          width={renderState.result.width}
          height={renderState.result.height}
          alt={altLabel}
          returnFocusRef={expandBtnRef}
          onClose={handleCloseLightbox}
        />
      )}
    </div>
  );
}
