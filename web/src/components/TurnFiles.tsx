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
      className="mt-3 rounded-xl border border-slate-200 bg-slate-50/70 text-xs text-slate-700 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200"
    >
      <summary
        onClick={remember}
        className="cursor-pointer rounded-xl px-3 py-3 font-medium focus-visible:outline-indigo-500"
      >
        Files changed · {files.size}
        {partial ? " · Partial" : ""}
      </summary>
      <p className="px-3 pb-2 text-[11px] text-slate-500 dark:text-slate-400">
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
            className="flex flex-wrap items-center gap-x-2 border-t border-slate-200 px-3 py-1 dark:border-slate-800"
          >
            <span
              dir="auto"
              className="min-w-0 flex-1 basis-40 py-1 font-mono wrap-anywhere"
            >
              {oldPath ? oldPath + " → " : ""}
              {path}
            </span>
            <span className="text-[11px] capitalize opacity-75">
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
                  className="min-h-10 rounded-lg px-2 font-semibold text-indigo-700 hover:bg-indigo-100 focus-visible:outline-indigo-500 dark:text-indigo-300 dark:hover:bg-indigo-950"
                >
                  {label}
                </button>
              );
            })}
          </div>
        );
      })}
    </details>
  );
}
