import { Loader2 } from "lucide-react";
import type { ReactNode } from "react";

interface ComposerBoxAction {
  disabled: boolean;
  busy?: boolean;
  label: string;
  title?: string;
  onClick: () => void;
  icon: ReactNode;
}

interface ComposerBoxProps {
  children: ReactNode;
  controls: ReactNode;
  readOnly?: boolean;
  secondaryAction?: ComposerBoxAction;
  action: ComposerBoxAction & { busy: boolean };
}

export function ComposerBox({
  children,
  controls,
  readOnly,
  secondaryAction,
  action,
}: ComposerBoxProps) {
  return (
    <div
      data-testid="composer-box"
      className={`@container rounded-[1.25rem] border px-2 pt-2.5 pb-1.5 shadow-[0_1px_2px_rgb(22_28_46/5%),0_12px_32px_-16px_rgb(22_28_46/20%)] transition-colors dark:shadow-black/30 ${
        readOnly
          ? "border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-900"
          : "border-slate-200 bg-white focus-within:border-indigo-400 dark:border-slate-700/80 dark:bg-slate-900 dark:focus-within:border-indigo-400/70"
      }`}
    >
      <div className="flex items-start gap-2 px-1.5">{children}</div>
      <div className="relative mt-1.5 flex items-center">
        {controls}
        {secondaryAction && (
          <button
            type="button"
            disabled={secondaryAction.disabled}
            aria-busy={secondaryAction.busy || undefined}
            aria-label={secondaryAction.label}
            title={secondaryAction.title}
            onClick={(event) => {
              if (event.detail <= 1) void secondaryAction.onClick();
            }}
            className="group/secondary -my-1.5 ml-auto inline-flex size-11 shrink-0 items-center justify-center rounded-full transition disabled:cursor-not-allowed disabled:aria-busy:opacity-70"
          >
            <span
              className={`inline-flex size-7.5 items-center justify-center rounded-full border transition-colors ${
                secondaryAction.disabled && !secondaryAction.busy
                  ? "border-slate-200 bg-slate-100 text-slate-400 dark:border-slate-800 dark:bg-slate-800/80 dark:text-slate-500"
                  : "border-slate-200 bg-slate-100 text-slate-700 group-enabled/secondary:group-hover/secondary:border-slate-300 group-enabled/secondary:group-hover/secondary:bg-slate-200 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:group-enabled/secondary:group-hover/secondary:border-slate-600 dark:group-enabled/secondary:group-hover/secondary:bg-slate-700"
              }`}
            >
              {secondaryAction.busy ? (
                <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
              ) : (
                secondaryAction.icon
              )}
            </span>
          </button>
        )}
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
          className={`group/action -my-1.5 -mr-1 ${
            secondaryAction ? "" : "ml-auto"
          } inline-flex size-11 shrink-0 items-center justify-center rounded-full text-white transition disabled:cursor-not-allowed disabled:aria-busy:opacity-70`}
        >
          <span
            className={`inline-flex size-7.5 items-center justify-center rounded-full transition-colors ${
              action.disabled && !action.busy
                ? "bg-slate-200 text-slate-500 dark:bg-slate-800 dark:text-slate-400"
                : "bg-indigo-600 group-enabled/action:group-hover/action:bg-indigo-700 dark:group-enabled/action:group-hover/action:bg-indigo-500"
            }`}
          >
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
