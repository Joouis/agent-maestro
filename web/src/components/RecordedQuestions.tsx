import { useEffect, useRef, useState } from "react";

import { AGENT_DISPLAY } from "../agentMeta";
import type { ResolvedTheme } from "../theme";
import { RequestError } from "./InteractionCard";
import { MarkdownContent } from "./MarkdownContent";
import {
  QuestionNavButton,
  QuestionOptionRow,
  QuestionStepHeader,
  QuestionSubmitButton,
  isImeConfirmKey,
  isShortBinaryOptions,
  questionCardSurface,
  questionCustomInputClass,
} from "./questionPrimitives";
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
  /** An earlier overlapping multi-call draft in the same turn whose submission is still in flight or unconfirmed. */
  unresolvedOverlap?: {
    requestId: string;
    signature: string;
  };
  queued?: boolean;
  send?: (answers: string[]) => Promise<void>;
}

function answerValue(
  prompt: RecordedPrompt,
  index: number,
  answers: QuestionAnswers,
): string {
  const entry = answers[index];
  if (!entry) return "";
  const question = prompt.questions[index];
  if (entry.selected.length) {
    const picked = entry.selected
      .map((idx) => question.options?.[Number(idx)] ?? "")
      .filter((v) => v.trim());
    const custom = entry.text.trim();
    if (question.multiSelect) {
      // Agy records one line per answer in its numbered tool result.
      return (
        custom && !picked.includes(custom) ? [...picked, custom] : picked
      ).join(prompt.agent === "antigravity" ? ", " : "\n");
    }
    return picked[0] ?? "";
  }
  return entry.text.trim();
}

export function RecordedQuestions({
  prompt,
  action,
  resolvedTheme,
  readOnlyHint,
}: {
  prompt: RecordedPrompt;
  action?: QuestionAction;
  resolvedTheme: ResolvedTheme;
  readOnlyHint?: string;
}) {
  const agent = AGENT_DISPLAY[prompt.agent].label;
  const signature = action ? JSON.stringify(prompt.questions) : "";
  const draft = useRequestDraft(
    action?.drafts,
    action?.sessionId,
    action?.requestId,
    signature,
  );
  const overlapDraft = useRequestDraft(
    action?.drafts,
    action?.sessionId,
    action?.unresolvedOverlap?.requestId,
    action?.unresolvedOverlap?.signature ?? "",
  );
  const activeErrorDraft =
    overlapDraft?.uncertain || overlapDraft?.error ? overlapDraft : draft;
  const answers = draft?.answers ?? {};
  const state = overlapDraft?.phase ?? draft?.phase ?? "ready";
  const deliveryUncertain = Boolean(
    draft?.uncertain || overlapDraft?.uncertain,
  );
  const send = action?.send;
  const active = Boolean(action && send && state === "ready");
  const values = prompt.questions.map((_, i) =>
    answerValue(prompt, i, answers),
  );
  const total = prompt.questions.length;
  const resumeStep = () => {
    const firstUnanswered = values.findIndex((v) => !v);
    if (firstUnanswered !== -1) return firstUnanswered;
    return Math.max(0, total - 1);
  };
  const [step, setStep] = useState(resumeStep);
  const stepTitleRef = useRef<HTMLDivElement>(null);
  const moveFocusOnStepRef = useRef(false);
  const hasActivatedRef = useRef(active);
  const interactedRef = useRef(false);
  const hadDraftRef = useRef(Boolean(draft));
  useEffect(() => {
    const activatedNow = active && !hasActivatedRef.current;
    const hydratedDraft =
      active &&
      !interactedRef.current &&
      !hadDraftRef.current &&
      Boolean(draft);
    if (active) hasActivatedRef.current = true;
    hadDraftRef.current = Boolean(draft);
    if (activatedNow || hydratedDraft) {
      const saved = draft?.answers ?? {};
      const firstUnanswered = prompt.questions.findIndex(
        (_, i) => !answerValue(prompt, i, saved),
      );
      setStep(
        firstUnanswered !== -1 ? firstUnanswered : Math.max(0, total - 1),
      );
    }
  }, [active, draft, prompt, total]);
  const currentStep = Math.min(step, Math.max(0, total - 1));
  useEffect(() => {
    if (step >= total) setStep(Math.max(0, total - 1));
  }, [step, total]);
  useEffect(() => {
    if (!moveFocusOnStepRef.current) return;
    moveFocusOnStepRef.current = false;
    stepTitleRef.current?.focus({ preventScroll: true });
  }, [currentStep]);

  const goToStep = (next: number) => {
    interactedRef.current = true;
    moveFocusOnStepRef.current = true;
    setStep(next);
  };

  const edit = (index: number, value: QuestionAnswers[string]) => {
    if (!action) return;
    interactedRef.current = true;
    const next = { ...answers, [index]: value };
    action.drafts.editRequest(
      action.sessionId,
      action.requestId,
      signature,
      next,
    );
  };
  const allAnswered = total > 0 && values.every((v) => !!v);
  const isMulti = total > 1;
  const isSingleChoiceAutoSubmit =
    !isMulti && !prompt.questions[0]?.multiSelect;

  async function submitWith(nextValues: string[]) {
    if (!action || !send || deliveryUncertain || nextValues.some((v) => !v))
      return;
    await action.drafts.submitRequest(
      action.sessionId,
      action.requestId,
      signature,
      action.queued ? "queue" : "send",
      () => send(nextValues),
    );
  }

  function handleOptionClick(index: number, optionIndex: number) {
    if (!action) return;
    const question = prompt.questions[index];
    const key = String(optionIndex);
    const current = answers[index];
    if (question.multiSelect) {
      const selected = current?.selected.includes(key)
        ? current.selected.filter((v) => v !== key)
        : [...(current?.selected ?? []), key];
      edit(index, { selected, text: current?.text ?? "" });
      return;
    }
    const nextValue: QuestionAnswers[string] = { selected: [key], text: "" };
    edit(index, nextValue);
    if (isSingleChoiceAutoSubmit) {
      if (!deliveryUncertain) {
        const optionText = question.options?.[optionIndex] ?? "";
        if (optionText.trim()) void submitWith([optionText]);
      }
      return;
    }
    if (isMulti && index < total - 1) {
      const nextValues = values.map((v, i) =>
        i === index ? (question.options?.[optionIndex] ?? "") : v,
      );
      const nextUnanswered = nextValues.findIndex((v, i) => i > index && !v);
      goToStep(nextUnanswered !== -1 ? nextUnanswered : index + 1);
    }
  }

  function handleStepAdvance() {
    if (currentStep < total - 1) {
      goToStep(currentStep + 1);
    } else if (allAnswered) {
      void submitWith(values);
    }
  }

  const activeQuestion = prompt.questions[currentStep];
  const currentAnswered = Boolean(values[currentStep]);
  const submitLabel = action?.queued ? "Queue answer" : "Submit";
  const hasOptions = Boolean(activeQuestion?.options?.length);
  const shortBinary =
    activeQuestion &&
    isShortBinaryOptions(
      activeQuestion.options ?? [],
      Boolean(activeQuestion.descriptions?.some(Boolean)),
    );
  const inlineCustomSubmit = active && isSingleChoiceAutoSubmit && hasOptions;

  const surfaceClass = active
    ? questionCardSurface("inline")
    : "border-stone-200/85 bg-stone-50/60 dark:border-slate-800/90 dark:bg-slate-900/45";

  const customText = answers[currentStep]?.text ?? "";
  const customInput = activeQuestion ? (
    <input
      type="text"
      aria-label={`Custom answer ${currentStep + 1}`}
      value={customText}
      onPointerDown={() => {
        if (
          !deliveryUncertain &&
          !activeQuestion.multiSelect &&
          (answers[currentStep]?.selected.length ?? 0) > 0
        ) {
          edit(currentStep, {
            selected: [],
            text: customText,
          });
        }
      }}
      onChange={(e) =>
        edit(currentStep, {
          selected: activeQuestion.multiSelect
            ? (answers[currentStep]?.selected ?? [])
            : [],
          text: e.target.value,
        })
      }
      onKeyDown={(e) => {
        if (e.key === "Enter" && !isImeConfirmKey(e)) {
          e.preventDefault();
          if (!deliveryUncertain && currentAnswered) handleStepAdvance();
        }
      }}
      placeholder={
        hasOptions
          ? activeQuestion.multiSelect
            ? "Add an answer…"
            : "Other answer…"
          : "Your answer…"
      }
      className={questionCustomInputClass(
        hasOptions,
        customText.trim().length > 0,
      )}
    />
  ) : null;

  return (
    <div
      role="group"
      aria-label={`${agent} questions`}
      data-question-surface={active ? "active" : "readonly"}
      className={`@container/question rounded-2xl border ${surfaceClass}`}
    >
      <QuestionStepHeader
        label={`${agent} asked`}
        currentStep={active && isMulti ? currentStep : undefined}
        total={active && isMulti ? total : undefined}
        mutedIcon={!active}
        className="px-4 pt-3.5 sm:px-5 sm:pt-4"
      />
      {active && activeQuestion ? (
        <div
          key={currentStep}
          className="podium-question-step-enter px-4 pt-2.5 pb-3.5 sm:px-5 sm:pb-4"
        >
          <div
            ref={stepTitleRef}
            tabIndex={-1}
            className="podium-markdown podium-question-markdown font-medium leading-[1.45] tracking-[-0.015em] text-slate-900 outline-none dark:text-slate-50"
          >
            <MarkdownContent
              text={activeQuestion.title}
              resolvedTheme={resolvedTheme}
            />
          </div>
          {activeQuestion.multiSelect ? (
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Select all that apply
            </p>
          ) : (
            inlineCustomSubmit && (
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                {action?.queued
                  ? "Selecting an option queues your answer."
                  : "Selecting an option sends your answer."}
              </p>
            )
          )}
          {hasOptions && (
            <div
              className={`mt-3 grid min-w-0 grid-cols-1 gap-1.5 ${
                shortBinary ? "@min-[26rem]/question:grid-cols-2" : ""
              }`}
            >
              {activeQuestion.options?.map((option, i) => {
                const selected =
                  answers[currentStep]?.selected.includes(String(i)) ?? false;
                const description = activeQuestion.descriptions?.[i];
                return (
                  <QuestionOptionRow
                    key={i}
                    selected={selected}
                    multiSelect={activeQuestion.multiSelect}
                    disabled={Boolean(
                      deliveryUncertain && isSingleChoiceAutoSubmit,
                    )}
                    onClick={() => handleOptionClick(currentStep, i)}
                    label={
                      <span className="podium-markdown podium-option-markdown block">
                        <MarkdownContent
                          text={option}
                          resolvedTheme={resolvedTheme}
                          nonInteractive
                        />
                      </span>
                    }
                    description={description}
                  />
                );
              })}
            </div>
          )}
          {inlineCustomSubmit ? (
            <div className="mt-2.5 flex flex-wrap items-center gap-2 @max-[24rem]/question:[&>input]:basis-full">
              {customInput}
              <QuestionSubmitButton
                label={submitLabel}
                disabled={deliveryUncertain || !allAnswered}
                onClick={() => void submitWith(values)}
                className="ml-auto"
              />
            </div>
          ) : (
            <div className={hasOptions ? "mt-2" : "mt-3"}>{customInput}</div>
          )}
        </div>
      ) : (
        <div className="divide-y divide-stone-200/75 dark:divide-slate-800/80">
          {prompt.questions[0]?.header && (
            <div className="podium-markdown podium-question-markdown px-4 pt-2.5 pb-2.5 text-sm font-medium leading-[1.45] tracking-[-0.015em] text-slate-800 sm:px-5 dark:text-slate-200">
              <MarkdownContent
                text={prompt.questions[0].header}
                resolvedTheme={resolvedTheme}
              />
            </div>
          )}
          {prompt.questions.map(
            (
              { title, options, descriptions, multiSelect, optional },
              index,
            ) => (
              <div key={index} className="px-4 pt-2.5 pb-3.5 sm:px-5 sm:pb-4">
                <div className="podium-markdown podium-question-markdown font-medium leading-[1.45] tracking-[-0.015em] text-slate-800 dark:text-slate-200">
                  <MarkdownContent text={title} resolvedTheme={resolvedTheme} />
                </div>
                {optional && prompt.questions.length > 1 && (
                  <p className="mt-0.5 text-xs font-normal text-slate-500 dark:text-slate-400">
                    Optional
                  </p>
                )}
                {multiSelect && (
                  <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                    Select all that apply
                  </p>
                )}
                {!!options?.length && (
                  <ol className="mt-2 space-y-1 text-sm text-slate-600 dark:text-slate-300">
                    {options.map((option, i) => (
                      <li key={i} className="flex items-start gap-2.5 py-0.5">
                        <span
                          aria-hidden="true"
                          className="mt-[2px] min-w-5 shrink-0 font-mono text-xs tabular-nums text-slate-400 dark:text-slate-500"
                        >
                          {i + 1}.
                        </span>
                        <div className="podium-markdown podium-option-markdown min-w-0 flex-1">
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
                )}
              </div>
            ),
          )}
        </div>
      )}
      {action && (activeErrorDraft?.uncertain || activeErrorDraft?.error) && (
        <div className="px-4 pb-2 sm:px-5">
          <RequestError
            draft={activeErrorDraft}
            onReview={
              send
                ? () => {
                    if (overlapDraft?.uncertain && action.unresolvedOverlap) {
                      action.drafts.reviewRequest(
                        action.sessionId,
                        action.unresolvedOverlap.requestId,
                        action.unresolvedOverlap.signature,
                      );
                    } else {
                      action.drafts.reviewRequest(
                        action.sessionId,
                        action.requestId,
                        signature,
                      );
                    }
                  }
                : undefined
            }
          />
        </div>
      )}
      {active && !inlineCustomSubmit && (
        <div className="border-t border-slate-100 px-4 py-2 sm:px-5 sm:py-2.5 dark:border-slate-800/80">
          <div className="flex items-center justify-between gap-2">
            {isMulti ? (
              <QuestionNavButton
                direction="prev"
                hidden={currentStep === 0}
                onClick={() => goToStep(currentStep - 1)}
              />
            ) : (
              <span />
            )}
            <div className="ml-auto flex items-center">
              {isMulti && currentStep < total - 1 ? (
                <QuestionNavButton
                  direction="next"
                  disabled={!currentAnswered}
                  onClick={() => goToStep(currentStep + 1)}
                />
              ) : (
                <QuestionSubmitButton
                  label={submitLabel}
                  disabled={deliveryUncertain || !allAnswered}
                  onClick={() => void submitWith(values)}
                />
              )}
            </div>
          </div>
          {action?.queued && (
            <p className="mt-1 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
              Codex Desktop reads queued answers after this turn.
            </p>
          )}
        </div>
      )}
      {active && inlineCustomSubmit && action?.queued && (
        <p className="px-4 pb-3 text-xs leading-relaxed text-slate-500 sm:px-5 dark:text-slate-400">
          Codex Desktop reads queued answers after this turn.
        </p>
      )}
      {!active && state === "ready" && readOnlyHint && (
        <p className="px-4 pb-3.5 text-xs text-slate-500 sm:px-5 dark:text-slate-400">
          {readOnlyHint}
        </p>
      )}
      {state !== "ready" && (
        <p
          role="status"
          className="px-4 pb-3.5 text-xs font-medium text-indigo-600 sm:px-5 dark:text-indigo-300"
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
