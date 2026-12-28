import { ArrowDown, ArrowUp, List, X } from "lucide-react";
import {
  type RefObject,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import type { Prompt } from "./promptIndex";
import type { EarlierTurns } from "./useEarlierTurns";

export interface TurnNavigatorHandle {
  open: (returnFocusTo?: HTMLElement | null) => void;
}

export function TurnNavigator({
  prompts,
  earlier,
  current,
  jump,
  remember,
  hideTrigger = false,
  navigatorRef,
}: {
  prompts: Prompt[];
  earlier?: EarlierTurns;
  current: () => number | undefined;
  jump: (prompt: Prompt) => void;
  remember: () => void;
  hideTrigger?: boolean;
  navigatorRef?: RefObject<TurnNavigatorHandle | null>;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const modal = useRef<HTMLDialogElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const [selected, select] = useState<Prompt>();
  const [open, setOpen] = useState(false);
  const index = prompts.findIndex(
    (p) => p.seq === selected?.seq && p.id === selected.id,
  );
  const available = prompts.length > 0 || !!earlier;
  useLayoutEffect(() => {
    if (!available || (selected && index < 0)) {
      setOpen(false);
      select(undefined);
    }
  }, [available, index, selected]);
  const openDialog = useCallback(
    (returnFocusTo?: HTMLElement | null) => {
      if (!available) return;
      returnFocusRef.current = returnFocusTo ?? null;
      const seq = current();
      select(prompts.find((p) => p.seq === seq) ?? prompts.at(-1));
      setOpen(true);
    },
    [available, current, prompts],
  );
  useImperativeHandle(
    navigatorRef,
    () => ({
      open: openDialog,
    }),
    [openDialog],
  );
  const count = prompts.at(-1)?.turn ?? 0;
  const choose = (prompt: Prompt) => {
    modal.current?.close();
    setOpen(false);
    jump(prompt);
  };
  useLayoutEffect(() => {
    if (!open) return;
    const menu = modal.current;
    if (!menu) return;
    if (menu.showModal) menu.showModal();
    else menu.open = true;
    const entry = menu.querySelector<HTMLElement>('[aria-current="true"]');
    entry?.focus({ preventScroll: true });
    entry?.scrollIntoView?.({ block: "center" });
    return () => {
      menu.close?.();
      const target = returnFocusRef.current ?? button.current;
      returnFocusRef.current = null;
      target?.focus({ preventScroll: true });
    };
  }, [open]);
  if (!prompts.length && !earlier) return null;
  return (
    <>
      {!hideTrigger && (
        <button
          ref={button}
          type="button"
          aria-label="Turns"
          title="Turns"
          aria-haspopup="dialog"
          aria-expanded={open}
          className="podium-session-action"
          onClick={() => openDialog()}
        >
          <List className="size-4" strokeWidth={1.75} />
          <span className="hidden md:inline">Turns</span>
        </button>
      )}
      {open && (
        <dialog
          ref={modal}
          aria-label="Turn navigation"
          onCancel={() => setOpen(false)}
          onClick={(e) => {
            if (e.target === e.currentTarget) setOpen(false);
          }}
          className="fixed inset-x-0 top-auto bottom-0 m-0 w-full max-w-none rounded-t-2xl bg-white text-slate-800 shadow-xl ring-1 ring-slate-200 backdrop:bg-slate-950/30 md:inset-auto md:top-14 md:right-5 md:w-96 md:rounded-2xl md:backdrop:bg-transparent dark:bg-slate-900 dark:text-slate-200 dark:ring-slate-700"
        >
          <div className="flex max-h-[min(76dvh,36rem)] flex-col pb-[env(safe-area-inset-bottom)] text-sm">
            <header className="flex shrink-0 items-center gap-1 border-b border-slate-200 p-2 dark:border-slate-700">
              <strong className="mr-auto pl-2">
                {count} {count === 1 ? "turn" : "turns"} loaded
              </strong>
              {[-1, 1].map((step) => (
                <button
                  key={step}
                  type="button"
                  disabled={index < 0 || !prompts[index + step]}
                  aria-label={step === -1 ? "Previous prompt" : "Next prompt"}
                  onClick={() => choose(prompts[index + step])}
                  className="grid size-11 place-items-center rounded-xl hover:bg-slate-100 disabled:opacity-30 dark:hover:bg-slate-800"
                >
                  {step === -1 ? (
                    <ArrowUp className="size-4" />
                  ) : (
                    <ArrowDown className="size-4" />
                  )}
                </button>
              ))}
              <button
                type="button"
                aria-label="Close turns"
                className="grid size-11 place-items-center"
                onClick={() => setOpen(false)}
              >
                <X className="size-4" />
              </button>
            </header>
            <div className="overflow-y-auto overscroll-contain p-2">
              {earlier && (
                <button
                  className="min-h-11 w-full text-xs font-medium text-indigo-600 dark:text-indigo-300"
                  type="button"
                  disabled={earlier.state === "loading"}
                  onClick={() => {
                    remember();
                    void earlier.load();
                  }}
                >
                  {earlier.state === "loading"
                    ? "Loading…"
                    : earlier.state === "error"
                      ? "Retry earlier turns"
                      : "Load earlier turns"}
                </button>
              )}
              {prompts.map((p, i) => (
                <button
                  key={p.seq}
                  type="button"
                  data-turn-prompt={p.seq}
                  aria-current={i === index ? "true" : undefined}
                  onClick={() => choose(p)}
                  className="flex min-h-12 w-full items-baseline gap-3 rounded-xl px-3 py-3 text-left hover:bg-slate-100 aria-current:bg-indigo-50 aria-current:text-indigo-700 dark:hover:bg-slate-800 dark:aria-current:bg-indigo-950 dark:aria-current:text-indigo-200"
                >
                  <span className="text-xs tabular-nums opacity-60">
                    {p.turn}
                    {p.occurrence > 1 ? "." + p.occurrence : ""}
                  </span>
                  <span
                    dir="auto"
                    className="line-clamp-2 min-w-0 flex-1 wrap-anywhere"
                  >
                    {p.preview}
                  </span>
                  {Number.isFinite(Date.parse(p.ts)) && (
                    <time
                      className="shrink-0 text-xs tabular-nums opacity-60"
                      title={new Date(p.ts).toLocaleString()}
                      dateTime={p.ts}
                    >
                      {new Date(p.ts).toLocaleTimeString([], {
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </time>
                  )}
                </button>
              ))}
            </div>
          </div>
        </dialog>
      )}
    </>
  );
}
