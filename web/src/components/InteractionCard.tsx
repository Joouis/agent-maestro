import {
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  FilePenLine,
  Loader2,
  MessageCircleQuestion,
  ShieldAlert,
  Terminal,
  X,
} from "lucide-react";
import { type ReactNode, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type {
  ApprovalAction,
  InteractionQuestion,
  InteractionReply,
  PendingInteraction,
} from "../types";
import { extractAgentIdFromSessionId } from "../utils/notifications";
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
  inline?: InlineApproval | null;
  drafts: ReplyDrafts;
  interaction: PendingInteraction;
  onRespond: (requestId: string, reply: InteractionReply) => Promise<void>;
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
          Delivery unconfirmed. Check the conversation before trying again.{" "}
          {onReview && (
            <button
              type="button"
              className="min-h-6 underline"
              onClick={onReview}
            >
              I checked the conversation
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
    label: "Accept for session",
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
    label: "Cancel turn",
    title: "Deny this tool call and stop the current turn",
    className:
      "border border-red-200 bg-red-50 text-red-700 hover:bg-red-100 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300 dark:hover:bg-red-900/50",
  },
};

function ApprovalCard({
  interaction,
  onRespond,
  inline,
  drafts,
  signature,
  draft,
}: RequestCardProps) {
  const approvalHost = inline?.host;
  const bodyId = useId();
  const sheet = useRef<HTMLDialogElement>(null);
  const submitting = draft?.decision ?? null;
  const disabled = !!draft?.phase || !!draft?.uncertain;
  const [scopeExpanded, setScopeExpanded] = useState(false);

  const actions: ApprovalAction[] =
    interaction.actions && interaction.actions.length > 0
      ? interaction.actions
      : ["accept", "accept_session", "decline", "cancel"];

  const handleDecision = async (decision: ApprovalAction, focus: boolean) => {
    sheet.current?.close();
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
  const secondary: ApprovalAction[] =
    actions.length > 3
      ? actions.filter(
          (action) => action === "accept_session" || action === "cancel",
        )
      : [];
  const isCommand = interaction.kind === "command_approval";
  const Icon = isCommand ? Terminal : FilePenLine;
  const scopeRules = interaction.sessionScopeRules ?? [];
  const hasExpandableScope =
    scopeRules.length > 1 ||
    (scopeRules.length === 1 &&
      interaction.sessionScopeSummary !== undefined &&
      scopeRules[0] !== interaction.sessionScopeSummary);

  const actionButton = (action: ApprovalAction, inSheet = false) => {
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
        className={`inline-flex min-h-11 min-w-0 items-center justify-center gap-1.5 rounded-xl px-1.5 py-1.5 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-60 lg:min-h-8 lg:px-3 ${meta.className} ${inSheet ? "w-full" : secondary.includes(action) ? "max-lg:hidden" : "max-lg:flex-1"}`}
      >
        {submitting === action && <Loader2 className="size-3 animate-spin" />}
        {action === "accept" && submitting !== action && (
          <Check
            aria-hidden="true"
            className="hidden size-4 min-[360px]:block"
          />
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
      {(interaction.sessionScopeSummary || scopeRules.length > 0) &&
        actions.includes("accept_session") && (
          <div
            className={`mt-2 text-xs text-slate-700 dark:text-slate-300 ${secondary.includes("accept_session") ? "max-lg:hidden" : ""}`}
          >
            <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
              <span className="font-medium">
                {agentDefinesScope
                  ? "Allow and remember"
                  : "Accept for session"}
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
      {inline && !inline.visible ? (
        <button
          type="button"
          onClick={(event) => inline.reveal(event.detail === 0)}
          className="flex min-h-11 w-full items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white text-sm font-medium text-podium-status dark:border-slate-700 dark:bg-slate-900"
        >
          <ShieldAlert className="podium-pending-icon size-4" />
          Review request
        </button>
      ) : (
        <div>
          <div
            data-approval-actions=""
            className="flex items-stretch gap-2 lg:mt-2.5 lg:flex-wrap"
          >
            {actions.map((action) => actionButton(action))}
            {secondary.length > 0 && (
              <button
                type="button"
                aria-haspopup="dialog"
                aria-label="More approval options"
                title="More approval options"
                disabled={disabled}
                onClick={() => sheet.current?.showModal()}
                className="grid size-11 shrink-0 place-items-center rounded-xl border border-slate-300 text-slate-800 hover:bg-slate-100 disabled:opacity-50 lg:hidden dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                {submitting && secondary.includes(submitting) ? (
                  <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Ellipsis className="size-5" aria-hidden="true" />
                )}
              </button>
            )}
          </div>
          {secondary.length > 0 && (
            <dialog
              ref={sheet}
              aria-label="More approval options"
              onClick={(event) => {
                if (event.target === event.currentTarget)
                  event.currentTarget.close();
              }}
              className="fixed inset-x-0 top-auto bottom-0 mx-auto mb-0 max-h-[85dvh] w-full max-w-md overflow-y-auto overscroll-y-contain rounded-t-2xl bg-white p-0 text-slate-900 shadow-xl backdrop:bg-slate-950/35 dark:bg-slate-900 dark:text-slate-100"
            >
              <div className="px-4 pt-1 pb-[max(1rem,env(safe-area-inset-bottom))]">
                <div className="flex items-center justify-between gap-2 text-sm font-semibold">
                  <span className="wrap-anywhere">{interaction.title}</span>
                  <button
                    type="button"
                    aria-label="Close"
                    className="grid size-11 shrink-0 place-items-center rounded-lg text-slate-500 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
                    onClick={() => sheet.current?.close()}
                  >
                    <X className="size-4" />
                  </button>
                </div>
                <div className="space-y-2">
                  {secondary.includes("accept_session") && (
                    <div className="space-y-1 wrap-anywhere text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                      <p>{scopeDescription}</p>
                      {(scopeRules.length > 0
                        ? scopeRules
                        : interaction.sessionScopeSummary
                          ? [interaction.sessionScopeSummary]
                          : []
                      ).map((rule, i) => (
                        <code className="block font-mono" key={i}>
                          {rule}
                        </code>
                      ))}
                    </div>
                  )}
                  {secondary.map((action) => actionButton(action, true))}
                </div>
              </div>
            </dialog>
          )}
        </div>
      )}
    </div>
  );
}

function QuestionBlock({
  question,
  selectedOptions,
  disabled,
  onToggleOption,
  children,
}: {
  question: InteractionQuestion;
  selectedOptions: string[];
  disabled: boolean;
  onToggleOption: (value: string) => void;
  children?: ReactNode;
}) {
  const { header, options, multiSelect } = question;
  return (
    <fieldset className="min-w-0 space-y-2.5">
      <legend className="w-full min-w-0">
        <span className="flex items-start gap-1.5 text-xs font-medium text-podium-status">
          <MessageCircleQuestion
            aria-hidden="true"
            className="podium-pending-icon size-4 shrink-0"
          />
          <span className="min-w-0 wrap-anywhere">
            {header && header !== question.question ? header : "Question"}
          </span>
          {multiSelect && options.length > 0 && (
            <span className="ml-auto max-w-[55%] shrink-0 text-right text-slate-600 dark:text-slate-400">
              Select all that apply
            </span>
          )}
        </span>
        <span className="mt-1.5 block wrap-anywhere text-sm font-semibold leading-snug text-slate-700 dark:text-slate-100">
          {question.question}
        </span>
      </legend>
      {options.length > 0 && (
        <div
          className={`grid min-w-0 grid-cols-1 gap-2 ${options.length === 3 ? "@min-[38rem]/question:grid-cols-3" : "@min-[32rem]/question:grid-cols-2"}`}
        >
          {options.map((opt) => {
            const active = selectedOptions.includes(opt.id);
            return (
              <button
                key={opt.id}
                type="button"
                disabled={disabled}
                aria-pressed={active}
                onClick={() => onToggleOption(opt.id)}
                className={`flex min-h-11 min-w-0 items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-colors disabled:opacity-60 @max-[20rem]/question:py-1.5 ${options.length !== 3 ? "last:odd:col-span-full" : ""} ${
                  active
                    ? "border-indigo-500 bg-indigo-50 dark:border-indigo-400 dark:bg-indigo-400/10"
                    : "border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:hover:border-slate-600 dark:hover:bg-slate-800"
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`grid size-4 shrink-0 place-items-center border ${opt.description ? "mt-0.5 self-start" : ""} ${multiSelect ? "rounded" : "rounded-full"} ${active ? "border-indigo-600 bg-indigo-600 text-white dark:border-indigo-300 dark:bg-indigo-300 dark:text-slate-950" : "border-slate-500 dark:border-slate-400"}`}
                >
                  {active &&
                    (multiSelect ? (
                      <Check className="size-3" strokeWidth={3} />
                    ) : (
                      <span className="size-1.5 rounded-full bg-current" />
                    ))}
                </span>
                <span className="min-w-0 wrap-anywhere">
                  <span className="block text-sm font-medium text-slate-700 dark:text-slate-100">
                    {opt.label}
                  </span>
                  {opt.description && (
                    <span className="mt-0.5 block text-xs leading-normal text-slate-600 dark:text-slate-400">
                      {opt.description}
                    </span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      )}
      {children}
    </fieldset>
  );
}

function UserInputCard({
  interaction,
  onRespond,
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
  const allowCancel = Boolean(interaction.actions?.includes("cancel"));

  const canSubmit =
    questions.length > 0 &&
    questions.every(
      ({ id }) =>
        fields[id]?.text.trim() || fields[id]?.selected.some((v) => v.trim()),
    );

  const handleToggleOption = (q: InteractionQuestion, optionId: string) => {
    const current = fields[q.id]?.selected ?? [];
    const selected = !q.multiSelect
      ? [optionId]
      : current.includes(optionId)
        ? current.filter((v) => v !== optionId)
        : [...current, optionId];
    edit(q, {
      selected,
      text: q.multiSelect ? (fields[q.id]?.text ?? "") : "",
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit || blocked) {
      return;
    }
    const answers: Record<string, string[]> = Object.create(null);
    for (const q of questions) {
      const custom = (fields[q.id]?.text ?? "").trim();
      const selected = (fields[q.id]?.selected ?? [])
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

    await drafts.submitRequest(sessionId, requestId, signature, "send", () =>
      onRespond(requestId, { kind: "user_input", answers }),
    );
  };

  const handleCancel = () =>
    drafts.submitRequest(sessionId, requestId, signature, "cancel", () =>
      onRespond(requestId, { kind: "cancel" }),
    );

  function customAnswer(q: InteractionQuestion) {
    if (q.options.length && q.allowCustomAnswer === false) return null;
    return (
      <input
        type={q.isSecret ? "password" : "text"}
        value={fields[q.id]?.text ?? ""}
        disabled={isBusy}
        aria-label={q.question || q.header || "Your answer"}
        onChange={(event) =>
          edit(q, {
            text: event.target.value,
            selected: q.multiSelect ? (fields[q.id]?.selected ?? []) : [],
          })
        }
        placeholder={
          q.options.length
            ? q.multiSelect
              ? "Add an answer…"
              : "Custom answer…"
            : "Your answer…"
        }
        className="min-h-11 w-full min-w-0 flex-1 rounded-xl border border-slate-200 bg-white px-3 py-2 text-base text-slate-900 outline-none transition-colors placeholder:text-slate-600 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/15 sm:text-sm dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:placeholder:text-slate-400 dark:focus:border-indigo-400 dark:focus:ring-indigo-400/20"
      />
    );
  }

  const single = questions.length === 1;
  const inlineInput = single && customAnswer(questions[0]);
  const submitDisabled = !canSubmit || blocked;
  const submitStyle = submitDisabled
    ? "cursor-not-allowed bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-400"
    : "bg-indigo-600 text-white hover:bg-indigo-700 dark:hover:bg-indigo-500";
  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      className="@container/question flex min-h-0 min-w-0 max-w-full flex-col overflow-hidden rounded-2xl border border-sky-200 bg-sky-50 p-3 dark:border-indigo-400/30 dark:bg-indigo-400/[0.06] lg:max-h-[calc(var(--tray-height)_-_0.5rem)] dark:lg:bg-slate-900"
    >
      <div className="-m-1 min-h-0 min-w-0 space-y-4 overflow-y-auto scroll-py-1 p-1 max-lg:overscroll-y-contain">
        {questions.map((q) => (
          <QuestionBlock
            key={q.id}
            question={q}
            selectedOptions={fields[q.id]?.selected ?? []}
            disabled={isBusy}
            onToggleOption={(val) => handleToggleOption(q, val)}
          >
            {!single && customAnswer(q)}
          </QuestionBlock>
        ))}
      </div>
      <RequestError
        draft={draft}
        onReview={() => drafts.reviewRequest(sessionId, requestId, signature)}
      />
      <div
        className={`mt-2.5 flex shrink-0 flex-wrap items-stretch justify-end gap-2 ${allowCancel ? "@max-[28rem]/question:[&>input]:basis-full" : "@max-[16rem]/question:[&>input]:basis-full"}`}
      >
        {inlineInput}
        {allowCancel && (
          <button
            type="button"
            disabled={blocked}
            title="Cancel this prompt and stop the current turn"
            onClick={() => void handleCancel()}
            className={`inline-flex min-h-11 min-w-0 items-center justify-center gap-1.5 rounded-xl px-3 py-2 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-50 @max-[28rem]/question:flex-1 @max-[16rem]/question:px-1 ${APPROVAL_META.cancel.className}`}
          >
            {draft?.phase === "cancelling" && (
              <Loader2 className="h-3 w-3 animate-spin" />
            )}
            Cancel turn
          </button>
        )}
        <button
          type="submit"
          disabled={submitDisabled}
          className={`inline-flex min-h-11 min-w-0 items-center justify-center gap-2 rounded-xl px-4 py-2 text-sm font-medium @max-[16rem]/question:px-1 ${submitStyle} ${inlineInput && !allowCancel ? "shrink-0 @max-[16rem]/question:basis-full" : "@max-[28rem]/question:flex-1"}`}
        >
          Submit
          {draft?.phase === "sending" ? (
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          ) : (
            <ArrowRight
              className="size-4 @max-[16rem]/question:hidden"
              aria-hidden="true"
            />
          )}
        </button>
      </div>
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
