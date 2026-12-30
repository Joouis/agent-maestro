import { readCopilotForm } from "./copilotQuestions";
import type { AgentId, PendingInteraction, UnifiedSession } from "./types";

export interface RecordedQuestion {
  id?: string;
  header?: string;
  title: string;
  options?: string[];
  descriptions?: (string | undefined)[];
  multiSelect?: boolean;
  optional?: boolean;
  /** True when the recorded schema explicitly listed `required` fields (distinguishes absent `required` from all-required). */
  hasExplicitRequired?: boolean;
}

function hasText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

const questionTools: Record<AgentId, readonly string[]> = {
  codex: ["request_user_input_async", "request_user_input"],
  claude: ["AskUserQuestion"],
  copilot: ["ask_user"],
  antigravity: ["ask_question"],
};

/** Only native question tools have this contract. Never infer a prompt from prose. */
export function readQuestions(
  agent: AgentId,
  name: string,
  input: unknown,
): RecordedQuestion[] | undefined {
  if (
    !questionTools[agent].includes(name) ||
    !input ||
    typeof input !== "object"
  ) {
    return;
  }
  if (agent === "copilot" && "requestedSchema" in input) {
    const form = readCopilotForm(input);
    if (!form) {
      return;
    }
    const schema = (input as { requestedSchema?: unknown }).requestedSchema;
    const hasExplicitRequired =
      Boolean(schema && typeof schema === "object") &&
      Array.isArray((schema as Record<string, unknown>).required);
    const single = form.questions.length === 1;
    return form.questions.map(
      ({ id, header, question, options, multiSelect, optional }) => ({
        id,
        ...(header && !(single && header === question) ? { header } : {}),
        title: question,
        options: options.map((o) => o.label),
        multiSelect,
        ...(optional ? { optional: true } : {}),
        ...(hasExplicitRequired ? { hasExplicitRequired: true } : {}),
      }),
    );
  }
  const isCodexAsync = agent === "codex" && name === "request_user_input_async";
  const isCodexSync = agent === "codex" && name === "request_user_input";
  const items =
    agent === "copilot"
      ? [input]
      : "questions" in input
        ? input.questions
        : undefined;
  if (!Array.isArray(items) || !items.length) {
    return;
  }
  const out: RecordedQuestion[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") {
      return;
    }
    const title = isCodexAsync ? item.title : item.question;
    if (!hasText(title)) {
      return;
    }
    const choices = agent === "copilot" ? item.choices : item.options;
    if (
      choices !== undefined &&
      !(agent === "codex" && choices === null) &&
      !Array.isArray(choices)
    ) {
      return;
    }
    const question: RecordedQuestion = {
      ...(isCodexSync && hasText(item.id) ? { id: item.id } : {}),
      title,
    };
    if (Array.isArray(choices) && choices.length) {
      if (agent === "claude" || isCodexSync) {
        if (
          !choices.every(
            (o) =>
              o &&
              hasText(o.label) &&
              (o.description === undefined ||
                typeof o.description === "string"),
          )
        ) {
          return;
        }
        question.options = choices.map((o) => o.label);
        question.descriptions = choices.map((o) => o.description);
      } else {
        if (!choices.every(hasText)) {
          return;
        }
        question.options = choices;
      }
    }
    if (item.multiSelect === true || item.is_multi_select === true) {
      question.multiSelect = true;
    }
    out.push(question);
  }
  return out;
}

/** Merge evidence only for alert delivery. A transcript ID cannot authorize a reply. */
export function notificationRequests(
  session: Pick<
    UnifiedSession,
    | "pendingInteractions"
    | "observedRequestId"
    | "additionalApprovalIds"
    | "status"
  >,
): Pick<PendingInteraction, "requestId" | "kind">[] {
  if (session.pendingInteractions?.length) {
    return session.pendingInteractions;
  }
  const { observedRequestId: id, status } = session;
  if (
    typeof id !== "string" ||
    !id ||
    id.length > 512 ||
    (status !== "waiting_question" && status !== "waiting_approval")
  ) {
    return [];
  }
  const ids =
    status === "waiting_approval" && session.additionalApprovalIds
      ? [id, ...session.additionalApprovalIds]
      : [id];
  return ids.map((requestId) => ({
    requestId: `observed:${status}:${requestId}`,
    kind: status === "waiting_question" ? "user_input" : "command_approval",
  }));
}
