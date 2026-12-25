import {
  ArrowLeft,
  ArrowRight,
  Check,
  Loader2,
  MessageCircleQuestion,
} from "lucide-react";
import type { ReactNode } from "react";

export function questionCardSurface(placement: "inline" | "dock"): string {
  return placement === "dock"
    ? "border-indigo-200/80 bg-white/95 shadow-sm shadow-indigo-950/[0.04] backdrop-blur-xl dark:border-indigo-400/25 dark:bg-slate-900/95 dark:shadow-black/35"
    : "border-indigo-200/85 bg-white shadow-xs shadow-indigo-950/[0.03] dark:border-indigo-400/30 dark:bg-slate-900/95";
}

export function QuestionStepHeader({
  label,
  currentStep,
  total,
  mutedIcon,
  showIcon = true,
  className = "",
}: {
  label?: string;
  currentStep?: number;
  total?: number;
  mutedIcon?: boolean;
  showIcon?: boolean;
  className?: string;
}) {
  const showProgress =
    typeof currentStep === "number" && typeof total === "number" && total > 1;
  if (!label && !showProgress) return null;
  return (
    <div
      className={`flex items-center justify-between gap-3 text-xs font-medium text-slate-500 dark:text-slate-400 ${className}`}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        {showIcon && (
          <MessageCircleQuestion
            aria-hidden="true"
            className={`size-3.5 shrink-0 ${
              mutedIcon
                ? "text-slate-400 dark:text-slate-500"
                : "podium-pending-icon"
            }`}
          />
        )}
        {label && <span className="min-w-0 wrap-anywhere">{label}</span>}
      </span>
      {showProgress && (
        <span
          aria-live="polite"
          className="shrink-0 tabular-nums text-slate-500 dark:text-slate-400"
        >
          Question {currentStep + 1} of {total}
        </span>
      )}
    </div>
  );
}

export function QuestionOptionRow({
  selected,
  multiSelect,
  disabled,
  onClick,
  label,
  description,
  className = "",
}: {
  selected: boolean;
  multiSelect?: boolean;
  disabled?: boolean;
  onClick: () => void;
  label: ReactNode;
  description?: ReactNode;
  className?: string;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={selected}
      onClick={onClick}
      className={`group flex min-h-11 w-full min-w-0 items-start gap-3 rounded-xl border px-3 py-2.5 text-left motion-safe:transition-[background-color,border-color,color,transform] motion-safe:duration-150 motion-safe:active:scale-[0.995] disabled:cursor-not-allowed disabled:opacity-50 ${
        selected
          ? "border-indigo-400/85 bg-indigo-50/75 text-indigo-950 dark:border-indigo-400/65 dark:bg-indigo-500/[0.14] dark:text-indigo-50"
          : "border-transparent bg-transparent text-slate-800 hover:bg-slate-100/80 dark:text-slate-100 dark:hover:bg-slate-800/65"
      } ${className}`}
    >
      <span
        aria-hidden="true"
        className={`mt-[3px] grid size-4 shrink-0 place-items-center border-[1.5px] motion-safe:transition-colors ${
          multiSelect ? "rounded-[5px]" : "rounded-full"
        } ${
          selected
            ? "border-indigo-600 bg-indigo-600 text-white dark:border-indigo-400 dark:bg-indigo-400 dark:text-slate-950"
            : "border-slate-400/90 group-hover:border-slate-500 dark:border-slate-500 dark:group-hover:border-slate-400"
        }`}
      >
        {selected &&
          (multiSelect ? (
            <Check className="size-2.5" strokeWidth={3} />
          ) : (
            <span className="size-1.5 rounded-full bg-current" />
          ))}
      </span>
      <span className="min-w-0 flex-1 wrap-anywhere">
        <span className="block text-sm font-medium leading-5">{label}</span>
        {description && (
          <span
            className={`mt-0.5 block text-xs leading-relaxed font-normal ${
              selected
                ? "text-indigo-900/75 dark:text-indigo-200/80"
                : "text-slate-500 dark:text-slate-400"
            }`}
          >
            {description}
          </span>
        )}
      </span>
    </button>
  );
}

export function questionCustomInputClass(
  hasOptions: boolean,
  hasValue = false,
): string {
  const base =
    "min-h-11 w-full min-w-0 flex-1 text-base text-slate-900 outline-none placeholder:text-slate-500 motion-safe:transition-[background-color,border-color,box-shadow] disabled:cursor-not-allowed disabled:opacity-50 sm:text-sm dark:text-slate-100 dark:placeholder:text-slate-400";
  if (hasOptions) {
    const rest = hasValue
      ? "rounded-xl border-indigo-400/80 bg-indigo-50/45 dark:border-indigo-400/60 dark:bg-indigo-500/[0.1]"
      : "rounded-none border-transparent bg-transparent shadow-[inset_0_-1px_0_var(--color-slate-200)] hover:shadow-[inset_0_-1px_0_var(--color-slate-300)] dark:shadow-[inset_0_-1px_0_rgba(51,65,85,0.85)] dark:hover:shadow-[inset_0_-1px_0_var(--color-slate-600)]";
    return `${base} border px-3 py-2 ${rest} focus:rounded-xl focus:border-indigo-400 focus:bg-white focus:shadow-none focus:ring-3 focus:ring-indigo-500/12 dark:focus:border-indigo-400 dark:focus:bg-slate-950/80 dark:focus:shadow-none dark:focus:ring-indigo-400/15`;
  }
  return `${base} rounded-xl border border-slate-200/90 bg-slate-50/45 px-3.5 py-2 hover:border-slate-300 focus:border-indigo-400 focus:bg-white focus:ring-3 focus:ring-indigo-500/12 dark:border-slate-700/80 dark:bg-slate-950/40 dark:hover:border-slate-600 dark:focus:border-indigo-400 dark:focus:bg-slate-950 dark:focus:ring-indigo-400/15`;
}

export function QuestionNavButton({
  direction,
  disabled,
  hidden,
  onClick,
}: {
  direction: "prev" | "next";
  disabled?: boolean;
  hidden?: boolean;
  onClick: () => void;
}) {
  const isPrev = direction === "prev";
  const label = isPrev ? "Previous" : "Next";
  const isDisabled = Boolean(disabled || hidden);
  const circleTone = isPrev
    ? isDisabled
      ? "border border-slate-200/50 bg-transparent text-slate-300 dark:border-slate-800 dark:text-slate-600"
      : "border border-slate-200/90 bg-white text-slate-600 shadow-2xs group-hover/nav:border-slate-300 group-hover/nav:bg-slate-50 group-hover/nav:text-slate-900 group-active/nav:scale-95 dark:border-slate-700/80 dark:bg-slate-800/70 dark:text-slate-300 dark:group-hover/nav:border-slate-600 dark:group-hover/nav:bg-slate-800 dark:group-hover/nav:text-slate-50"
    : isDisabled
      ? "bg-slate-100 text-slate-400 dark:bg-slate-800/80 dark:text-slate-500"
      : "bg-indigo-600 text-white shadow-2xs group-hover/nav:bg-indigo-700 group-active/nav:scale-95 dark:bg-indigo-500 dark:group-hover/nav:bg-indigo-600";

  return (
    <button
      type="button"
      disabled={isDisabled}
      tabIndex={hidden ? -1 : undefined}
      aria-hidden={hidden || undefined}
      aria-label={label}
      title={hidden ? undefined : label}
      onClick={onClick}
      className={`group/nav inline-flex size-11 shrink-0 items-center justify-center rounded-full focus-visible:outline-none disabled:cursor-not-allowed ${
        isPrev ? "-ml-1" : "-mr-1"
      } ${hidden ? "invisible pointer-events-none" : ""}`}
    >
      <span
        className={`inline-flex size-10 items-center justify-center rounded-full motion-safe:transition-[background-color,border-color,color,transform,box-shadow] motion-safe:duration-150 group-focus-visible/nav:ring-2 group-focus-visible/nav:ring-indigo-500 group-focus-visible/nav:ring-offset-2 dark:group-focus-visible/nav:ring-indigo-400 dark:group-focus-visible/nav:ring-offset-slate-900 ${circleTone}`}
      >
        {isPrev ? (
          <ArrowLeft
            aria-hidden="true"
            className={`size-4 motion-safe:transition-transform motion-safe:duration-150 ${
              isDisabled ? "" : "group-hover/nav:-translate-x-0.5"
            }`}
          />
        ) : (
          <ArrowRight
            aria-hidden="true"
            className={`size-4 motion-safe:transition-transform motion-safe:duration-150 ${
              isDisabled ? "" : "group-hover/nav:translate-x-0.5"
            }`}
          />
        )}
      </span>
    </button>
  );
}

export function QuestionSubmitButton({
  type = "button",
  label,
  disabled,
  sending,
  onClick,
  className = "",
}: {
  type?: "button" | "submit";
  label: string;
  disabled?: boolean;
  sending?: boolean;
  onClick?: () => void;
  className?: string;
}) {
  const isDisabled = Boolean(disabled || sending);
  const tone = sending
    ? "cursor-progress bg-indigo-600/85 text-white shadow-2xs dark:bg-indigo-500/85"
    : isDisabled
      ? "cursor-not-allowed bg-slate-100 text-slate-400 dark:bg-slate-800/80 dark:text-slate-500"
      : "bg-indigo-600 text-white shadow-2xs hover:bg-indigo-700 active:scale-[0.98] dark:bg-indigo-500 dark:hover:bg-indigo-600";

  return (
    <button
      type={type}
      disabled={isDisabled}
      aria-busy={sending || undefined}
      onClick={onClick}
      className={`group/submit relative my-0.5 inline-flex h-10 shrink-0 items-center justify-center gap-1.5 rounded-full px-4 text-sm font-medium motion-safe:transition-[background-color,color,transform] motion-safe:duration-150 before:absolute before:-inset-y-0.5 before:inset-x-0 before:content-[''] ${tone} ${className}`}
    >
      {label}
      {sending ? (
        <Loader2
          className="size-3.5 animate-spin motion-reduce:animate-none"
          aria-hidden="true"
        />
      ) : (
        <ArrowRight
          aria-hidden="true"
          className={`size-3.5 motion-safe:transition-transform motion-safe:duration-150 @max-[16rem]/question:hidden ${
            isDisabled ? "" : "group-hover/submit:translate-x-0.5"
          }`}
        />
      )}
    </button>
  );
}

export function QuestionStopButton({
  disabled,
  cancelling,
  onClick,
}: {
  disabled?: boolean;
  cancelling?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-busy={cancelling || undefined}
      title="Cancel this prompt and stop the current turn"
      onClick={onClick}
      className="inline-flex min-h-11 shrink-0 items-center justify-center gap-1.5 rounded-full px-3 text-sm font-medium text-slate-500 motion-safe:transition-colors hover:bg-red-50/80 hover:text-red-700 disabled:cursor-not-allowed disabled:opacity-40 dark:text-slate-400 dark:hover:bg-red-950/40 dark:hover:text-red-300"
    >
      {cancelling && (
        <Loader2
          className="size-3.5 animate-spin motion-reduce:animate-none"
          aria-hidden="true"
        />
      )}
      Stop turn
    </button>
  );
}

export function isShortBinaryOptions(
  labels: string[],
  hasDescriptions: boolean,
): boolean {
  if (labels.length !== 2 || hasDescriptions) return false;
  return labels.every((label) => {
    let width = 0;
    for (const ch of label.trim()) {
      const code = ch.codePointAt(0) ?? 0;
      width += code > 0x2e7f ? 2 : 1;
      if (width > 24) return false;
    }
    return true;
  });
}

export function isImeConfirmKey(
  event: React.KeyboardEvent<HTMLInputElement>,
): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}
