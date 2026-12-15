import { ChevronLeft, ChevronRight } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import type { InteractionReply, PendingInteraction } from "../types";
import { InteractionCard } from "./InteractionCard";
import type { PendingTarget } from "./sessionViews";

export function InteractionTray({
  interactions,
  target,
  onSelect,
  onRespond,
}: {
  interactions: PendingInteraction[];
  target?: PendingTarget;
  onSelect?: (target: PendingTarget) => void;
  onRespond: (requestId: string, reply: InteractionReply) => Promise<void>;
}) {
  const requestsRef = useRef<HTMLDivElement>(null);
  const located = useRef<PendingTarget | undefined>(undefined);
  const [selected, setSelected] = useState<string>();
  const index = Math.max(
    0,
    interactions.findIndex((i) => i.requestId === selected),
  );
  const current = interactions[index]?.requestId;
  const select = ({ sessionId, requestId }: PendingInteraction) => {
    setSelected(requestId);
    onSelect?.({ sessionId, requestId });
  };
  useLayoutEffect(() => {
    if (!target || target === located.current) return;
    if (target.requestId && target.requestId !== current) {
      if (interactions.some((p) => p.requestId === target.requestId))
        setSelected(target.requestId);
      return;
    }
    const card = requestsRef.current?.children[index];
    if (card instanceof HTMLElement) {
      located.current = target;
      card.focus({ preventScroll: true });
      card.scrollIntoView({ block: "nearest" });
    }
  }, [target, interactions, current, index]);

  return (
    <div className="pointer-events-auto flex min-h-0 max-h-[55dvh] flex-col overflow-hidden max-lg:landscape:max-h-full max-lg:landscape:flex-row px-3 pb-2 lg:block lg:max-h-[45vh] lg:overflow-y-auto md:px-6">
      {interactions.length > 1 && (
        <div className="mb-1 flex shrink-0 items-center justify-between landscape:mb-0 landscape:mr-1 landscape:w-14 landscape:flex-col rounded-xl border border-amber-200 bg-amber-50 text-xs font-medium text-amber-950 lg:hidden dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
          <button
            type="button"
            aria-label="Previous request"
            className="grid size-11 place-items-center disabled:opacity-30"
            disabled={index === 0}
            onClick={() => select(interactions[index - 1])}
          >
            <ChevronLeft className="size-4" />
          </button>
          <span aria-live="polite" className="text-center tabular-nums">
            Request {index + 1} of {interactions.length}
          </span>
          <button
            type="button"
            aria-label="Next request"
            className="grid size-11 place-items-center disabled:opacity-30"
            disabled={index === interactions.length - 1}
            onClick={() => select(interactions[index + 1])}
          >
            <ChevronRight className="size-4" />
          </button>
        </div>
      )}
      {/* Keep answers and in-flight decisions mounted when paging between requests. */}
      <div
        ref={requestsRef}
        className="mx-auto flex min-h-0 w-full max-w-3xl flex-col lg:block lg:space-y-2"
      >
        {interactions.map((interaction, i) => (
          <div
            key={interaction.requestId}
            data-pending-request={interaction.requestId}
            tabIndex={-1}
            className={`min-h-0 min-w-0 rounded-xl focus-visible:outline-2 focus-visible:outline-indigo-500 lg:block ${i !== index ? "max-lg:hidden" : interaction.kind === "user_input" ? "max-lg:overflow-y-auto max-lg:overscroll-y-contain" : "max-lg:flex max-lg:flex-col"}`}
          >
            <InteractionCard interaction={interaction} onRespond={onRespond} />
          </div>
        ))}
      </div>
    </div>
  );
}
