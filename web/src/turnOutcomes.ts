import type { TurnAnchor, TurnOutcome } from "./types";

export interface OutcomeHistory {
  generation?: string;
  outcomePages?: boolean;
  outcomes: TurnOutcome[];
}
function isValidAnchor(value: TurnAnchor | undefined): value is TurnAnchor {
  return (
    !!value &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    Number.isSafeInteger(value.seq) &&
    value.seq > 0
  );
}

/** Unnumbered facts can overlap a snapshot or precede their numbered content. */
export function mergeOutcomes(
  history: OutcomeHistory,
  incoming: readonly TurnOutcome[],
  firstSeq = Infinity,
): OutcomeHistory {
  if (!history.generation || !incoming.length) return history;
  const entries = new Map(history.outcomes.map((o) => [o.opener.seq, o]));
  for (const fact of incoming) {
    if (
      fact?.generation !== history.generation ||
      !isValidAnchor(fact.opener) ||
      !fact.completion ||
      !["completed", "interrupted", "failed"].includes(
        fact.completion.outcome,
      ) ||
      !["reconciling", "confirmed"].includes(fact.phase) ||
      (fact.reason !== undefined && typeof fact.reason !== "string") ||
      (fact.content !== undefined &&
        (!isValidAnchor(fact.content) ||
          fact.content.seq <= fact.opener.seq)) ||
      (fact.completion.outcome === "completed" &&
        (!fact.content || fact.phase !== "confirmed"))
    )
      continue;
    const old = entries.get(fact.opener.seq);
    if (
      old &&
      (old.opener.id !== fact.opener.id ||
        (old.completion.outcome !== "completed" &&
          (fact.completion.outcome === "completed" ||
            (old.phase === "confirmed" && fact.phase !== "confirmed"))))
    )
      continue;
    entries.set(fact.opener.seq, {
      ...fact,
      reason: fact.reason ?? old?.reason,
    });
  }
  const pending = Array.from(entries.keys()).filter((seq) => seq < firstSeq);
  for (const seq of pending.slice(0, -50)) entries.delete(seq);
  return { ...history, outcomes: [...entries.values()] };
}
