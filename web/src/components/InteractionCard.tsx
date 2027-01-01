import {
  Check,
  ChevronDown,
  ChevronRight,
  FilePenLine,
  Loader2,
  ShieldAlert,
  Terminal,
} from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type {
  ApprovalAction,
  InteractionQuestion,
  InteractionReply,
  PendingInteraction,
} from "../types";
import { extractAgentIdFromSessionId } from "../utils/notifications";
import {
  QuestionNavButton,
  QuestionOptionRow,
  QuestionStepHeader,
  QuestionStopButton,
  QuestionSubmitButton,
  isImeConfirmKey,
  isShortBinaryOptions,
  questionCardSurface,
  questionCustomInputClass,
} from "./questionPrimitives";
import {
  type QuestionAnswers,
  type ReplyDrafts,
  type RequestDraft,
  requestSignature,
  useRequestDraft,
} from "./replyDrafts";

export interface InlineApproval {
  host: HTMLElement;
  targetRef?: (element: HTMLElement | null) => void;
  visible: boolean;
  isVisible: () => boolean;
  reveal: (focus?: boolean) => void;
}

interface InteractionCardProps {
  hasComposerStop?: boolean;
  inline?: InlineApproval | null;
  drafts: ReplyDrafts;
  interaction: PendingInteraction;
  onRespond: (requestId: string, reply: InteractionReply) => Promise<void>;
  onOpenOrigin?: (interaction: PendingInteraction) => void;
}

interface RequestCardProps extends InteractionCardProps {
  signature: string;
  draft?: RequestDraft;
}

export function RequestError({
  draft,
  onReview,
}: {
  draft?: RequestDraft;
  onReview?: () => void;
}) {
  if (!draft?.uncertain && !draft?.error) return null;
  return (
    <p
      role="alert"
      className="mt-2 mb-1 max-h-20 shrink-0 overflow-y-auto wrap-anywhere text-xs text-red-700 dark:text-red-300"
    >
      {draft.uncertain ? (
        <>
          Delivery unconfirmed. Retrying may duplicate this response.{" "}
          {onReview && (
            <button
              type="button"
              className="inline-flex min-h-9 items-center underline"
              onClick={onReview}
            >
              Enable retry
            </button>
          )}
        </>
      ) : (
        draft.error
      )}
    </p>
  );
}

const APPROVAL_META: Record<
  ApprovalAction,
  { label: string; title: string; className: string }
> = {
  accept: {
    label: "Allow once",
    title: "Allow this tool call once",
    className:
      "bg-emerald-700 text-white hover:bg-emerald-800 dark:bg-emerald-400 dark:text-emerald-950 dark:hover:bg-emerald-300",
  },
  accept_session: {
    label: "Allow for session",
    title: "Allow matching requests for the rest of this session.",
    className:
      "border border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 dark:border-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-200 dark:hover:bg-emerald-900/60",
  },
  decline: {
    label: "Decline",
    title: "Deny this single tool call (the agent continues the turn)",
    className:
      "border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800",
  },
  cancel: {
    label: "Stop turn",
    title: "Deny this tool call and stop the current turn",
    className:
      "border border-red-200 bg-red-50 text-red-700 hover:bg-red-100 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300 dark:hover:bg-red-900/50",
  },
};

function interactionOriginLabel(
  interaction: PendingInteraction,
): string | undefined {
  if (!interaction.origin) return undefined;
  const label = interaction.origin.label?.trim();
  return label ? `From subagent ${label}` : "From subagent";
}

function ApprovalCard({
  interaction,
  hasComposerStop,
  onRespond,
  onOpenOrigin,
  inline,
  drafts,
  signature,
  draft,
}: RequestCardProps) {
  const approvalHost = inline?.host;
  const bodyId = useId();

  const submitting = draft?.decision ?? null;
  const disabled = !!draft?.phase || !!draft?.uncertain;
  const [scopeExpanded, setScopeExpanded] = useState(false);

  const handleDecision = async (decision: ApprovalAction, focus: boolean) => {
    // Scroll and observer callbacks may arrive in different frames.
    if (inline && !inline.isVisible()) return inline.reveal(focus);
    await drafts.submitRequest(
      interaction.sessionId,
      interaction.requestId,
      signature,
      decision,
      () => onRespond(interaction.requestId, { kind: "approval", decision }),
    );
  };

  const agent = extractAgentIdFromSessionId(interaction.sessionId);
  const agentDefinesScope = agent === "copilot" || agent === "antigravity";
  const scopeDescription = agentDefinesScope
    ? "The agent decides how long this permission lasts."
    : APPROVAL_META.accept_session.title;
  const isChildOrigin = Boolean(interaction.origin);
  const originText = interactionOriginLabel(interaction);
  const order: ApprovalAction[] = [
    "accept_session",
    "accept",
    "decline",
    "cancel",
  ];
  const actions = order.filter(
    (action) =>
      interaction.actions?.includes(action) &&
      !(action === "cancel" && hasComposerStop && !isChildOrigin),
  );
  const primary = actions.find(
    (action) => action === "accept_session" || action === "accept",
  );
  const isCommand = interaction.kind === "command_approval";
  const Icon = isCommand ? Terminal : FilePenLine;
  const scopeRules = interaction.sessionScopeRules ?? [];
  const hasExpandableScope =
    scopeRules.length > 1 ||
    (scopeRules.length === 1 &&
      interaction.sessionScopeSummary !== undefined &&
      scopeRules[0] !== interaction.sessionScopeSummary);

  const actionButton = (action: ApprovalAction) => {
    const meta = APPROVAL_META[action];
    const label =
      action === "accept_session" && agentDefinesScope
        ? "Allow and remember"
        : meta.label;
    const title = action === "accept_session" ? scopeDescription : meta.title;
    return (
      <button
        key={action}
        type="button"
        title={title}
        disabled={disabled}
        onClick={(event) => void handleDecision(action, event.detail === 0)}
        className={`inline-flex min-h-11 items-center justify-center gap-1.5 rounded-xl px-2 py-1.5 text-[13px] font-medium transition disabled:cursor-not-allowed disabled:opacity-60 max-[360px]:px-1 max-lg:grow lg:px-4 lg:text-sm ${action === primary ? APPROVAL_META.accept.className : action === "accept" ? APPROVAL_META.accept_session.className : meta.className}`}
      >
        {submitting === action && <Loader2 className="size-3 animate-spin" />}
        {action === primary && submitting !== action && (
          <Check aria-hidden="true" className="hidden size-4 lg:block" />
        )}
        {label}
      </button>
    );
  };

  const details = (
    <div
      id={bodyId}
      tabIndex={
        approvalHost && !interaction.command && !interaction.detail
          ? -1
          : undefined
      }
      ref={
        !interaction.command && !interaction.detail
          ? inline?.targetRef
          : undefined
      }
      data-approval-body=""
      className={
        approvalHost
          ? "rounded-2xl border border-sky-200 bg-sky-50/60 p-3.5 dark:border-indigo-400/30 dark:bg-indigo-400/[0.06]"
          : "min-w-0"
      }
    >
      {approvalHost && (
        <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-podium-status">
          <ShieldAlert className="podium-pending-icon size-3.5 shrink-0" />{" "}
          Approval needed
        </div>
      )}
      {originText &&
        (onOpenOrigin ? (
          <button
            type="button"
            data-testid="interaction-origin-label"
            onClick={() => onOpenOrigin(interaction)}
            className="mb-1.5 inline-flex items-center gap-1 rounded-md border border-indigo-200/80 bg-indigo-50/70 px-2 py-0.5 text-xs font-medium text-indigo-700 transition-colors hover:bg-indigo-100 wrap-anywhere dark:border-indigo-400/30 dark:bg-indigo-950/40 dark:text-indigo-200 dark:hover:bg-indigo-900/50"
          >
            <span>{originText}</span>
            <ChevronRight aria-hidden="true" className="size-3 shrink-0" />
          </button>
        ) : (
          <p
            data-testid="interaction-origin-label"
            className="mb-1.5 wrap-anywhere text-xs font-medium text-slate-600 dark:text-slate-400"
          >
            {originText}
          </p>
        ))}
      <div className="flex items-start gap-2 text-sm font-semibold text-slate-700 dark:text-slate-100">
        <Icon className="podium-pending-icon mt-0.5 size-4 shrink-0" />
        <span className="min-w-0 wrap-anywhere">{interaction.title}</span>
      </div>
      {interaction.cwd && (
        <p className="mt-2 wrap-anywhere font-mono text-xs text-slate-600 dark:text-slate-300">
          <span className="sr-only">Working directory </span>
          {interaction.cwd}
        </p>
      )}
      {interaction.reason && (
        <p className="mt-2 wrap-anywhere text-sm leading-relaxed text-slate-700 dark:text-slate-300">
          {interaction.reason}
        </p>
      )}
      {[interaction.command, interaction.detail].map(
        (text, i) =>
          text && (
            <div
              key={i}
              className="mt-2.5 rounded-xl border border-slate-800 bg-slate-900 px-3 py-2.5 text-slate-100 dark:bg-slate-950"
            >
              <pre
                ref={
                  i === 0 || !interaction.command
                    ? inline?.targetRef
                    : undefined
                }
                tabIndex={0}
                aria-label={i ? "Request details" : "Command"}
                className="max-h-[8lh] max-w-full overflow-y-auto wrap-anywhere whitespace-pre-wrap font-mono text-xs leading-relaxed focus-visible:outline-2 focus-visible:outline-indigo-400"
              >
                {text}
              </pre>
            </div>
          ),
      )}
      {agentDefinesScope && actions.includes("accept_session") && (
        <p className="mt-2 text-xs text-slate-600 dark:text-slate-300">
          {scopeDescription}
        </p>
      )}
      {(interaction.sessionScopeSummary || scopeRules.length > 0) &&
        actions.includes("accept_session") && (
          <div className="mt-2 text-xs text-slate-700 dark:text-slate-300">
            <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
              <span className="font-medium">
                {agentDefinesScope ? "Allow and remember" : "Allow for session"}
                :
              </span>
              {!(hasExpandableScope && scopeExpanded) && (
                <code className="break-all font-mono">
                  {interaction.sessionScopeSummary ?? scopeRules.join(" · ")}
                </code>
              )}
              {hasExpandableScope && (
                <button
                  type="button"
                  aria-expanded={scopeExpanded}
                  onClick={() => setScopeExpanded((v) => !v)}
                  className="inline-flex items-center gap-0.5 rounded-sm font-medium text-podium-status underline decoration-current/50 underline-offset-2 hover:decoration-current"
                >
                  {scopeExpanded ? (
                    <>
                      <ChevronDown className="podium-pending-icon h-3 w-3" />
                      Hide full rules
                    </>
                  ) : (
                    <>
                      <ChevronRight className="podium-pending-icon h-3 w-3" />
                      Show all {scopeRules.length}{" "}
                      {scopeRules.length === 1 ? "rule" : "rules"}
                    </>
                  )}
                </button>
              )}
            </div>
            {hasExpandableScope && scopeExpanded && scopeRules.length > 0 && (
              <ul className="mt-1.5 lg:max-h-40 space-y-1 lg:overflow-y-auto rounded-lg border border-slate-200 bg-white/80 px-2.5 py-2 font-mono text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-950/70 dark:text-slate-200">
                {scopeRules.map((rule, idx) => (
                  <li key={`${idx}-${rule}`} className="break-all">
                    {rule}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
    </div>
  );
  // Keep decisions mounted in the dock when only the details move into the transcript.
  return (
    <div
      role="region"
      aria-label={interaction.title}
      aria-describedby={bodyId}
      className={
        approvalHost
          ? "min-w-0"
          : "min-w-0 max-w-full overflow-hidden rounded-2xl border border-sky-200 bg-sky-50 p-3 dark:border-indigo-400/30 dark:bg-slate-900"
      }
    >
      {approvalHost ? createPortal(details, approvalHost) : details}
      <RequestError
        draft={draft}
        onReview={() =>
          drafts.reviewRequest(
            interaction.sessionId,
            interaction.requestId,
            signature,
          )
        }
      />
      {!interaction.actions?.length ? (
        <p className="mt-2 text-sm text-slate-600 dark:text-slate-300">
          Review this request in the original client.
        </p>
      ) : inline && !inline.visible ? (
        <button
          type="button"
          onClick={(event) => inline.reveal(event.detail === 0)}
          className="flex min-h-11 w-full items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white text-sm font-medium text-podium-status dark:border-slate-700 dark:bg-slate-900"
        >
          <ShieldAlert className="podium-pending-icon size-4" />
          Review request
        </button>
      ) : (
        <div
          data-approval-actions=""
          className="mt-3 flex flex-wrap items-stretch gap-2.5 max-[360px]:gap-1.5 lg:gap-3"
        >
          {actions.map(actionButton)}
        </div>
      )}
    </div>
  );
}

function QuestionBlock({
  question,
  selectedOptions,
  disabled,
  singleChoiceHint,
  showOptional,
  titleRef,
  onToggleOption,
  children,
}: {
  question: InteractionQuestion;
  selectedOptions: string[];
  disabled: boolean;
  singleChoiceHint?: boolean;
  showOptional?: boolean;
  titleRef?: React.RefObject<HTMLSpanElement | null>;
  onToggleOption: (value: string) => void;
  children?: ReactNode;
}) {
  const { options, multiSelect } = question;
  const shortBinary = isShortBinaryOptions(
    options.map((opt) => opt.label),
    options.some((opt) => Boolean(opt.description)),
  );
  return (
    <fieldset className="podium-question-step-enter min-w-0">
      <legend className="w-full min-w-0">
        <span
          ref={titleRef}
          tabIndex={-1}
          className="block wrap-anywhere text-[0.9375rem] font-medium leading-[1.45] tracking-[-0.015em] text-slate-900 outline-none dark:text-slate-50"
        >
          {question.question}
          {showOptional && (
            <span className="ml-1.5 text-xs font-normal text-slate-500 dark:text-slate-400">
              (optional)
            </span>
          )}
        </span>
      </legend>
      {multiSelect && options.length > 0 ? (
        <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
          Select all that apply
        </p>
      ) : (
        singleChoiceHint &&
        options.length > 0 && (
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Selecting an option sends your answer.
          </p>
        )
      )}
      {options.length > 0 && (
        <div
          className={`mt-3 grid min-w-0 grid-cols-1 gap-1.5 ${
            shortBinary ? "@min-[26rem]/question:grid-cols-2" : ""
          }`}
        >
          {options.map((opt, optIndex) => (
            <QuestionOptionRow
              key={`${opt.id}-${optIndex}`}
              selected={selectedOptions.includes(opt.id)}
              multiSelect={multiSelect}
              disabled={disabled}
              onClick={() => onToggleOption(opt.id)}
              label={opt.label}
              description={opt.description}
            />
          ))}
        </div>
      )}
      {children}
    </fieldset>
  );
}

function UserInputCard({
  interaction,
  hasComposerStop,
  onRespond,
  onOpenOrigin,
  drafts,
  signature,
  draft,
}: RequestCardProps) {
  const { sessionId, requestId, questions = [] } = interaction;
  const [secrets, setSecrets] = useState<QuestionAnswers>({});
  // Keep secrets only in this mounted form. Arbitrary field IDs require a prototype-free lookup.
  const fields: QuestionAnswers = Object.assign(
    Object.create(null),
    draft?.answers,
    secrets,
  );
  const total = questions.length;
  const [step, setStep] = useState(() => {
    const firstUnanswered = questions.findIndex(
      (q) =>
        !(
          fields[q.id]?.text?.trim() ||
          fields[q.id]?.selected?.some((v) => v.trim())
        ),
    );
    if (firstUnanswered !== -1) return firstUnanswered;
    return Math.max(0, questions.length - 1);
  });
  const currentStep = Math.min(step, Math.max(0, total - 1));
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const stepTitleRef = useRef<HTMLSpanElement>(null);
  const moveFocusOnStepRef = useRef(false);
  useEffect(() => {
    if (step >= total) setStep(Math.max(0, total - 1));
  }, [step, total]);
  useEffect(() => {
    if (!moveFocusOnStepRef.current) return;
    moveFocusOnStepRef.current = false;
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
    stepTitleRef.current?.focus({ preventScroll: true });
  }, [currentStep]);
  const goToStep = (next: number) => {
    moveFocusOnStepRef.current = true;
    setStep(next);
  };
  const edit = (
    question: InteractionQuestion,
    value: QuestionAnswers[string],
  ) => {
    if (question.isSecret)
      setSecrets((previous) => ({ ...previous, [question.id]: value }));
    else
      drafts.editRequest(sessionId, requestId, signature, {
        ...draft?.answers,
        [question.id]: value,
      });
  };
  const isBusy = !!draft?.phase;
  const blocked = isBusy || !!draft?.uncertain;
  const isChildOrigin = Boolean(interaction.origin);
  const originText = interactionOriginLabel(interaction);
  const allowCancel =
    (!hasComposerStop || isChildOrigin) &&
    interaction.actions?.includes("cancel");

  const isQuestionAnswered = (
    q: InteractionQuestion,
    source: QuestionAnswers = fields,
  ) =>
    Boolean(
      source[q.id]?.text.trim() || source[q.id]?.selected.some((v) => v.trim()),
    );

  const isQuestionSatisfied = (
    q: InteractionQuestion,
    source: QuestionAnswers = fields,
  ) => Boolean(q.optional) || isQuestionAnswered(q, source);

  const canSubmit =
    total > 0 &&
    questions.every((q) => isQuestionSatisfied(q, fields)) &&
    questions.some((q) => isQuestionAnswered(q, fields));

  const buildAnswers = (source: QuestionAnswers) => {
    const answers: Record<string, string[]> = Object.create(null);
    for (const q of questions) {
      const custom = (source[q.id]?.text ?? "").trim();
      const selected = (source[q.id]?.selected ?? [])
        .map((v) => v.trim())
        .filter(Boolean);
      if (q.multiSelect) {
        const combined =
          custom && !selected.includes(custom)
            ? [...selected, custom]
            : selected;
        answers[q.id] = combined;
      } else {
        const value = custom || selected[0] || "";
        answers[q.id] = value ? [value] : [];
      }
    }
    return answers;
  };

  const submitAnswers = async (source: QuestionAnswers) => {
    if (blocked) return;
    if (
      !total ||
      !questions.every((q) => isQuestionSatisfied(q, source)) ||
      !questions.some((q) => isQuestionAnswered(q, source))
    )
      return;
    const answers = buildAnswers(source);
    await drafts.submitRequest(sessionId, requestId, signature, "send", () =>
      onRespond(requestId, { kind: "user_input", answers }),
    );
  };

  const handleToggleOption = (
    q: InteractionQuestion,
    qIndex: number,
    optionId: string,
  ) => {
    const current = fields[q.id]?.selected ?? [];
    const selected = !q.multiSelect
      ? [optionId]
      : current.includes(optionId)
        ? current.filter((v) => v !== optionId)
        : [...current, optionId];
    const nextValue: QuestionAnswers[string] = {
      selected,
      text: q.multiSelect ? (fields[q.id]?.text ?? "") : "",
    };
    edit(q, nextValue);
    if (q.multiSelect) return;

    const nextFields: QuestionAnswers = Object.assign(
      Object.create(null),
      fields,
      { [q.id]: nextValue },
    );
    if (total === 1) {
      if (!blocked) void submitAnswers(nextFields);
      return;
    }
    if (qIndex < total - 1) {
      const nextUnanswered = questions.findIndex(
        (item, idx) => idx > qIndex && !isQuestionAnswered(item, nextFields),
      );
      goToStep(nextUnanswered !== -1 ? nextUnanswered : qIndex + 1);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (total > 1 && currentStep < total - 1) {
      if (activeQuestion && isQuestionSatisfied(activeQuestion)) {
        goToStep(currentStep + 1);
      }
      return;
    }
    await submitAnswers(fields);
  };

  const handleCancel = () =>
    drafts.submitRequest(sessionId, requestId, signature, "cancel", () =>
      onRespond(requestId, { kind: "cancel" }),
    );

  function customAnswer(q: InteractionQuestion) {
    if (q.options.length && q.allowCustomAnswer === false) return null;
    const text = fields[q.id]?.text ?? "";
    return (
      <input
        type={q.isSecret ? "password" : "text"}
        value={text}
        disabled={isBusy}
        aria-label={q.question || q.header || "Your answer"}
        onPointerDown={() => {
          if (
            !blocked &&
            !q.multiSelect &&
            (fields[q.id]?.selected.length ?? 0) > 0
          ) {
            edit(q, {
              selected: [],
              text,
            });
          }
        }}
        onChange={(event) =>
          edit(q, {
            text: event.target.value,
            selected: q.multiSelect ? (fields[q.id]?.selected ?? []) : [],
          })
        }
        onKeyDown={(event) => {
          if (event.key === "Enter" && isImeConfirmKey(event)) {
            event.preventDefault();
          }
        }}
        placeholder={
          q.options.length
            ? q.multiSelect
              ? "Add an answer…"
              : "Other answer…"
            : "Your answer…"
        }
        className={questionCustomInputClass(
          q.options.length > 0,
          text.trim().length > 0,
        )}
      />
    );
  }

  const single = total === 1;
  const activeQuestion = questions[currentStep];
  const currentSatisfied = activeQuestion
    ? isQuestionSatisfied(activeQuestion)
    : false;
  const singleChoiceAutoSubmit =
    single && Boolean(activeQuestion && !activeQuestion.multiSelect);
  const inlineInput = single && activeQuestion && customAnswer(activeQuestion);
  const isBeforeLastStep = !single && currentStep < total - 1;
  const hideRedundantSubmit =
    singleChoiceAutoSubmit &&
    Boolean(activeQuestion?.options.length) &&
    !inlineInput;
  const showFooter =
    Boolean(inlineInput) || !single || allowCancel || !hideRedundantSubmit;
  const meaningfulHeader =
    activeQuestion?.header && activeQuestion.header !== activeQuestion.question
      ? activeQuestion.header
      : undefined;
  const showHeader = Boolean(meaningfulHeader || !single);
  const submitDisabled = !canSubmit || blocked;
  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      data-question-surface="dock"
      className={`@container/question flex min-h-0 min-w-0 max-w-full flex-col rounded-2xl border lg:max-h-[calc(var(--tray-height)_-_0.5rem)] ${questionCardSurface("dock")}`}
    >
      <div
        ref={scrollContainerRef}
        className="min-h-0 min-w-0 overflow-y-auto scroll-py-1 px-4 pt-3.5 pb-3.5 sm:px-5 sm:pt-4 sm:pb-4 max-lg:overscroll-y-contain"
      >
        {originText &&
          (onOpenOrigin ? (
            <button
              type="button"
              data-testid="interaction-origin-label"
              onClick={() => onOpenOrigin(interaction)}
              className="mb-2 inline-flex items-center gap-1 rounded-md border border-indigo-200/80 bg-indigo-50/70 px-2 py-0.5 text-xs font-medium text-indigo-700 transition-colors hover:bg-indigo-100 wrap-anywhere dark:border-indigo-400/30 dark:bg-indigo-950/40 dark:text-indigo-200 dark:hover:bg-indigo-900/50"
            >
              <span>{originText}</span>
              <ChevronRight aria-hidden="true" className="size-3 shrink-0" />
            </button>
          ) : (
            <p
              data-testid="interaction-origin-label"
              className="mb-2 wrap-anywhere text-xs font-medium text-slate-600 dark:text-slate-400"
            >
              {originText}
            </p>
          ))}
        {showHeader && (
          <QuestionStepHeader
            label={meaningfulHeader}
            currentStep={!single ? currentStep : undefined}
            total={!single ? total : undefined}
            className="mb-2.5"
          />
        )}
        {activeQuestion && (
          <QuestionBlock
            key={`${activeQuestion.id}-${currentStep}`}
            question={activeQuestion}
            selectedOptions={fields[activeQuestion.id]?.selected ?? []}
            singleChoiceHint={singleChoiceAutoSubmit}
            showOptional={Boolean(activeQuestion.optional && !single)}
            titleRef={stepTitleRef}
            disabled={
              isBusy ||
              Boolean(draft?.uncertain && single && !activeQuestion.multiSelect)
            }
            onToggleOption={(val) =>
              handleToggleOption(activeQuestion, currentStep, val)
            }
          >
            {!single && (
              <div className={activeQuestion.options.length ? "mt-2" : "mt-3"}>
                {customAnswer(activeQuestion)}
              </div>
            )}
          </QuestionBlock>
        )}
        <RequestError
          draft={draft}
          onReview={() => drafts.reviewRequest(sessionId, requestId, signature)}
        />
      </div>
      {showFooter && (
        <div
          className={`flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-slate-100 px-4 py-2 sm:px-5 sm:py-2.5 dark:border-slate-800/80 ${allowCancel ? "@max-[28rem]/question:[&>input]:basis-full" : "@max-[16rem]/question:[&>input]:basis-full"}`}
        >
          {inlineInput}
          {(!single || allowCancel) && (
            <div className="flex items-center gap-1">
              {!single && total > 1 && (
                <QuestionNavButton
                  direction="prev"
                  disabled={isBusy}
                  hidden={currentStep === 0}
                  onClick={() => goToStep(currentStep - 1)}
                />
              )}
              {allowCancel && (
                <QuestionStopButton
                  disabled={blocked}
                  cancelling={draft?.phase === "cancelling"}
                  onClick={() => void handleCancel()}
                />
              )}
            </div>
          )}
          {!hideRedundantSubmit && (
            <div className="ml-auto flex items-center">
              {isBeforeLastStep ? (
                <QuestionNavButton
                  direction="next"
                  disabled={isBusy || !currentSatisfied}
                  onClick={() => goToStep(currentStep + 1)}
                />
              ) : (
                <QuestionSubmitButton
                  type="submit"
                  label="Submit"
                  disabled={submitDisabled}
                  sending={draft?.phase === "sending"}
                />
              )}
            </div>
          )}
        </div>
      )}
    </form>
  );
}

export function InteractionCard(props: InteractionCardProps) {
  const { interaction, drafts, inline } = props;
  const signature = requestSignature(interaction);
  const draft = useRequestDraft(
    drafts,
    interaction.sessionId,
    interaction.requestId,
    signature,
  );
  const isQuestion = interaction.kind === "user_input";
  if (draft?.phase === "sent") {
    return (
      <p role="status" className="p-3 text-center text-sm text-podium-status">
        {draft.decision === "cancel"
          ? "Cancellation sent."
          : isQuestion
            ? "Answer sent."
            : "Decision sent."}
      </p>
    );
  }
  if (!isQuestion && inline === null) return null;
  const Card = isQuestion ? UserInputCard : ApprovalCard;
  return (
    <Card key={signature} {...props} signature={signature} draft={draft} />
  );
}
