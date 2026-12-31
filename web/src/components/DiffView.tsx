import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { copyTextToClipboard } from "../utils/clipboard";
import {
  type DiffFile,
  type DiffFileStatus,
  type ParsedDiff,
  formatParsedDiffForCopy,
} from "../utils/diff";

const LARGE_DIFF_THRESHOLD = 120;
const LARGE_DIFF_PREVIEW_LINES = 80;
const AUTO_EXPAND_MAX_FILES = 3;

interface DiffChoice {
  open: boolean;
  expandedAll?: boolean;
}
export type DiffChoices = Map<string, DiffChoice>;

const STATUS_BADGE: Record<
  DiffFileStatus,
  { label: string; className: string }
> = {
  added: {
    label: "Added",
    className:
      "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300",
  },
  modified: {
    label: "Modified",
    className:
      "bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300",
  },
  deleted: {
    label: "Deleted",
    className: "bg-red-50 text-red-700 dark:bg-red-950/60 dark:text-red-300",
  },
  renamed: {
    label: "Renamed",
    className:
      "bg-indigo-50 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300",
  },
  write: {
    label: "Write",
    className: "bg-sky-50 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300",
  },
  append: {
    label: "Append",
    className:
      "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300",
  },
  cell_edit: {
    label: "Cell edit",
    className:
      "bg-violet-50 text-violet-700 dark:bg-violet-950/60 dark:text-violet-300",
  },
};

function DiffFileSection({
  file,
  choices,
  fileKey,
  defaultOpen,
  fileIndex,
  reveal,
  copyText,
  showCopy,
  hasRawToggle,
  compact,
}: {
  file: DiffFile;
  choices?: DiffChoices;
  fileKey: string;
  defaultOpen: boolean;
  fileIndex: number;
  reveal?: object;
  copyText?: string;
  showCopy: boolean;
  hasRawToggle: boolean;
  compact: boolean;
}) {
  const [local, setLocal] = useState<DiffChoice>();
  const saved = choices ? choices.get(fileKey) : local;
  const open = saved?.open ?? defaultOpen;
  const expandedAll = saved?.expandedAll ?? false;
  function remember(next: DiffChoice) {
    choices?.set(fileKey, next);
    setLocal(next);
  }
  useLayoutEffect(() => {
    if (reveal) remember({ ...saved, open: true });
  }, [reveal, choices, fileKey]);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle",
  );
  const mountedRef = useRef(true);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = async () => {
    const text =
      copyText ??
      formatParsedDiffForCopy({
        files: [file],
        totalAdditions: file.additions,
        totalDeletions: file.deletions,
        hasExactTotalStats: file.hasExactDiffStats,
      });
    const ok = await copyTextToClipboard(text);
    if (!mountedRef.current) {
      return;
    }
    setCopyState(ok ? "copied" : "failed");
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      if (mountedRef.current) {
        setCopyState("idle");
      }
      timerRef.current = undefined;
    }, 1500);
  };

  const badge = STATUS_BADGE[file.status];
  const isLarge = file.lines.length > LARGE_DIFF_THRESHOLD;
  const visibleLines =
    isLarge && !expandedAll
      ? file.lines.slice(0, LARGE_DIFF_PREVIEW_LINES)
      : file.lines;
  const hiddenCount = file.lines.length - visibleLines.length;

  const displayTitle =
    file.oldPath && file.oldPath !== file.path
      ? `${file.oldPath} → ${file.path}`
      : file.path;

  return (
    <div className="@container/diff overflow-hidden rounded-lg border border-slate-200/90 bg-white dark:border-slate-800 dark:bg-slate-950/90">
      <div
        data-testid="diff-file-header"
        className="flex flex-wrap items-center gap-x-1.5 border-b border-slate-200 bg-slate-50 px-2 text-xs dark:border-slate-800 dark:bg-slate-900"
      >
        <button
          type="button"
          onClick={() => remember({ ...saved, open: !open })}
          aria-expanded={open}
          data-diff-index={fileIndex}
          className={
            "flex min-w-0 flex-1 basis-28 items-center gap-1.5 rounded text-left focus-visible:-outline-offset-2 " +
            (compact
              ? "min-h-8 py-0.5 pointer-fine:min-h-7"
              : "min-h-11 py-1 pointer-fine:min-h-9")
          }
        >
          {open ? (
            <ChevronDown
              aria-hidden="true"
              className="size-3.5 shrink-0 text-slate-500 dark:text-slate-400"
            />
          ) : (
            <ChevronRight
              aria-hidden="true"
              className="size-3.5 shrink-0 text-slate-500 dark:text-slate-400"
            />
          )}
          <FileCode2
            aria-hidden="true"
            className="hidden size-3.5 shrink-0 text-slate-500 @min-[22rem]/diff:block dark:text-slate-400"
          />
          <span
            title={displayTitle}
            className="min-w-0 font-mono font-medium wrap-anywhere text-slate-700 dark:text-slate-200"
          >
            {displayTitle}
          </span>
        </button>

        <span
          className={`shrink-0 rounded px-1.5 py-0.5 text-xs font-medium ${badge.className}`}
        >
          {badge.label}
        </span>

        {file.badgeNote && (
          <span className="shrink-0 rounded bg-slate-200/80 px-1.5 py-0.5 text-xs font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">
            {file.badgeNote}
          </span>
        )}

        {file.hasExactDiffStats && (
          <span
            data-testid="diff-file-stats"
            className="flex shrink-0 items-center gap-1 font-mono text-xs font-medium tabular-nums"
          >
            {file.additions > 0 && (
              <span className="text-emerald-700 dark:text-emerald-400">
                +{file.additions}
              </span>
            )}
            {file.deletions > 0 && (
              <span className="text-red-700 dark:text-red-400">
                -{file.deletions}
              </span>
            )}
          </span>
        )}

        {showCopy && (
          <button
            type="button"
            data-testid="diff-copy-button"
            onClick={() => void handleCopy()}
            aria-label="Copy diff"
            title={
              copyState === "copied"
                ? "Copied"
                : copyState === "failed"
                  ? "Copy failed"
                  : "Copy diff"
            }
            className={
              "-me-1 inline-flex shrink-0 items-center justify-center rounded-md text-slate-600 hover:bg-slate-200/80 hover:text-slate-900 focus-visible:-outline-offset-2 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200 " +
              (compact
                ? "size-8 pointer-fine:size-7"
                : "size-11 pointer-fine:size-8")
            }
          >
            {copyState === "copied" ? (
              <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
            ) : copyState === "failed" ? (
              <AlertCircle className="h-3 w-3 text-red-500 dark:text-red-400" />
            ) : (
              <Copy className="h-3 w-3" />
            )}
          </button>
        )}

        <span className="sr-only" aria-live="polite">
          {copyState === "copied"
            ? "Copied diff to clipboard"
            : copyState === "failed"
              ? "Failed to copy diff"
              : ""}
        </span>
      </div>

      {open && (
        <div
          className={
            "overflow-x-auto font-mono text-xs " +
            (compact ? "leading-snug" : "leading-5")
          }
        >
          {visibleLines.length === 0 ? (
            <div
              className={
                "px-3 text-xs italic text-slate-500 dark:text-slate-400 " +
                (compact ? "py-1.5" : "py-2")
              }
            >
              {file.status === "deleted"
                ? "File deleted (deleted contents omitted in patch)."
                : file.status === "renamed"
                  ? "File renamed without content changes."
                  : "No line changes to display."}
            </div>
          ) : (
            <div className="min-w-max">
              {visibleLines.map((line, idx) => {
                if (line.kind === "hunk") {
                  return (
                    <div
                      key={idx}
                      data-diff-kind="hunk"
                      className={
                        "flex bg-indigo-50/75 px-2.5 text-indigo-700 dark:bg-indigo-950/45 dark:text-indigo-300 " +
                        (compact ? "py-px" : "py-0.5")
                      }
                    >
                      <span className="whitespace-pre">{line.text}</span>
                    </div>
                  );
                }
                if (line.kind === "meta") {
                  return (
                    <div
                      key={idx}
                      data-diff-kind="meta"
                      className={
                        "flex bg-slate-50/80 px-2.5 italic text-slate-500 dark:bg-slate-900/60 dark:text-slate-400 " +
                        (compact ? "py-px" : "py-0.5")
                      }
                    >
                      <span className="whitespace-pre">{line.text}</span>
                    </div>
                  );
                }

                const isAdd = line.kind === "add";
                const isDel = line.kind === "del";
                const rowClass = isAdd
                  ? "bg-emerald-50/85 text-emerald-950 dark:bg-emerald-950/40 dark:text-emerald-200"
                  : isDel
                    ? "bg-red-50/85 text-red-950 dark:bg-red-950/40 dark:text-red-200"
                    : "text-slate-700 dark:text-slate-300";
                const gutterClass = isAdd
                  ? "bg-emerald-100/70 text-emerald-700/80 dark:bg-emerald-950/70 dark:text-emerald-400/80"
                  : isDel
                    ? "bg-red-100/70 text-red-700/80 dark:bg-red-950/70 dark:text-red-400/80"
                    : "bg-slate-50/70 text-slate-400 dark:bg-slate-900/50 dark:text-slate-500";
                const sign = isAdd ? "+" : isDel ? "-" : " ";
                const signClass = isAdd
                  ? "text-emerald-700 dark:text-emerald-400"
                  : isDel
                    ? "text-red-700 dark:text-red-400"
                    : "text-slate-400 dark:text-slate-600";

                return (
                  <div
                    key={idx}
                    data-diff-kind={line.kind}
                    className={`flex ${rowClass}`}
                  >
                    {file.hasLineNumbers && (
                      <>
                        <span
                          aria-hidden="true"
                          className={`w-10 shrink-0 select-none border-r border-slate-200/60 pr-1.5 text-right tabular-nums dark:border-slate-800/70 ${gutterClass}`}
                        >
                          {line.oldLine ?? ""}
                        </span>
                        <span
                          aria-hidden="true"
                          className={`w-10 shrink-0 select-none border-r border-slate-200/60 pr-1.5 text-right tabular-nums dark:border-slate-800/70 ${gutterClass}`}
                        >
                          {line.newLine ?? ""}
                        </span>
                      </>
                    )}
                    <span
                      className={`w-5 shrink-0 pl-1.5 text-center font-semibold ${signClass}`}
                    >
                      {sign}
                    </span>
                    <span className="flex-1 pr-3 whitespace-pre">
                      {line.text}
                    </span>
                  </div>
                );
              })}
            </div>
          )}

          {isLarge && (
            <div
              className={
                "border-t border-slate-200/80 bg-slate-50/80 px-2.5 text-center dark:border-slate-800 dark:bg-slate-900/70 " +
                (compact ? "py-1" : "py-1.5")
              }
            >
              <button
                type="button"
                data-testid="diff-expand-all"
                onClick={() => remember({ open, expandedAll: !expandedAll })}
                className={
                  "rounded font-sans text-xs font-medium text-indigo-700 hover:underline focus-visible:-outline-offset-2 dark:text-indigo-300 " +
                  (compact
                    ? "min-h-8 pointer-fine:min-h-7"
                    : "min-h-11 pointer-fine:min-h-8")
                }
              >
                {expandedAll
                  ? "Collapse diff"
                  : `Show all ${file.lines.length} lines (${hiddenCount} hidden)`}
              </button>
            </div>
          )}

          {file.truncated && (
            <div className="border-t border-amber-200/80 bg-amber-50/70 px-2.5 py-1 font-sans text-xs text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-300">
              {hasRawToggle
                ? "Diff truncated for safe rendering — switch to Raw to inspect the full payload."
                : "Diff truncated for safe rendering — use Copy to inspect the full diff."}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export interface DiffViewProps {
  choices?: DiffChoices;
  reveal?: { index?: number };
  diff: ParsedDiff;
  /** Optional raw unified diff text to copy verbatim (e.g. from a Markdown fence). */
  rawText?: string;
  /** True when rendered inside a tool card that provides a Raw toggle. */
  hasRawToggle?: boolean;
  /** Use denser vertical rhythm inside expanded tool details. */
  compact?: boolean;
}

export function DiffView({
  choices,
  diff,
  rawText,
  hasRawToggle = false,
  compact = false,
  reveal,
}: DiffViewProps) {
  const isSingleFile = diff.files.length === 1;

  return (
    <div
      data-testid="diff-view"
      data-compact={compact ? "" : undefined}
      className={compact ? "my-1.5 space-y-1.5" : "my-2 space-y-2"}
    >
      {diff.files.map((file, index) => (
        <DiffFileSection
          key={`${file.path}-${index}`}
          fileKey={`${file.path}-${index}`}
          choices={choices}
          file={file}
          fileIndex={index}
          defaultOpen={index < AUTO_EXPAND_MAX_FILES}
          reveal={reveal?.index === index ? reveal : undefined}
          copyText={isSingleFile ? rawText : undefined}
          showCopy={true}
          hasRawToggle={hasRawToggle}
          compact={compact}
        />
      ))}
      {diff.truncated && !diff.files.some((f) => f.truncated) && (
        <div className="rounded-md border border-amber-200/80 bg-amber-50/70 px-2.5 py-1 text-xs text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-300">
          Additional diff content was truncated for safe rendering.
        </div>
      )}
    </div>
  );
}
