import type { RecordedQuestion } from "./interactionSignals";

export const CODEX_QUESTION_REPLY_START = "<send_user_message_question_reply>";
export const CODEX_QUESTION_REPLY_END = "</send_user_message_question_reply>";
export const CODEX_QUESTION_REPLY_KIND = "request_user_input_async";

export interface CodexQuestionReplyEntry {
  questionItemId: string;
  callId: string;
  index: number;
  question: string;
  answer: string;
}

function hasNonEmptyText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function parseEntry(item: unknown): CodexQuestionReplyEntry | null {
  if (
    !item ||
    typeof item !== "object" ||
    !("question" in item) ||
    !hasNonEmptyText(item.question) ||
    !("answer" in item) ||
    !hasNonEmptyText(item.answer) ||
    !("questionItemId" in item) ||
    !hasNonEmptyText(item.questionItemId)
  ) {
    return null;
  }
  const key: unknown = JSON.parse(item.questionItemId);
  if (
    !Array.isArray(key) ||
    key.length !== 3 ||
    key[0] !== CODEX_QUESTION_REPLY_KIND ||
    !hasNonEmptyText(key[1]) ||
    !Number.isSafeInteger(key[2]) ||
    key[2] < 0
  ) {
    return null;
  }
  return {
    questionItemId: item.questionItemId,
    callId: key[1],
    index: key[2],
    question: item.question,
    answer: item.answer,
  };
}

/** Parse a complete Codex question-reply envelope. Returns undefined on any partial/invalid record. */
export function parseCodexQuestionReply(
  text: string,
): CodexQuestionReplyEntry[] | undefined {
  const message = text.trim();
  if (
    !message.startsWith(CODEX_QUESTION_REPLY_START) ||
    !message.endsWith(CODEX_QUESTION_REPLY_END)
  ) {
    return;
  }
  try {
    const items: unknown = JSON.parse(
      message.slice(
        CODEX_QUESTION_REPLY_START.length,
        -CODEX_QUESTION_REPLY_END.length,
      ),
    );
    if (!Array.isArray(items) || !items.length) {
      return;
    }
    const parsed: CodexQuestionReplyEntry[] = [];
    for (const item of items) {
      const entry = parseEntry(item);
      if (!entry) {
        return;
      }
      parsed.push(entry);
    }
    return parsed;
  } catch {
    return;
  }
}

/** The Desktop wire format uses the call id and question index, even for a single choice. */
export function codexQuestionReply(
  callId: string,
  questions: RecordedQuestion[],
  answers: string[],
): string {
  return codexQuestionReplies(
    questions.map(({ title }, index) => ({
      callId,
      index,
      question: title,
      answer: answers[index],
    })),
  );
}

export interface CodexQuestionAnswerItem {
  callId: string;
  index: number;
  question: string;
  answer: string;
}

/** Serialize one or more Codex async question answers into the native reply envelope. */
export function codexQuestionReplies(
  entries: readonly CodexQuestionAnswerItem[],
): string {
  const items = entries.map(({ callId, index, question, answer }) => ({
    questionItemId: JSON.stringify([CODEX_QUESTION_REPLY_KIND, callId, index]),
    question,
    answer,
  }));
  return [
    CODEX_QUESTION_REPLY_START,
    JSON.stringify(items).replace(/</g, "\\u003c").replace(/>/g, "\\u003e"),
    CODEX_QUESTION_REPLY_END,
  ].join("\n");
}

/** True when text uses the native Codex question-reply envelope (even if incomplete or malformed). */
export function isCodexQuestionReplyEnvelope(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.startsWith(CODEX_QUESTION_REPLY_START) &&
    trimmed.endsWith(CODEX_QUESTION_REPLY_END)
  );
}

/** Return the ordered unique call IDs referenced by a structured Codex question reply. */
export function codexQuestionReplyIds(text: string): string[] | undefined {
  const parsed = parseCodexQuestionReply(text);
  if (!parsed) {
    return;
  }
  // Reject leading/trailing whitespace so quoted or padded strings stay plain text.
  if (
    !text.startsWith(CODEX_QUESTION_REPLY_START) ||
    !text.endsWith(CODEX_QUESTION_REPLY_END)
  ) {
    return;
  }
  const ids: string[] = [];
  for (const item of parsed) {
    if (!ids.includes(item.callId)) {
      ids.push(item.callId);
    }
  }
  return ids.length ? ids : undefined;
}

/** Verify a structured reply against one or more native async question calls in order. */
export function matchesCodexQuestions(
  text: string,
  prompts: readonly { callId: string; questions: RecordedQuestion[] }[],
): boolean {
  if (
    !prompts.length ||
    !text.startsWith(CODEX_QUESTION_REPLY_START) ||
    !text.endsWith(CODEX_QUESTION_REPLY_END)
  ) {
    return false;
  }
  const parsed = parseCodexQuestionReply(text);
  if (!parsed) {
    return false;
  }
  const expected: CodexQuestionAnswerItem[] = [];
  let cursor = 0;
  for (const prompt of prompts) {
    for (let i = 0; i < prompt.questions.length; i++) {
      const entry = parsed[cursor++];
      if (
        !entry ||
        entry.callId !== prompt.callId ||
        entry.index !== i ||
        entry.question !== prompt.questions[i].title ||
        !entry.answer.trim()
      ) {
        return false;
      }
      expected.push({
        callId: prompt.callId,
        index: i,
        question: prompt.questions[i].title,
        answer: entry.answer,
      });
    }
  }
  if (cursor !== parsed.length) {
    return false;
  }
  return text === codexQuestionReplies(expected);
}

/**
 * Accept a complete reply to all unanswered async prompts in the turn, or to
 * the latest prompt alone (for backwards compatibility with single-card peers),
 * while rejecting stale earlier prompts.
 */
export function matchesCodexQuestionReply(
  text: string,
  prompts: readonly { callId: string; questions: RecordedQuestion[] }[],
): boolean {
  if (!prompts.length) {
    return false;
  }
  if (matchesCodexQuestions(text, prompts)) {
    return true;
  }
  return (
    prompts.length > 1 &&
    matchesCodexQuestions(text, [prompts[prompts.length - 1]])
  );
}
