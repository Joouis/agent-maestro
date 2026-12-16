import type { AgentId } from "../types";

export interface QuestionReply {
  question: string;
  answer: string;
}

const open = "<send_user_message_question_reply>";
const close = "</send_user_message_question_reply>";

function hasText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isReply(item: unknown): item is QuestionReply {
  if (
    !item ||
    typeof item !== "object" ||
    !("question" in item) ||
    !hasText(item.question) ||
    !("answer" in item) ||
    !hasText(item.answer) ||
    !("questionItemId" in item) ||
    !hasText(item.questionItemId)
  )
    return false;

  const key: unknown = JSON.parse(item.questionItemId);
  return (
    Array.isArray(key) &&
    key.length === 3 &&
    key[0] === "request_user_input_async" &&
    hasText(key[1]) &&
    Number.isSafeInteger(key[2]) &&
    key[2] >= 0
  );
}

export function presentUserMessage(
  text: string,
  agentId?: AgentId,
): {
  text: string;
  replies?: QuestionReply[];
} {
  if (agentId !== "codex") return { text };
  const message = text.trim();
  if (!message.startsWith(open) || !message.endsWith(close)) return { text };

  // Never replace a partially readable record with just the entries we understood.
  try {
    const items: unknown = JSON.parse(
      message.slice(open.length, -close.length),
    );
    if (!Array.isArray(items) || !items.length || !items.every(isReply)) {
      return { text };
    }
    return {
      text: items
        .map(({ question, answer }) => `${question}\n${answer}`)
        .join("\n\n"),
      replies: items,
    };
  } catch {
    return { text };
  }
}
