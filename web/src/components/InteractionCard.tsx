import {
  ChevronDown,
  ChevronRight,
  FilePenLine,
  HelpCircle,
  Loader2,
  ShieldAlert,
  Terminal,
} from "lucide-react";
import { useState } from "react";

import type {
  ApprovalAction,
  InteractionQuestion,
  InteractionReply,
  PendingInteraction,
} from "../types";

interface InteractionCardProps {
  interaction: PendingInteraction;
  onRespond: (requestId: string, reply: InteractionReply) => Promise<void>;
}

const APPROVAL_META: Record<
  ApprovalAction,
  { label: string; title: string; className: string }
> = {
  accept: {
    label: "Accept",
    title: "Allow this tool call once",
    className:
      "bg-emerald-700 text-white hover:bg-emerald-800 dark:bg-emerald-500 dark:text-slate-950 dark:hover:bg-emerald-400",
  },
  accept_session: {
    label: "Accept for session",
    title: "Allow and apply the session-scoped permission update shown above",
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

function ApprovalCard({ interaction, onRespond }: InteractionCardProps) {
  const [submitting, setSubmitting] = useState<ApprovalAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scopeExpanded, setScopeExpanded] = useState(false);

  const actions: ApprovalAction[] =
    interaction.actions && interaction.actions.length > 0
      ? interaction.actions
      : ["accept", "accept_session", "decline", "cancel"];

  const handleDecision = async (decision: ApprovalAction) => {
    setSubmitting(decision);
    setError(null);
    try {
      await onRespond(interaction.requestId, { kind: "approval", decision });
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to submit decision",
      );
      setSubmitting(null);
    }
  };

  const isCommand = interaction.kind === "command_approval";
  const Icon = isCommand ? Terminal : FilePenLine;
  const scopeRules = interaction.sessionScopeRules ?? [];
  const hasExpandableScope =
    scopeRules.length > 1 ||
    (scopeRules.length === 1 &&
      interaction.sessionScopeSummary !== undefined &&
      scopeRules[0] !== interaction.sessionScopeSummary);

  return (
    <div
      role="region"
      aria-label={interaction.title}
      className="min-w-0 max-w-full overflow-hidden rounded-xl border border-amber-300 bg-amber-50/95 p-3 shadow-xs dark:border-amber-700/70 dark:bg-amber-950/45"
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-amber-200/80 text-amber-900 dark:bg-amber-900/70 dark:text-amber-200">
          <Icon className="h-3.5 w-3.5" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-start gap-1.5 text-xs font-semibold text-amber-950 dark:text-amber-100">
            <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
            <span className="min-w-0 break-words [overflow-wrap:anywhere]">
              {interaction.title}
            </span>
          </div>

          {interaction.reason && (
            <p className="mt-1 break-words [overflow-wrap:anywhere] text-xs leading-relaxed text-amber-900/90 dark:text-amber-200/90">
              {interaction.reason}
            </p>
          )}

          {interaction.command && (
            <pre className="mt-2 max-h-32 max-w-full overflow-auto rounded-lg bg-slate-900 px-2.5 py-2 font-mono text-[11px] leading-relaxed text-slate-100 dark:border dark:border-slate-800 dark:bg-slate-950">
              {interaction.command}
            </pre>
          )}

          {interaction.cwd && (
            <p className="mt-1 truncate font-mono text-[11px] text-amber-800/80 dark:text-amber-300/80">
              cwd: {interaction.cwd}
            </p>
          )}

          {interaction.detail && (
            <pre className="mt-2 max-h-32 max-w-full overflow-auto rounded-lg bg-slate-900 px-2.5 py-2 font-mono text-[11px] leading-relaxed text-slate-100 dark:border dark:border-slate-800 dark:bg-slate-950">
              {interaction.detail}
            </pre>
          )}

          {(interaction.sessionScopeSummary || scopeRules.length > 0) &&
            actions.includes("accept_session") && (
              <div className="mt-2 text-[11px] text-amber-900/90 dark:text-amber-200/90">
                <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                  <span className="font-medium">Session scope:</span>
                  {!(hasExpandableScope && scopeExpanded) && (
                    <code className="break-all font-mono">
                      {interaction.sessionScopeSummary ??
                        scopeRules.join(" · ")}
                    </code>
                  )}
                  {hasExpandableScope && (
                    <button
                      type="button"
                      aria-expanded={scopeExpanded}
                      onClick={() => setScopeExpanded((v) => !v)}
                      className="inline-flex items-center gap-0.5 rounded-sm font-medium text-amber-950 underline decoration-amber-500/60 underline-offset-2 hover:text-amber-800 dark:text-amber-100 dark:hover:text-amber-300"
                    >
                      {scopeExpanded ? (
                        <>
                          <ChevronDown className="h-3 w-3" />
                          Hide full rules
                        </>
                      ) : (
                        <>
                          <ChevronRight className="h-3 w-3" />
                          Show all {scopeRules.length}{" "}
                          {scopeRules.length === 1 ? "rule" : "rules"}
                        </>
                      )}
                    </button>
                  )}
                </div>
                {hasExpandableScope &&
                  scopeExpanded &&
                  scopeRules.length > 0 && (
                    <ul className="mt-1.5 max-h-40 space-y-1 overflow-y-auto rounded-lg border border-amber-200/80 bg-white/80 px-2.5 py-2 font-mono text-[11px] text-slate-800 dark:border-amber-900/60 dark:bg-slate-950/70 dark:text-slate-200">
                      {scopeRules.map((rule, idx) => (
                        <li key={`${idx}-${rule}`} className="break-all">
                          {rule}
                        </li>
                      ))}
                    </ul>
                  )}
              </div>
            )}

          {error && (
            <p
              role="alert"
              className="mt-2 text-xs text-red-700 dark:text-red-300"
            >
              {error}
            </p>
          )}

          <div className="mt-2.5 flex flex-wrap gap-2">
            {actions.map((action) => {
              const meta = APPROVAL_META[action];
              const isBusy = submitting !== null;
              return (
                <button
                  key={action}
                  type="button"
                  title={meta.title}
                  disabled={isBusy}
                  onClick={() => void handleDecision(action)}
                  className={`inline-flex min-h-8 items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-60 ${meta.className}`}
                >
                  {submitting === action && (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  )}
                  {meta.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

function QuestionBlock({
  question,
  selectedOptions,
  customText,
  disabled,
  onToggleOption,
  onChangeCustom,
}: {
  question: InteractionQuestion;
  selectedOptions: string[];
  customText: string;
  disabled: boolean;
  onToggleOption: (value: string) => void;
  onChangeCustom: (value: string) => void;
}) {
  const showCustom =
    question.allowCustomAnswer !== false || question.options.length === 0;
  const isMulti = Boolean(question.multiSelect);

  return (
    <div className="space-y-1.5">
      {question.header && (
        <div className="break-words [overflow-wrap:anywhere] text-[11px] font-semibold uppercase tracking-wide text-amber-800 dark:text-amber-300">
          {question.header}
        </div>
      )}
      <p className="break-words [overflow-wrap:anywhere] text-xs font-medium text-amber-950 dark:text-amber-100">
        {question.question}
      </p>

      {question.options.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {question.options.map((opt) => {
            const active = isMulti
              ? selectedOptions.includes(opt.id)
              : selectedOptions[0] === opt.id && !customText.trim();
            return (
              <button
                key={opt.id}
                type="button"
                disabled={disabled}
                aria-pressed={active}
                onClick={() => {
                  onToggleOption(opt.id);
                  if (!isMulti) {
                    onChangeCustom("");
                  }
                }}
                className={`max-w-full rounded-lg border px-2.5 py-1.5 text-left text-xs transition disabled:opacity-60 ${
                  active
                    ? "border-indigo-600 bg-indigo-600 text-white dark:border-indigo-500 dark:bg-indigo-600 dark:text-white"
                    : "border-amber-300 bg-white text-slate-800 hover:bg-amber-100/70 dark:border-amber-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-amber-900/40"
                }`}
              >
                <div className="break-words [overflow-wrap:anywhere] font-medium">
                  {opt.label}
                </div>
                {opt.description && (
                  <div
                    className={`mt-0.5 break-words [overflow-wrap:anywhere] text-[11px] ${
                      active
                        ? "text-indigo-50"
                        : "text-slate-500 dark:text-slate-400"
                    }`}
                  >
                    {opt.description}
                  </div>
                )}
              </button>
            );
          })}
        </div>
      )}

      {showCustom && (
        <input
          type={question.isSecret ? "password" : "text"}
          value={customText}
          disabled={disabled}
          aria-label={question.question}
          onChange={(e) => onChangeCustom(e.target.value)}
          placeholder={
            question.options.length > 0
              ? isMulti
                ? "Add a custom answer (optional)..."
                : "Or type a custom answer..."
              : "Type your answer..."
          }
          className="w-full rounded-lg border border-amber-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 outline-none transition placeholder:text-slate-400 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/15 dark:border-amber-800 dark:bg-slate-900 dark:text-slate-100 dark:placeholder:text-slate-500 dark:focus:border-indigo-400 dark:focus:ring-indigo-400/20"
        />
      )}
    </div>
  );
}

function UserInputCard({ interaction, onRespond }: InteractionCardProps) {
  const questions = interaction.questions ?? [];
  const [selectedByQ, setSelectedByQ] = useState<Record<string, string[]>>(
    () => {
      const initial: Record<string, string[]> = {};
      for (const q of questions) {
        if (!q.multiSelect && q.options.length > 0) {
          initial[q.id] = [q.options[0].id];
        } else {
          initial[q.id] = [];
        }
      }
      return initial;
    },
  );
  const [customByQ, setCustomByQ] = useState<Record<string, string>>({});
  const [submittingAction, setSubmittingAction] = useState<
    "submit" | "cancel" | null
  >(null);
  const [error, setError] = useState<string | null>(null);

  const allowCancel = Boolean(interaction.actions?.includes("cancel"));
  const isBusy = submittingAction !== null;

  const canSubmit = questions.every((q) => {
    const custom = (customByQ[q.id] ?? "").trim();
    const selected = (selectedByQ[q.id] ?? []).filter(
      (v) => v.trim().length > 0,
    );
    return Boolean(custom || selected.length > 0);
  });

  const handleToggleOption = (q: InteractionQuestion, optionId: string) => {
    setSelectedByQ((prev) => {
      const current = prev[q.id] ?? [];
      if (q.multiSelect) {
        const next = current.includes(optionId)
          ? current.filter((v) => v !== optionId)
          : [...current, optionId];
        return { ...prev, [q.id]: next };
      }
      return { ...prev, [q.id]: [optionId] };
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit || isBusy) {
      return;
    }
    const answers: Record<string, string[]> = {};
    for (const q of questions) {
      const custom = (customByQ[q.id] ?? "").trim();
      const selected = (selectedByQ[q.id] ?? [])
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

    setSubmittingAction("submit");
    setError(null);
    try {
      await onRespond(interaction.requestId, { kind: "user_input", answers });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to submit answer");
      setSubmittingAction(null);
    }
  };

  const handleCancel = async () => {
    if (!allowCancel || isBusy) {
      return;
    }
    setSubmittingAction("cancel");
    setError(null);
    try {
      await onRespond(interaction.requestId, { kind: "cancel" });
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to cancel question",
      );
      setSubmittingAction(null);
    }
  };

  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      className="min-w-0 max-w-full overflow-hidden rounded-xl border border-amber-300 bg-amber-50/95 p-3 shadow-xs dark:border-amber-700/70 dark:bg-amber-950/45"
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-amber-200/80 text-amber-900 dark:bg-amber-900/70 dark:text-amber-200">
          <HelpCircle className="h-3.5 w-3.5" />
        </div>
        <div className="min-w-0 flex-1 space-y-3">
          {questions.map((q) => (
            <QuestionBlock
              key={q.id}
              question={q}
              selectedOptions={selectedByQ[q.id] ?? []}
              customText={customByQ[q.id] ?? ""}
              disabled={isBusy}
              onToggleOption={(val) => handleToggleOption(q, val)}
              onChangeCustom={(val) =>
                setCustomByQ((prev) => ({ ...prev, [q.id]: val }))
              }
            />
          ))}

          {error && (
            <p role="alert" className="text-xs text-red-700 dark:text-red-300">
              {error}
            </p>
          )}

          <div className="flex justify-end gap-2">
            {allowCancel && (
              <button
                type="button"
                disabled={isBusy}
                title="Cancel this prompt and stop the current turn"
                onClick={() => void handleCancel()}
                className={`inline-flex min-h-8 items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-50 ${APPROVAL_META.cancel.className}`}
              >
                {submittingAction === "cancel" && (
                  <Loader2 className="h-3 w-3 animate-spin" />
                )}
                Cancel turn
              </button>
            )}
            <button
              type="submit"
              disabled={!canSubmit || isBusy}
              className="inline-flex min-h-8 items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-indigo-600 dark:hover:bg-indigo-500"
            >
              {submittingAction === "submit" && (
                <Loader2 className="h-3 w-3 animate-spin" />
              )}
              Submit
            </button>
          </div>
        </div>
      </div>
    </form>
  );
}

export function InteractionCard({
  interaction,
  onRespond,
}: InteractionCardProps) {
  if (interaction.kind === "user_input") {
    return <UserInputCard interaction={interaction} onRespond={onRespond} />;
  }
  return <ApprovalCard interaction={interaction} onRespond={onRespond} />;
}
