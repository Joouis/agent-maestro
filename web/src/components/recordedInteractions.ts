import {
  type RecordedQuestion,
  readQuestions,
} from "../../../src/agents/interactionSignals";
import type { AgentId, UnifiedEvent } from "../types";
import type { QuestionReply } from "./userMessage";

type Result = Extract<UnifiedEvent, { type: "tool_result" }>;
export interface RecordedPrompt {
  agent: AgentId;
  tool?: string;
  questions: RecordedQuestion[];
  text: string;
  replies?: QuestionReply[];
}

function answers(
  prompt: RecordedPrompt,
  result: Result,
): QuestionReply[] | undefined {
  const { agent, tool, questions } = prompt;
  let values: string[];
  if (agent === "codex" && tool === "request_user_input") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.output);
    } catch {
      return;
    }
    const data =
      parsed && typeof parsed === "object" && "answers" in parsed
        ? (parsed as { answers?: unknown }).answers
        : undefined;
    if (
      !data ||
      typeof data !== "object" ||
      Array.isArray(data) ||
      questions.some((q) => !q.id) ||
      new Set(questions.map((q) => q.id)).size !== questions.length ||
      Object.keys(data).length !== questions.length
    )
      return;
    values = questions.map((q) => {
      const entry = (data as Record<string, unknown>)[q.id!];
      const list =
        entry && typeof entry === "object" && "answers" in entry
          ? (entry as { answers?: unknown }).answers
          : undefined;
      if (!Array.isArray(list) || !list.length) return "";
      const parts = list.filter(
        (v): v is string => typeof v === "string" && v.trim().length > 0,
      );
      return parts.length === list.length ? parts.join("\n") : "";
    });
  } else if (agent === "claude") {
    const data = result.questionAnswers;
    if (
      !data ||
      Object.keys(data).length !== questions.length ||
      new Set(questions.map((q) => q.title)).size !== questions.length
    )
      return;
    values = questions.map((q) => data[q.title]);
  } else if (agent === "copilot" && questions[0].id) {
    const data = result.questionAnswers;
    if (
      !data ||
      questions.some((q) => !q.id) ||
      new Set(questions.map((q) => q.id)).size !== questions.length
    )
      return;
    const knownIds = new Set(questions.map((q) => q.id!));
    if (Object.keys(data).some((key) => !knownIds.has(key))) return;
    const replies: QuestionReply[] = [];
    for (const q of questions) {
      if (!Object.prototype.hasOwnProperty.call(data, q.id!)) {
        if (q.hasExplicitRequired && !q.optional) return;
        continue;
      }
      const value = data[q.id!];
      if (typeof value !== "string" || !value.trim()) return;
      replies.push({ question: q.title, answer: value });
    }
    return replies.length > 0 ? replies : undefined;
  } else if (agent === "copilot") {
    const match = /^User (selected|responded): ([\s\S]+)$/.exec(result.output);
    if (
      !match ||
      (match[1] === "selected" && !questions[0].options?.includes(match[2]))
    )
      return;
    values = [match[2]];
  } else if (agent === "antigravity") {
    const lines = result.output
      .replace(/^Duration: [^\n]*\n/, "")
      .split(/\r?\n/);
    if (lines.length !== questions.length) return;
    values = lines.map((line, i) =>
      line.startsWith(`A${i + 1}: `) ? line.slice(line.indexOf(": ") + 2) : "",
    );
  } else return;
  if (values.some((v) => typeof v !== "string" || !v.trim())) return;
  return questions.map(({ title }, i) => ({
    question: title,
    answer: values[i],
  }));
}

/** Only consume matching native tool records. Preserve failures and unfamiliar output verbatim. */
export function recordedQuestions(events: UnifiedEvent[], agent: AgentId) {
  const calls = new Map<string, RecordedPrompt>();
  const mirrors = new Set<string>();
  for (const event of events) {
    if (event.type === "tool_call") {
      if (
        event.status === "error" ||
        event.meta?.mcpServerName ||
        event.kind === "mcp"
      ) {
        calls.delete(event.callId);
        continue;
      }
      const questions = readQuestions(agent, event.name, event.input);
      if (!questions) continue;
      const sharedHeader = questions[0]?.header;
      const bodyText = questions
        .map(({ title, options }) =>
          [title, ...(options ?? []).map((option) => "- " + option)].join("\n"),
        )
        .join("\n\n");
      const text = sharedHeader ? `${sharedHeader}\n\n${bodyText}` : bodyText;
      calls.set(event.callId, { agent, tool: event.name, questions, text });
    } else if (
      event.type === "assistant_text" &&
      agent === "codex" &&
      event.phase === "final"
    ) {
      const prompt = calls.get(event.id);
      if (
        prompt?.tool === "request_user_input_async" &&
        prompt.text === event.text
      )
        mirrors.add(event.id);
    } else if (event.type === "tool_result") {
      const prompt = calls.get(event.callId);
      if (!prompt) continue;
      if (event.isError || event.exitCode) {
        calls.delete(event.callId);
        continue;
      }
      if (agent === "codex" && prompt.tool === "request_user_input_async") {
        if (event.output.trim() !== '{"accepted":true}')
          calls.delete(event.callId);
      } else {
        prompt.replies = answers(prompt, event);
        if (!prompt.replies) calls.delete(event.callId);
      }
    }
  }
  if (agent === "codex")
    for (const [id, prompt] of calls)
      if (prompt.tool === "request_user_input_async" && !mirrors.has(id))
        calls.delete(id);
  return calls;
}

export function approvalText(
  approval: NonNullable<Result["approval"]>,
  tool: string,
): string {
  const label = {
    accepted: "Approved",
    declined: "Declined",
    cancelled: "Cancelled",
  }[approval.decision];
  return `${label}${approval.byPolicy ? " by policy" : ""} · ${tool}`;
}
