import type { RecordedQuestion } from "./interactionSignals";

const start = "<send_user_message_question_reply>";
const end = "</send_user_message_question_reply>";

/** The Desktop wire format uses the call id and question index, even for a single choice. */
export function codexQuestionReply(
  callId: string,
  questions: RecordedQuestion[],
  answers: string[],
): string {
  const items = questions.map(({ title }, i) => ({
    questionItemId: JSON.stringify(["request_user_input_async", callId, i]),
    question: title,
    answer: answers[i],
  }));
  return [
    start,
    JSON.stringify(items).replace(/</g, "\\u003c").replace(/>/g, "\\u003e"),
    end,
  ].join("\n");
}

/** Only treat the native structured envelope as a card reply. Quoted examples remain ordinary text. */
export function codexQuestionReplyId(text: string): string | undefined {
  if (!text.startsWith(start) || !text.endsWith(end)) {
    return;
  }
  try {
    const items = JSON.parse(text.slice(start.length, -end.length));
    const id = JSON.parse(items[0].questionItemId);
    if (
      Array.isArray(id) &&
      id[0] === "request_user_input_async" &&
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
  if (!text.startsWith(start) || !text.endsWith(end)) {
    return false;
  }
  try {
    const items: unknown = JSON.parse(text.slice(start.length, -end.length));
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
