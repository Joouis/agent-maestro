import {
  type RecordedQuestion,
  readQuestions,
} from "../../../src/agents/interactionSignals";
import type { AgentId, UnifiedEvent } from "../types";
import type { QuestionReply } from "./userMessage";

type Result = Extract<UnifiedEvent, { type: "tool_result" }>;
export interface RecordedPrompt {
  agent: AgentId;
  questions: RecordedQuestion[];
  text: string;
  replies?: QuestionReply[];
}

function answers(
  prompt: RecordedPrompt,
  result: Result,
): QuestionReply[] | undefined {
  const { agent, questions } = prompt;
  let values: string[];
  if (agent === "claude") {
    const data = result.questionAnswers;
    if (
      !data ||
      Object.keys(data).length !== questions.length ||
      new Set(questions.map((q) => q.title)).size !== questions.length
    )
      return;
    values = questions.map((q) => data[q.title]);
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
      const text = questions
        .map(({ title, options }) =>
          [title, ...(options ?? []).map((option) => "- " + option)].join("\n"),
        )
        .join("\n\n");
      calls.set(event.callId, { agent, questions, text });
    } else if (
      event.type === "assistant_text" &&
      agent === "codex" &&
      event.phase === "final"
    ) {
      if (calls.get(event.id)?.text === event.text) mirrors.add(event.id);
    } else if (event.type === "tool_result") {
      const prompt = calls.get(event.callId);
      if (!prompt) continue;
      if (event.isError || event.exitCode) {
        calls.delete(event.callId);
        continue;
      }
      if (agent === "codex") {
        if (event.output.trim() !== '{"accepted":true}')
          calls.delete(event.callId);
      } else {
        prompt.replies = answers(prompt, event);
        if (!prompt.replies) calls.delete(event.callId);
      }
    }
  }
  if (agent === "codex")
    for (const id of calls.keys()) if (!mirrors.has(id)) calls.delete(id);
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
