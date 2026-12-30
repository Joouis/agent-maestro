import { ChevronRight, Files } from "lucide-react";

import type { EditLink, TurnChanges } from "./turnChanges";

export function TurnFiles({
  changes,
  remember,
  reveal,
}: {
  changes: TurnChanges;
  remember: () => void;
  reveal: (link: EditLink) => void;
}) {
  const { files, partial } = changes;
  return (
    <details
      data-turn-files=""
      data-reading-key={"files:" + changes.opener.id}
      data-reading-seq={changes.opener.seq}
      className="group/files min-w-0 px-1 text-podium-detail text-slate-700 dark:text-slate-300"
    >
      <summary
        onClick={remember}
        className="podium-activity-label -mx-1 flex w-fit max-w-full cursor-pointer list-none items-center gap-1.5 tabular-nums [&::-webkit-details-marker]:hidden"
      >
        <Files
          aria-hidden="true"
          className="size-3.5 shrink-0"
          strokeWidth={1.75}
        />
        <span>
          Files changed · {files.size}
          {partial ? " · Partial" : ""}
        </span>
        <ChevronRight
          aria-hidden="true"
          className="size-3.5 shrink-0 group-open/files:rotate-90"
        />
      </summary>
      <p className="pb-1 text-xs text-slate-600 dark:text-slate-400">
        Recognized edits in this turn
        {partial ? ". Some details are missing or truncated." : ""}
      </p>
      {[...files].map(([path, entries]) => {
        const first = entries[0];
        const oldPath = entries.find((e) => e.oldPath)?.oldPath;
        const counts =
          entries.length === 1 && !partial ? first.counts : undefined;
        return (
          <div
            key={path}
            data-changed-path={path}
            className="flex flex-wrap items-center gap-x-3 gap-y-0.5 border-t border-slate-200 py-0.5 dark:border-slate-800"
          >
            <span
              dir="auto"
              className="min-w-0 flex-1 basis-28 font-mono wrap-anywhere text-slate-800 dark:text-slate-200"
            >
              {oldPath ? oldPath + " → " : ""}
              {path}
            </span>
            <div className="ms-auto flex max-w-full flex-wrap items-center justify-end gap-x-2">
              <span className="text-xs capitalize text-slate-600 dark:text-slate-400">
                {entries.length > 1
                  ? entries.length + " edits"
                  : first.action.replace("_", " ")}
              </span>
              {counts && (
                <span className="font-mono tabular-nums">
                  <span className="text-emerald-700 dark:text-emerald-400">
                    +{counts[0]}
                  </span>{" "}
                  <span className="text-red-700 dark:text-red-400">
                    −{counts[1]}
                  </span>
                </span>
              )}
              {entries.map((link, i) => {
                const mode = link.index === undefined ? "Raw" : "Diff";
                const label = entries.length > 1 ? mode + " " + (i + 1) : mode;
                return (
                  <button
                    type="button"
                    key={i}
                    onClick={() => reveal(link)}
                    aria-label={label + " for " + path}
                    className="min-h-8 min-w-10 rounded-md px-2 font-medium text-indigo-700 hover:bg-indigo-50 focus-visible:-outline-offset-2 pointer-fine:min-h-6 dark:text-indigo-300 dark:hover:bg-indigo-950"
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>
        );
      })}
    </details>
  );
}
