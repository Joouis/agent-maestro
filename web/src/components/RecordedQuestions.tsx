import { MessageCircleQuestion } from "lucide-react";

import type { ResolvedTheme } from "../theme";
import type { UnifiedEvent } from "../types";
import { MarkdownContent } from "./MarkdownContent";

export interface RecordedQuestion {
  title: string;
  options?: string[];
}

function isQuestion(value: unknown): value is RecordedQuestion {
  if (
    !value ||
    typeof value !== "object" ||
    !("title" in value) ||
    typeof value.title !== "string" ||
    !value.title.trim()
  )
    return false;
  return (
    !("options" in value) ||
    (Array.isArray(value.options) &&
      value.options.every(
        (option: unknown) => typeof option === "string" && option.trim(),
      ))
  );
}

// Codex records a structured tool call and a Markdown mirror with the same ID.
// Only collapse exact mirrors so ordinary lists and extra prose survive verbatim.
export function recordedQuestions(events: UnifiedEvent[]) {
  const calls = new Map<string, RecordedQuestion[]>();
  const matched = new Map<string, RecordedQuestion[]>();
  for (const event of events) {
    if (
      (event.type === "tool_call" && event.status === "error") ||
      (event.type === "tool_result" &&
        calls.has(event.callId) &&
        (event.isError || event.output.trim() !== '{"accepted":true}'))
    ) {
      // Keep failed calls and non-acknowledgement output in the work log.
      calls.delete(event.callId);
      matched.delete(event.callId);
    } else if (event.type === "tool_call") {
      if (event.name !== "request_user_input_async") continue;
      const input = event.input;
      if (!input || typeof input !== "object" || !("questions" in input))
        continue;
      const questions = input.questions;
      if (
        Array.isArray(questions) &&
        questions.length &&
        questions.every(isQuestion)
      )
        calls.set(event.callId, questions);
    } else if (event.type === "assistant_text" && event.phase === "final") {
      const questions = calls.get(event.id);
      if (!questions) continue;
      const mirror = questions
        .map(({ title, options }) =>
          [title, ...(options ?? []).map((option) => "- " + option)].join("\n"),
        )
        .join("\n\n");
      if (event.text === mirror) matched.set(event.id, questions);
    }
  }
  return matched;
}

export function RecordedQuestions({
  questions,
  resolvedTheme,
}: {
  questions: RecordedQuestion[];
  resolvedTheme: ResolvedTheme;
}) {
  return (
    <div
      role="group"
      aria-label="Codex questions"
      className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs dark:border-slate-700/80 dark:bg-slate-900/80"
    >
      <div className="flex items-center gap-1.5 px-4 pt-3 text-xs font-medium text-indigo-600 dark:text-indigo-300">
        <MessageCircleQuestion aria-hidden="true" className="size-4" />
        Codex asked
      </div>
      <div className="divide-y divide-slate-200 dark:divide-slate-700/70">
        {questions.map(({ title, options }, index) => (
          <div key={index} className="px-4 pt-2 pb-3">
            <div className="podium-markdown font-medium text-slate-900 dark:text-slate-100">
              <MarkdownContent text={title} resolvedTheme={resolvedTheme} />
            </div>
            {!!options?.length && (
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
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
