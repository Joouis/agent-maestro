import { parseCodexQuestionReply } from "../../../src/agents/codexQuestionReply";
import type { AgentId } from "../types";

export interface QuestionReply {
  question: string;
  answer: string;
}

export function presentUserMessage(
  text: string,
  agentId?: AgentId,
): {
  text: string;
  replies?: QuestionReply[];
} {
  if (agentId !== "codex") return { text };
  // Never replace a partially readable record with just the entries we understood.
  const items = parseCodexQuestionReply(text);
  if (!items) return { text };
  return {
    text: items
      .map(({ question, answer }) => `${question}\n${answer}`)
      .join("\n\n"),
    replies: items.map(({ question, answer }) => ({ question, answer })),
  };
}
