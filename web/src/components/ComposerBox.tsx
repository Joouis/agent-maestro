import { Loader2 } from "lucide-react";
import type { ReactNode } from "react";

interface ComposerBoxProps {
  children: ReactNode;
  controls: ReactNode;
  readOnly?: boolean;
  action: {
    disabled: boolean;
    busy: boolean;
    label: string;
    title?: string;
    onClick: () => void;
    icon: ReactNode;
  };
}

export function ComposerBox({
  children,
  controls,
  readOnly,
  action,
}: ComposerBoxProps) {
  return (
    <div
      data-testid="composer-box"
      className={`@container rounded-2xl border p-2 shadow-sm backdrop-blur-xl transition ${
        readOnly
          ? "border-slate-200/90 bg-white/75 dark:border-slate-800/90 dark:bg-slate-900/75"
          : "border-slate-200/95 bg-white/95 shadow-sm shadow-slate-900/5 focus-within:border-indigo-400 dark:border-slate-700/80 dark:bg-slate-900/95 dark:shadow-black/40 dark:focus-within:border-indigo-400/70"
      }`}
    >
      <div className="flex items-start gap-2 px-1.5">{children}</div>
      <div className="relative mt-1.5 flex items-center">
        {controls}
        <button
          type="button"
          disabled={action.disabled}
          aria-busy={action.busy || undefined}
          aria-label={action.label}
          title={action.title}
          onClick={(event) => {
            // A fast response can put a different action under the second click.
            if (event.detail <= 1) void action.onClick();
          }}
          className="group/action -my-1.5 -mr-1 ml-auto inline-flex size-11 shrink-0 items-center justify-center rounded-full text-white transition disabled:cursor-not-allowed disabled:opacity-35 disabled:aria-busy:opacity-70"
        >
          <span className="inline-flex size-[30px] items-center justify-center rounded-full bg-indigo-600 transition-colors group-enabled/action:group-hover/action:bg-indigo-700 dark:group-enabled/action:group-hover/action:bg-indigo-500">
            {action.busy ? (
              <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
            ) : (
              action.icon
            )}
          </span>
        </button>
      </div>
    </div>
  );
}
