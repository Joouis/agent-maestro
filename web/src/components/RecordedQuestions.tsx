import { Check, MessageCircleQuestion } from "lucide-react";

import { AGENT_DISPLAY } from "../agentMeta";
import type { ResolvedTheme } from "../theme";
import { RequestError } from "./InteractionCard";
import { MarkdownContent } from "./MarkdownContent";
import type { RecordedPrompt } from "./recordedInteractions";
import {
  type QuestionAnswers,
  type ReplyDrafts,
  useRequestDraft,
} from "./replyDrafts";

export interface QuestionAction {
  drafts: ReplyDrafts;
  sessionId: string;
  requestId: string;
  queued?: boolean;
  send?: (answers: string[]) => Promise<void>;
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
  const signature = action ? JSON.stringify(prompt.questions) : "";
  const draft = useRequestDraft(
    action?.drafts,
    action?.sessionId,
    action?.requestId,
    signature,
  );
  const answers = draft?.answers ?? {};
  const edit = (index: number, value: QuestionAnswers[string]) => {
    if (!action) return;
    const next = { ...answers, [index]: value };
    action.drafts.editRequest(
      action.sessionId,
      action.requestId,
      signature,
      next,
    );
  };
  const state = draft?.phase ?? "ready";
  const send = action?.send;
  const active = action && send && state === "ready";
  const values = prompt.questions.map((q, i) => {
    const a = answers[i];
    return a?.selected.length
      ? (q.options?.[Number(a.selected[0])] ?? "")
      : (a?.text.trim() ?? "");
  });
  async function submit() {
    if (!action || !send || values.some((v) => !v)) return;
    await action.drafts.submitRequest(
      action.sessionId,
      action.requestId,
      signature,
      action.queued ? "queue" : "send",
      () => send(values),
    );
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
                    const selected = answers[index]?.selected[0] === String(i);
                    return (
                      <button
                        type="button"
                        key={i}
                        aria-pressed={selected}
                        onClick={() =>
                          edit(index, { selected: [String(i)], text: "" })
                        }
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
                    value={answers[index]?.text ?? ""}
                    onChange={(e) =>
                      edit(index, { selected: [], text: e.target.value })
                    }
                    placeholder={
                      options?.length ? "Other answer…" : "Your answer…"
                    }
                    className="min-h-10 w-full rounded-xl border border-slate-200 bg-transparent px-3 text-base outline-none placeholder:text-slate-600 focus:border-indigo-400 dark:placeholder:text-slate-400 sm:text-sm dark:border-slate-700 dark:focus:border-indigo-400"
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
      {action && (draft?.uncertain || draft?.error) && (
        <div className="px-4 pb-2">
          <RequestError
            draft={draft}
            onReview={
              send
                ? () =>
                    action.drafts.reviewRequest(
                      action.sessionId,
                      action.requestId,
                      signature,
                    )
                : undefined
            }
          />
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
            disabled={draft?.uncertain || values.some((v) => !v)}
            onClick={() => void submit()}
            className="inline-flex min-h-11 shrink-0 items-center justify-center rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white shadow-xs transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-indigo-500 dark:hover:bg-indigo-400"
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
