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
  const items = questions.map(({ title }, i) => ({
    questionItemId: JSON.stringify([CODEX_QUESTION_REPLY_KIND, callId, i]),
    question: title,
    answer: answers[i],
  }));
  return [
    CODEX_QUESTION_REPLY_START,
    JSON.stringify(items).replace(/</g, "\\u003c").replace(/>/g, "\\u003e"),
    CODEX_QUESTION_REPLY_END,
  ].join("\n");
}

/** Only treat the native structured envelope as a card reply. Quoted examples remain ordinary text. */
export function codexQuestionReplyId(text: string): string | undefined {
  if (
    !text.startsWith(CODEX_QUESTION_REPLY_START) ||
    !text.endsWith(CODEX_QUESTION_REPLY_END)
  ) {
    return;
  }
  try {
    const items = JSON.parse(
      text.slice(
        CODEX_QUESTION_REPLY_START.length,
        -CODEX_QUESTION_REPLY_END.length,
      ),
    );
    const id = JSON.parse(items[0].questionItemId);
    if (
      Array.isArray(id) &&
      id[0] === CODEX_QUESTION_REPLY_KIND &&
      typeof id[1] === "string" &&
      id[1]
    ) {
      return id[1];
    }
  } catch {
    return;
  }
}

/** An active offer accepts only a complete answer to its exact native question. */
export function matchesCodexQuestion(
  text: string,
  id: string,
  questions: RecordedQuestion[],
): boolean {
  if (
    !text.startsWith(CODEX_QUESTION_REPLY_START) ||
    !text.endsWith(CODEX_QUESTION_REPLY_END)
  ) {
    return false;
  }
  try {
    const items: unknown = JSON.parse(
      text.slice(
        CODEX_QUESTION_REPLY_START.length,
        -CODEX_QUESTION_REPLY_END.length,
      ),
    );
    if (
      !Array.isArray(items) ||
      items.length !== questions.length ||
      !items.every(
        (item) => typeof item?.answer === "string" && item.answer.trim(),
      )
    ) {
      return false;
    }
    return (
      text ===
      codexQuestionReply(
        id,
        questions,
        items.map((item) => item.answer),
      )
    );
  } catch {
    return false;
  }
}
