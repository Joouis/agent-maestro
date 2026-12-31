import { useCallback, useEffect, useRef, useState } from "react";

import { fetchModelPreferences, saveModelPreference } from "../api";
import type { AgentId, ModelChoice, ModelPreferences } from "../types";

interface SelectionOrder {
  latest: number;
  model: number;
  effort?: string;
}

function applyChoice(
  choices: ModelPreferences,
  agentId: AgentId,
  choice: ModelChoice,
) {
  // An effort-only edit must not pin the current machine's fallback model.
  return {
    ...choices,
    [agentId]: choice.model ? choice : { ...choices[agentId], ...choice },
  };
}

/** Read once per fresh draft so another browser's choices never change a draft in progress. */
export function useModelPreferences(open: boolean, primaryId?: string) {
  const [choices, setChoices] = useState<ModelPreferences | null>(null);
  const [error, setError] = useState("");
  const writes = useRef(Promise.resolve());
  const edits = useRef<ModelPreferences>({});
  const order = useRef(0);
  const latest = useRef<Partial<Record<AgentId, SelectionOrder>>>({});

  useEffect(() => {
    latest.current = {};
    return () => {
      latest.current = {};
    };
  }, [primaryId]);

  useEffect(() => {
    setChoices(null);
    edits.current = {};
    setError("");
    if (!open) return;
    let cancelled = false;
    void writes.current
      .then(() => (cancelled ? undefined : fetchModelPreferences()))
      .then((saved) => {
        if (cancelled) return;
        let merged = saved ?? {};
        for (const agentId of Object.keys(edits.current) as AgentId[]) {
          merged = applyChoice(merged, agentId, edits.current[agentId]!);
        }
        setChoices(merged);
      })
      .catch(() => {
        if (cancelled) return;
        setChoices(edits.current);
        setError(
          "Could not load model preferences. Check the model before sending.",
        );
      });
    return () => {
      cancelled = true;
    };
  }, [open, primaryId]);

  // A session edit may complete after a more recent selection in New Chat.
  const beginChoice = useCallback(() => {
    const intent = ++order.current;
    const host = latest.current;
    return (agentId: AgentId, choice: ModelChoice) => {
      if (host !== latest.current) return;
      const previous = host[agentId];
      // A later model replaces the whole pair. A later effort only replaces the effort.
      const laterEdit = previous && previous.latest > intent;
      if (laterEdit && (!choice.model || previous.model > intent)) return;
      const next = laterEdit
        ? { model: choice.model, effort: previous.effort }
        : choice;
      host[agentId] = {
        latest: laterEdit ? previous.latest : intent,
        model: choice.model ? intent : (previous?.model ?? 0),
        effort: next.effort,
      };
      writes.current = writes.current.then(async () => {
        if (host !== latest.current) return;
        try {
          await saveModelPreference(agentId, next);
        } catch {
          if (host === latest.current)
            setError(
              "Could not save a preference change. Check the model and effort in your next chat.",
            );
        }
      });
    };
  }, []);

  const remember = useCallback(
    (agentId: AgentId, choice: ModelChoice) => {
      edits.current = applyChoice(edits.current, agentId, choice);
      setChoices((prev) => prev && applyChoice(prev, agentId, choice));
      beginChoice()(agentId, choice);
    },
    [beginChoice],
  );
  return {
    choices,
    remember,
    beginChoice,
    error,
    dismissError: () => setError(""),
  };
}
