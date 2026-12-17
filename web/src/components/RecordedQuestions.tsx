import { Check, MessageCircleQuestion } from "lucide-react";
import { useRef, useState } from "react";

import { AGENT_DISPLAY } from "../agentMeta";
import type { ResolvedTheme } from "../theme";
import { MarkdownContent } from "./MarkdownContent";
import type { RecordedPrompt } from "./recordedInteractions";

export interface QuestionAction {
  queued: boolean;
  send: (answers: string[]) => Promise<void>;
}

export function RecordedQuestions({
  prompt,
  action,
  resolvedTheme,
}: {
  prompt: RecordedPrompt;
  action?: QuestionAction;
  resolvedTheme: ResolvedTheme;
}) {
  const agent = AGENT_DISPLAY[prompt.agent].label;
  const [answers, setAnswers] = useState<Record<number, string | number>>({});
  const [state, setState] = useState<"ready" | "sending" | "sent" | "queued">(
    "ready",
  );
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const active = action && state === "ready";
  const values = prompt.questions.map((q, i) => {
    const a = answers[i];
    return typeof a === "number" ? (q.options?.[a] ?? "") : (a?.trim() ?? "");
  });
  async function submit() {
    if (!action || submitting.current || values.some((v) => !v)) {
      return;
    }
    submitting.current = true;
    setError("");
    setState("sending");
    try {
      await action.send(values);
      setState(action.queued ? "queued" : "sent");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to send answer.");
      setState("ready");
      submitting.current = false;
    }
  }
  return (
    <div
      role="group"
      aria-label={`${agent} questions`}
      className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs dark:border-slate-700/80 dark:bg-slate-900/80"
    >
      <div className="flex items-center gap-1.5 px-4 pt-3 text-xs font-medium text-indigo-600 dark:text-indigo-300">
        <MessageCircleQuestion aria-hidden="true" className="size-4" />
        {agent} asked
      </div>
      <div className="divide-y divide-slate-200 dark:divide-slate-700/70">
        {prompt.questions.map(
          ({ title, options, descriptions, multiSelect }, index) => (
            <div key={index} className="px-4 pt-2 pb-3">
              <div className="podium-markdown font-medium text-slate-900 dark:text-slate-100">
                <MarkdownContent text={title} resolvedTheme={resolvedTheme} />
              </div>
              {multiSelect && (
                <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                  Multiple selections allowed
                </div>
              )}
              {active ? (
                <div className="mt-2 space-y-1.5">
                  {options?.map((option, i) => {
                    const selected = answers[index] === i;
                    return (
                      <button
                        type="button"
                        key={i}
                        aria-pressed={selected}
                        onClick={() => setAnswers({ ...answers, [index]: i })}
                        className="flex min-h-10 w-full items-center gap-2.5 rounded-xl border border-slate-200 px-2.5 py-2 text-left text-sm text-slate-700 transition-colors hover:bg-slate-50 aria-pressed:border-indigo-400 aria-pressed:bg-indigo-50 aria-pressed:text-indigo-800 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800 dark:aria-pressed:border-indigo-400 dark:aria-pressed:bg-indigo-500/15 dark:aria-pressed:text-indigo-200"
                      >
                        <span className="grid size-5 shrink-0 place-items-center rounded-md bg-slate-100 text-xs text-slate-500 dark:bg-slate-800 dark:text-slate-300">
                          {i + 1}
                        </span>
                        <span className="min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere">
                          {option}
                        </span>
                        {selected && (
                          <Check
                            aria-hidden="true"
                            className="size-4 shrink-0"
                          />
                        )}
                      </button>
                    );
                  })}
                  <input
                    type="text"
                    aria-label={`Custom answer ${index + 1}`}
                    value={
                      typeof answers[index] === "string" ? answers[index] : ""
                    }
                    onChange={(e) =>
                      setAnswers({ ...answers, [index]: e.target.value })
                    }
                    placeholder={
                      options?.length ? "Other answer…" : "Your answer…"
                    }
                    className="min-h-10 w-full rounded-xl border border-slate-200 bg-transparent px-3 text-base outline-none focus:border-indigo-400 sm:text-sm dark:border-slate-700 dark:focus:border-indigo-400"
                  />
                </div>
              ) : (
                !!options?.length && (
                  <ol className="mt-2 space-y-1 text-sm text-slate-700 dark:text-slate-300">
                    {options.map((option, i) => (
                      <li key={i} className="flex items-start gap-2.5 py-1">
                        <span
                          aria-hidden="true"
                          className="grid size-5 shrink-0 place-items-center rounded-md bg-slate-100 text-xs font-medium tabular-nums text-slate-500 dark:bg-slate-800 dark:text-slate-400"
                        >
                          {i + 1}
                        </span>
                        <div className="podium-markdown min-w-0 text-sm!">
                          <MarkdownContent
                            text={option}
                            resolvedTheme={resolvedTheme}
                          />
                          {descriptions?.[i] && (
                            <div className="mt-0.5 text-xs font-normal text-slate-500 dark:text-slate-400">
                              {descriptions[i]}
                            </div>
                          )}
                        </div>
                      </li>
                    ))}
                  </ol>
                )
              )}
            </div>
          ),
        )}
      </div>
      {error && (
        <div
          className="px-4 pb-2 text-xs text-red-600 dark:text-red-300"
          role="alert"
        >
          {error}
        </div>
      )}
      {active && (
        <div className="flex items-center justify-end gap-3 px-4 pb-3">
          {action.queued && (
            <span className="min-w-0 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
              Codex Desktop reads queued answers after this turn.
            </span>
          )}
          <button
            type="button"
            disabled={values.some((v) => !v)}
            onClick={() => void submit()}
            className="shrink-0 rounded-full bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white disabled:opacity-40"
          >
            {action.queued ? "Queue answer" : "Send answer"}
          </button>
        </div>
      )}
      {state !== "ready" && (
        <p
          role="status"
          className="px-4 pb-3 text-xs text-indigo-600 dark:text-indigo-300"
        >
          {state === "sending"
            ? "Sending answer…"
            : state === "queued"
              ? "Answer queued in Codex Desktop."
              : "Answer sent."}
        </p>
      )}
    </div>
  );
}
