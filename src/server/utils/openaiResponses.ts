import crypto from "crypto";
import { SSEMessage } from "hono/streaming";
import {
  EasyInputMessage,
  FunctionTool,
  NamespaceTool,
  ResponseCustomToolCall,
  ResponseCustomToolCallOutput,
  ResponseFunctionToolCall,
  ResponseFunctionWebSearch,
  ResponseInput,
  ResponseInputContent,
  ResponseInputImage,
  ResponseInputItem,
  ResponseOutputMessage,
  ResponseOutputText,
  ResponseReasoningItem,
  ResponseToolSearchCall,
  ResponseUsage,
  Tool,
  ToolChoiceAllowed,
  ToolChoiceApplyPatch,
  ToolChoiceCustom,
  ToolChoiceFunction,
  ToolChoiceMcp,
  ToolChoiceOptions,
  ToolChoiceShell,
  ToolChoiceTypes,
} from "openai/resources/responses/responses";
import * as vscode from "vscode";

import { logger } from "../../utils/logger";
import { mimeForVscodeLm } from "./imageMime";
import {
  ChatCompletionsThoughtBuffer,
  EncryptedThinkingOriginApi,
  ThinkingPart,
  createModelMessage,
  getThinkingRuntime,
  hasEncryptedThinking,
  isSupportedEncryptedOriginApi,
  isThinkingPart,
  thinkingPartText,
} from "./languageModelThinking";
import { SSE_HEARTBEAT_INTERVAL_MS } from "./sseHeartbeat";
import {
  type ToolHistoryMessage,
  type ToolHistoryPart,
  toolHistoryToVSCode,
} from "./toolResultPairing";

/**
 * Import types from OpenAI SDK for Responses API
 */
export type ToolChoice =
  | ToolChoiceOptions
  | ToolChoiceAllowed
  | ToolChoiceTypes
  | ToolChoiceFunction
  | ToolChoiceMcp
  | ToolChoiceCustom
  | ToolChoiceApplyPatch
  | ToolChoiceShell;

/**
 * Output item types for Responses API (subset we generate)
 */
export type PlaintextResponseFunctionToolCall = ResponseFunctionToolCall & {
  encrypted_function_args?: string[];
};

export type OutputItem =
  | ResponseOutputMessage
  | PlaintextResponseFunctionToolCall
  | ResponseCustomToolCall
  | ResponseToolSearchCall
  | ResponseReasoningItem
  | ResponseFunctionWebSearch;

export type ResponsesModelPart =
  | vscode.LanguageModelTextPart
  | vscode.LanguageModelToolCallPart
  | ThinkingPart;

export class ResponsesReasoningError extends Error {
  readonly param = "input";
  constructor(
    message: string,
    readonly code: "reasoning_unavailable" | "invalid_reasoning",
  ) {
    super(message);
  }
}

export class ProviderReasoningError extends Error {
  readonly code = "invalid_provider_reasoning";
}

export class ResponsesToolSearchError extends Error {
  readonly code = "invalid_tool_search";
  constructor(
    message: string,
    readonly param: "input" | "tools",
  ) {
    super(message);
  }
}

export class ReasoningItems {
  private readonly seen = new Map<
    string,
    { encrypted: string; thoughtText: string }
  >();
  constructor(private readonly source: "input" | "provider") {}

  accept(id: string, encrypted: string, thoughtText = ""): boolean {
    const previous = this.seen.get(id);
    if (previous !== undefined) {
      if (
        previous.encrypted !== encrypted ||
        (previous.thoughtText !== "" &&
          thoughtText !== "" &&
          previous.thoughtText !== thoughtText)
      ) {
        logger.warn(
          "Rejecting Responses reasoning: conflicting state for duplicate ID",
        );
        const message = "Conflicting encrypted reasoning for the same ID";
        if (this.source === "provider") {
          throw new ProviderReasoningError(message);
        }
        throw new ResponsesReasoningError(message, "invalid_reasoning");
      }
      if (!previous.thoughtText && thoughtText) {
        previous.thoughtText = thoughtText;
      }
      return false;
    }
    this.seen.set(id, { encrypted, thoughtText });
    return true;
  }
}

const REASONING_STATE_PREFIX = "am_reasoning_v1:";
const REASONING_STATE_V2_PREFIX = "am_reasoning_v2:";

function decodeLengthFramedState(state: string): {
  id: string;
  encrypted: string;
} | null {
  const separator = state.indexOf(":");
  const lengthText = state.slice(0, separator);
  const idByteLength = Number(lengthText);
  if (
    separator > 0 &&
    Number.isSafeInteger(idByteLength) &&
    idByteLength > 0 &&
    String(idByteLength) === lengthText
  ) {
    const payload = state.slice(separator + 1);
    const idBytes = Buffer.from(payload, "utf8").subarray(0, idByteLength);
    const id = idBytes.toString("utf8");
    // Check UTF-8 boundaries, then slice the original string to leave ciphertext untouched.
    if (
      idBytes.length === idByteLength &&
      Buffer.byteLength(id, "utf8") === idByteLength &&
      payload.startsWith(id) &&
      id.length < payload.length
    ) {
      return { id, encrypted: payload.slice(id.length) };
    }
  }
  return null;
}

function decodeReasoningState(item: Record<string, unknown>): {
  id: string;
  encrypted: string;
  originApi: EncryptedThinkingOriginApi;
} {
  const encrypted = item.encrypted_content as string;
  if (encrypted.startsWith(REASONING_STATE_V2_PREFIX)) {
    const remainder = encrypted.slice(REASONING_STATE_V2_PREFIX.length);
    const originSeparator = remainder.indexOf(":");
    const originApi = remainder.slice(0, originSeparator);
    if (originSeparator > 0 && isSupportedEncryptedOriginApi(originApi)) {
      const decoded = decodeLengthFramedState(
        remainder.slice(originSeparator + 1),
      );
      if (decoded) {
        return { ...decoded, originApi };
      }
    }
    logger.warn("Rejecting Responses reasoning: malformed opaque replay state");
    throw new ResponsesReasoningError(
      "Invalid AM reasoning replay state",
      "invalid_reasoning",
    );
  }
  if (!encrypted.startsWith(REASONING_STATE_PREFIX)) {
    if (typeof item.id === "string" && item.id) {
      return { id: item.id, encrypted, originApi: "responses" };
    }
    logger.warn(
      "Rejecting Responses reasoning: provider ID missing from raw state",
    );
    throw new ResponsesReasoningError(
      "Encrypted reasoning without its provider ID must use AM's opaque replay state",
      "invalid_reasoning",
    );
  }
  const decoded = decodeLengthFramedState(
    encrypted.slice(REASONING_STATE_PREFIX.length),
  );
  if (decoded) {
    return { ...decoded, originApi: "responses" };
  }
  logger.warn("Rejecting Responses reasoning: malformed opaque replay state");
  throw new ResponsesReasoningError(
    "Invalid AM reasoning replay state",
    "invalid_reasoning",
  );
}

function extractReasoningContentText(content: unknown): string {
  if (content === undefined || content === null) {
    return "";
  }
  if (!Array.isArray(content)) {
    logger.warn("Rejecting Responses reasoning: invalid content array");
    throw new ResponsesReasoningError(
      "Reasoning content must be an array when provided",
      "invalid_reasoning",
    );
  }
  let text = "";
  for (const entry of content) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      logger.warn("Rejecting Responses reasoning: malformed content entry");
      throw new ResponsesReasoningError(
        'Reasoning content entries must be objects of type "reasoning_text" with string text',
        "invalid_reasoning",
      );
    }
    const typed = entry as { type?: unknown; text?: unknown };
    if (typed.type !== "reasoning_text" || typeof typed.text !== "string") {
      logger.warn("Rejecting Responses reasoning: malformed content entry");
      throw new ResponsesReasoningError(
        'Reasoning content entries must be objects of type "reasoning_text" with string text',
        "invalid_reasoning",
      );
    }
    text += typed.text;
  }
  return text;
}

export function restoreReasoningPart(
  item: ResponseReasoningItem,
  runtime: ReturnType<typeof getThinkingRuntime>,
  originApi: EncryptedThinkingOriginApi = "responses",
  thoughtText = "",
): ThinkingPart {
  if (!runtime) {
    logger.warn(
      "Rejecting Responses reasoning: host cannot replay encrypted state",
    );
    throw new ResponsesReasoningError(
      "This VS Code host does not expose the thinking runtime needed to replay encrypted reasoning. Try updating VS Code and GitHub Copilot, or start a new session without this reasoning history. Verified combination: VS Code 1.142.0 / Copilot 0.70.0; availability in other versions is not guaranteed.",
      "reasoning_unavailable",
    );
  }
  const effectiveText = originApi === "chatCompletions" ? thoughtText : "";
  const part = new runtime.Thinking(effectiveText, item.id, {
    encrypted_content: item.encrypted_content,
    vscode_thinking_origin_api: originApi,
  });
  if (
    !hasEncryptedThinking(part) ||
    part.id !== item.id ||
    thinkingPartText(part) !== effectiveText ||
    part.metadata.encrypted_content !== item.encrypted_content ||
    part.metadata.vscode_thinking_origin_api !== originApi
  ) {
    logger.warn(
      "Rejecting Responses reasoning: host cannot preserve encrypted state metadata",
    );
    throw new ResponsesReasoningError(
      "This VS Code host cannot preserve encrypted reasoning state. Try updating VS Code and GitHub Copilot, or start a new session without this reasoning history.",
      "reasoning_unavailable",
    );
  }
  return part;
}

export const thinkingToResponseReasoning = (
  part: ThinkingPart,
  chatCompletionsThoughtText?: string,
): (ResponseReasoningItem & { encrypted_content: string }) | undefined => {
  if (!hasEncryptedThinking(part)) {
    return undefined;
  }
  const idBytes = Buffer.from(part.id, "utf8");
  if (idBytes.toString("utf8") !== part.id) {
    logger.warn("Rejecting Responses reasoning: invalid provider ID encoding");
    throw new ProviderReasoningError("Invalid provider reasoning ID encoding");
  }
  const encrypted = part.metadata.encrypted_content;
  const originApi = part.metadata.vscode_thinking_origin_api;
  const thoughtText =
    originApi === "chatCompletions"
      ? (chatCompletionsThoughtText ?? thinkingPartText(part))
      : "";
  // Keep Responses-origin envelopes in v1 for backwards compatibility; use v2
  // with explicit originApi for chatCompletions (e.g. Gemini thoughtSignature).
  const prefix =
    originApi === "responses"
      ? REASONING_STATE_PREFIX
      : `${REASONING_STATE_V2_PREFIX}${originApi}:`;
  return {
    type: "reasoning",
    id: part.id,
    // Codex can drop item IDs on replay. Length framing preserves the provider's
    // ID without re-encoding the ciphertext or adding server-side storage.
    encrypted_content: prefix + idBytes.length + ":" + part.id + encrypted,
    summary: [],
    ...(thoughtText
      ? { content: [{ type: "reasoning_text" as const, text: thoughtText }] }
      : {}),
  };
};

const isToolCallOutputItem = (item: OutputItem): boolean =>
  item.type === "function_call" ||
  item.type === "custom_tool_call" ||
  item.type === "tool_search_call" ||
  item.type === "web_search_call";

export const assignMessagePhases = (output: OutputItem[]): OutputItem[] => {
  let lastMessageIndex = -1;
  let lastToolCallIndex = -1;
  for (let index = 0; index < output.length; index++) {
    const item = output[index];
    if (item.type === "message") {
      lastMessageIndex = index;
    } else if (isToolCallOutputItem(item)) {
      lastToolCallIndex = index;
    }
  }
  for (let index = 0; index < output.length; index++) {
    const item = output[index];
    if (item.type !== "message") {
      continue;
    }
    item.phase =
      index === lastMessageIndex && index > lastToolCallIndex
        ? "final_answer"
        : "commentary";
  }
  return output;
};

export const buildResponseOutputFromParts = (
  parts: readonly ResponsesModelPart[],
  toolMap: ToolMap,
): OutputItem[] => {
  const output: OutputItem[] = [];
  const reasoning = new ReasoningItems("provider");
  let text = "";
  let fallbackWhitespace = "";
  const chatCompletionsThoughts = new ChatCompletionsThoughtBuffer();
  const flushText = (dropWhitespaceOnly: boolean) => {
    if (!text) {
      return;
    }
    if (dropWhitespaceOnly && !text.trim()) {
      if (!fallbackWhitespace) {
        fallbackWhitespace = text;
      }
      text = "";
      return;
    }
    output.push(...buildResponseOutput(text, [], toolMap));
    text = "";
    fallbackWhitespace = "";
  };
  for (const part of parts) {
    if (part instanceof vscode.LanguageModelTextPart) {
      text += part.value;
    } else if (isThinkingPart(part)) {
      flushText(true);
      if (!hasEncryptedThinking(part)) {
        chatCompletionsThoughts.pushUnencrypted(part);
        continue;
      }
      const thoughtText = chatCompletionsThoughts.consumeFor(part);
      const item = thinkingToResponseReasoning(part, thoughtText);
      if (
        item &&
        reasoning.accept(item.id, item.encrypted_content, thoughtText)
      ) {
        output.push(item);
      }
    } else {
      flushText(true);
      output.push(
        ...buildResponseOutput(
          "",
          [{ callId: part.callId, name: part.name, input: part.input }],
          toolMap,
        ),
      );
    }
  }
  flushText(output.length > 0);
  if (output.length === 0 && fallbackWhitespace) {
    output.push(...buildResponseOutput(fallbackWhitespace, [], toolMap));
  }
  return assignMessagePhases(output);
};

export const writeReasoningOutputItem = async (
  writeSSE: ResponseSSEWriter,
  item: ResponseReasoningItem,
  outputIndex: number,
  sequenceNumberRef: { value: number },
): Promise<void> => {
  const contentParts = item.content ?? [];
  await writeSSE({
    event: "response.output_item.added",
    data: JSON.stringify({
      type: "response.output_item.added",
      output_index: outputIndex,
      item: contentParts.length > 0 ? { ...item, content: [] } : item,
      sequence_number: sequenceNumberRef.value++,
    }),
  });
  for (const [contentIndex, part] of contentParts.entries()) {
    await writeSSE({
      event: "response.content_part.added",
      data: JSON.stringify({
        type: "response.content_part.added",
        item_id: item.id,
        output_index: outputIndex,
        content_index: contentIndex,
        part: { type: "reasoning_text", text: "" },
        sequence_number: sequenceNumberRef.value++,
      }),
    });
    await writeSSE({
      event: "response.reasoning_text.delta",
      data: JSON.stringify({
        type: "response.reasoning_text.delta",
        item_id: item.id,
        output_index: outputIndex,
        content_index: contentIndex,
        delta: part.text,
        sequence_number: sequenceNumberRef.value++,
      }),
    });
    await writeSSE({
      event: "response.reasoning_text.done",
      data: JSON.stringify({
        type: "response.reasoning_text.done",
        item_id: item.id,
        output_index: outputIndex,
        content_index: contentIndex,
        text: part.text,
        sequence_number: sequenceNumberRef.value++,
      }),
    });
    await writeSSE({
      event: "response.content_part.done",
      data: JSON.stringify({
        type: "response.content_part.done",
        item_id: item.id,
        output_index: outputIndex,
        content_index: contentIndex,
        part: { type: "reasoning_text", text: part.text },
        sequence_number: sequenceNumberRef.value++,
      }),
    });
  }
  await writeSSE({
    event: "response.output_item.done",
    data: JSON.stringify({
      type: "response.output_item.done",
      output_index: outputIndex,
      item,
      sequence_number: sequenceNumberRef.value++,
    }),
  });
};

export type OpenAIResponsesStatus =
  "completed" | "failed" | "in_progress" | "incomplete";

export interface OpenAIResponsesEnvelope {
  background: false;
  completed_at: number | null;
  created_at: number;
  error: { code: string; message: string } | null;
  id: string;
  incomplete_details: { reason: "max_output_tokens" } | null;
  metadata: unknown;
  model: string;
  object: "response";
  output: OutputItem[];
  parallel_tool_calls: boolean;
  reasoning: { effort: "none"; summary: null };
  status: OpenAIResponsesStatus;
  tool_choice: unknown;
  tools: unknown[];
  usage: ResponseUsage | null;
}

export interface BuildOpenAIResponsesEnvelopeOptions {
  completedAt: number | null;
  createdAt: number;
  error?: { code: string; message: string } | null;
  id: string;
  metadata: unknown;
  model: string;
  output: OutputItem[];
  parallelToolCalls?: boolean | null;
  status: OpenAIResponsesStatus;
  toolChoice?: unknown;
  tools: unknown[];
  usage: ResponseUsage | null;
}

export const buildOpenAIResponsesEnvelope = ({
  completedAt,
  createdAt,
  error = null,
  id,
  metadata,
  model,
  output,
  parallelToolCalls,
  status,
  toolChoice,
  tools,
  usage,
}: BuildOpenAIResponsesEnvelopeOptions): OpenAIResponsesEnvelope => ({
  id,
  object: "response",
  status,
  created_at: createdAt,
  completed_at: completedAt,
  background: false,
  model,
  output,
  error,
  incomplete_details:
    status === "incomplete" ? { reason: "max_output_tokens" } : null,
  metadata,
  parallel_tool_calls: parallelToolCalls ?? true,
  reasoning: { effort: "none", summary: null },
  tool_choice: toolChoice ?? "auto",
  tools,
  usage,
});

// Deferred data can resolve out of order before Hono queues complete frames.
export type ResponseSSEWriter = (
  message: Omit<SSEMessage, "data"> & { data: string },
) => Promise<void>;

export async function withOpenAIResponsesHeartbeat<T>(
  writeSSE: ResponseSSEWriter,
  sequenceNumberRef: { value: number },
  operation: (writeSSE: ResponseSSEWriter) => Promise<T>,
  intervalMs: number = SSE_HEARTBEAT_INTERVAL_MS,
): Promise<T> {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new RangeError("SSE heartbeat interval must be greater than zero");
  }

  let lastWrite = performance.now();
  const trackedWrite: ResponseSSEWriter = async (message) => {
    await writeSSE(message);
    lastWrite = performance.now();
  };
  const pendingResult = operation(trackedWrite).then((value) => ({ value }));

  while (true) {
    let timeout: NodeJS.Timeout | undefined;
    try {
      const outcome = await Promise.race([
        pendingResult,
        new Promise<undefined>((resolve) => {
          timeout = setTimeout(
            () => resolve(undefined),
            Math.max(1, intervalMs - (performance.now() - lastWrite)),
          );
          timeout.unref();
        }),
      ]);
      if (outcome) {
        return outcome.value;
      }
      if (performance.now() - lastWrite < intervalMs) {
        continue;
      }

      // Codex needs a parsed event; lifecycle events replace SDK response state.
      await trackedWrite({
        event: "keepalive",
        data: JSON.stringify({
          type: "keepalive",
          sequence_number: sequenceNumberRef.value++,
        }),
      });
    } finally {
      clearTimeout(timeout);
    }
  }
}

export const openMessageOutputItem = async (
  writeSSE: ResponseSSEWriter,
  messageId: string,
  outputIndex: number,
  contentIndex: number,
  sequenceNumberRef: { value: number },
): Promise<void> => {
  await writeSSE({
    event: "response.output_item.added",
    data: JSON.stringify({
      type: "response.output_item.added",
      output_index: outputIndex,
      item: {
        type: "message",
        id: messageId,
        role: "assistant",
        content: [],
        status: "in_progress",
      },
      sequence_number: sequenceNumberRef.value++,
    }),
  });
  await writeSSE({
    event: "response.content_part.added",
    data: JSON.stringify({
      type: "response.content_part.added",
      item_id: messageId,
      output_index: outputIndex,
      content_index: contentIndex,
      part: { type: "output_text", text: "", annotations: [] },
      sequence_number: sequenceNumberRef.value++,
    }),
  });
};

export const writeMessageOutputTextDelta = async (
  writeSSE: ResponseSSEWriter,
  messageId: string,
  outputIndex: number,
  contentIndex: number,
  delta: string,
  sequenceNumberRef: { value: number },
): Promise<void> => {
  await writeSSE({
    event: "response.output_text.delta",
    data: JSON.stringify({
      type: "response.output_text.delta",
      item_id: messageId,
      output_index: outputIndex,
      content_index: contentIndex,
      delta,
      sequence_number: sequenceNumberRef.value++,
    }),
  });
};

/**
 * Generate random string for IDs using crypto
 */
const randomString = (length: number): string => {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.randomBytes(length);
  let result = "";
  for (let i = 0; i < length; i++) {
    result += chars.charAt(bytes[i] % chars.length);
  }
  return result;
};

/**
 * Generate unique response ID
 */
export const generateResponseId = (): string =>
  `resp_AM-${Date.now()}-${randomString(8)}`;

/**
 * Generate unique message ID
 */
export const generateMessageId = (): string => `msg_AM-${randomString(12)}`;

/**
 * Generate unique function call ID
 */
export const generateFunctionCallId = (): string => `fc_AM-${randomString(12)}`;

/**
 * Generate unique custom tool call ID
 */
export const generateCustomToolCallId = (): string =>
  `ctc_AM-${randomString(12)}`;

export const generateWebSearchCallId = (): string =>
  `ws_AM-${randomString(12)}`;

/**
 * Get current Unix timestamp in seconds
 */
export const getCurrentTimestamp = (): number => Math.floor(Date.now() / 1000);

/**
 * Helper for closing a message output item in streaming responses
 */
export const closeMessageOutputItem = async (
  writeSSE: ResponseSSEWriter,
  messageId: string,
  outputIndex: number,
  contentIndex: number,
  accumulatedText: string,
  sequenceNumberRef?: { value: number },
  options: {
    annotations?: ResponseOutputText["annotations"];
    status?: ResponseOutputMessage["status"];
    phase?: ResponseOutputMessage["phase"];
  } = {},
): Promise<OutputItem> => {
  const nextSeq = () =>
    sequenceNumberRef ? sequenceNumberRef.value++ : undefined;
  const annotations = options.annotations ?? [];
  const status = options.status ?? "completed";

  for (const [annotationIndex, annotation] of annotations.entries()) {
    await writeSSE({
      event: "response.output_text.annotation.added",
      data: JSON.stringify({
        type: "response.output_text.annotation.added",
        item_id: messageId,
        output_index: outputIndex,
        content_index: contentIndex,
        annotation_index: annotationIndex,
        annotation,
        sequence_number: nextSeq(),
      }),
    });
  }

  await writeSSE({
    event: "response.output_text.done",
    data: JSON.stringify({
      type: "response.output_text.done",
      item_id: messageId,
      output_index: outputIndex,
      content_index: contentIndex,
      text: accumulatedText,
      sequence_number: nextSeq(),
    }),
  });

  await writeSSE({
    event: "response.content_part.done",
    data: JSON.stringify({
      type: "response.content_part.done",
      item_id: messageId,
      output_index: outputIndex,
      content_index: contentIndex,
      part: {
        type: "output_text",
        text: accumulatedText,
        annotations,
      },
      sequence_number: nextSeq(),
    }),
  });

  const outputItem: OutputItem = {
    type: "message",
    id: messageId,
    role: "assistant",
    content: [
      {
        type: "output_text",
        text: accumulatedText,
        annotations,
      },
    ],
    status,
    ...(options.phase ? { phase: options.phase } : {}),
  };

  await writeSSE({
    event: "response.output_item.done",
    data: JSON.stringify({
      type: "response.output_item.done",
      output_index: outputIndex,
      item: outputItem,
      sequence_number: nextSeq(),
    }),
  });

  return outputItem;
};

export const writeCustomToolCallOutputItem = async (
  writeSSE: ResponseSSEWriter,
  item: ResponseCustomToolCall,
  outputIndex: number,
  sequenceNumberRef: { value: number },
): Promise<void> => {
  await writeSSE({
    event: "response.output_item.added",
    data: JSON.stringify({
      type: "response.output_item.added",
      output_index: outputIndex,
      item: { ...item, input: "" },
      sequence_number: sequenceNumberRef.value++,
    }),
  });
  await writeSSE({
    event: "response.custom_tool_call_input.delta",
    data: JSON.stringify({
      type: "response.custom_tool_call_input.delta",
      item_id: item.id,
      output_index: outputIndex,
      delta: item.input,
      sequence_number: sequenceNumberRef.value++,
    }),
  });
  await writeSSE({
    event: "response.custom_tool_call_input.done",
    data: JSON.stringify({
      type: "response.custom_tool_call_input.done",
      item_id: item.id,
      output_index: outputIndex,
      input: item.input,
      sequence_number: sequenceNumberRef.value++,
    }),
  });
  await writeSSE({
    event: "response.output_item.done",
    data: JSON.stringify({
      type: "response.output_item.done",
      output_index: outputIndex,
      item,
      sequence_number: sequenceNumberRef.value++,
    }),
  });
};

export const writeToolSearchCallOutputItem = async (
  writeSSE: ResponseSSEWriter,
  item: ResponseToolSearchCall,
  outputIndex: number,
  sequenceNumberRef: { value: number },
): Promise<void> => {
  for (const phase of ["added", "done"] as const) {
    const type = `response.output_item.${phase}`;
    await writeSSE({
      event: type,
      data: JSON.stringify({
        type,
        output_index: outputIndex,
        item: phase === "added" ? { ...item, status: "in_progress" } : item,
        sequence_number: sequenceNumberRef.value++,
      }),
    });
  }
};

export const writeFunctionToolCallOutputItem = async (
  writeSSE: ResponseSSEWriter,
  item: PlaintextResponseFunctionToolCall,
  outputIndex: number,
  sequenceNumberRef: { value: number },
): Promise<void> => {
  await writeSSE({
    event: "response.output_item.added",
    data: JSON.stringify({
      type: "response.output_item.added",
      output_index: outputIndex,
      item: { ...item, arguments: "", status: "in_progress" },
      sequence_number: sequenceNumberRef.value++,
    }),
  });
  await writeSSE({
    event: "response.function_call_arguments.delta",
    data: JSON.stringify({
      type: "response.function_call_arguments.delta",
      item_id: item.id,
      output_index: outputIndex,
      delta: item.arguments,
      sequence_number: sequenceNumberRef.value++,
    }),
  });
  await writeSSE({
    event: "response.function_call_arguments.done",
    data: JSON.stringify({
      type: "response.function_call_arguments.done",
      item_id: item.id,
      output_index: outputIndex,
      arguments: item.arguments,
      sequence_number: sequenceNumberRef.value++,
    }),
  });
  await writeSSE({
    event: "response.output_item.done",
    data: JSON.stringify({
      type: "response.output_item.done",
      output_index: outputIndex,
      item,
      sequence_number: sequenceNumberRef.value++,
    }),
  });
};

/**
 * Convert input_image content to VSCode DataPart or TextPart
 */
const convertInputImageToVSCodePart = (
  content: ResponseInputImage,
): vscode.LanguageModelTextPart | vscode.LanguageModelDataPart => {
  if (content.image_url) {
    // Parse data URI: data:image/png;base64,<data>
    const match = content.image_url.match(
      /^data:(image\/[\w+.-]+);base64,(.+)$/,
    );
    if (match) {
      const mimeType = match[1];
      const base64Data = match[2];
      const bytes = Buffer.from(base64Data, "base64");
      return new vscode.LanguageModelDataPart(
        bytes,
        mimeForVscodeLm(bytes, mimeType),
      );
    }
  }
  // URL-based images or file_id are not directly supported by VS Code LM.
  logger.warn("input_image not fully supported, serializing as JSON");
  return new vscode.LanguageModelTextPart(JSON.stringify(content));
};

/**
 * Convert a single input content part to VSCode part
 */
export const convertInputContentToVSCodePart = (
  content: ResponseInputContent | ResponseOutputText,
): vscode.LanguageModelTextPart | vscode.LanguageModelDataPart => {
  // Encrypted reasoning belongs to top-level reasoning items, not message
  // text content. Never put ciphertext into the model's ordinary prompt.
  // TODO: Remove this legacy guard once clients no longer send encrypted_content
  // as a message content part.
  if ((content as { type?: string }).type === "encrypted_content") {
    logger.debug("Dropping encrypted_content part (not usable by VSCode LM)");
    return new vscode.LanguageModelTextPart("");
  }
  switch (content.type) {
    case "input_text":
      return new vscode.LanguageModelTextPart(content.text ?? "");
    case "output_text":
      // Accept output_text for compatibility with persisted response content.
      return new vscode.LanguageModelTextPart(content.text ?? "");
    case "input_image":
      return convertInputImageToVSCodePart(content);
    case "input_file":
      logger.warn("input_file not supported, serializing as JSON");
      return new vscode.LanguageModelTextPart(JSON.stringify(content));
    default:
      logger.warn(
        `Unknown content type "${(content as any).type}", serializing as JSON`,
      );
      return new vscode.LanguageModelTextPart(JSON.stringify(content));
  }
};

/**
 * Convert function/custom tool output without flattening image parts into
 * base64 text. Codex's view_image tool returns an array containing
 * input_text/input_image items; JSON.stringify would make the VS Code LM count
 * the image data URI as ordinary prompt text and can immediately exceed its
 * message token limit.
 */
const convertToolOutputToVSCodeParts = (
  output: unknown,
): (vscode.LanguageModelTextPart | vscode.LanguageModelDataPart)[] => {
  if (typeof output === "string") {
    return [new vscode.LanguageModelTextPart(output)];
  }

  if (!Array.isArray(output)) {
    return [new vscode.LanguageModelTextPart(JSON.stringify(output) ?? "")];
  }

  return output.map((part) => {
    if (isConvertibleToolOutputPart(part)) {
      return convertInputContentToVSCodePart(part);
    }
    return new vscode.LanguageModelTextPart(JSON.stringify(part) ?? "");
  });
};

const isConvertibleToolOutputPart = (
  part: unknown,
): part is ResponseInputContent | ResponseOutputText => {
  if (!part || typeof part !== "object") {
    return false;
  }

  const content = part as Record<string, unknown>;
  switch (content.type) {
    case "input_text":
    case "output_text":
      return typeof content.text === "string";
    case "input_image":
      return (
        (content.image_url === null ||
          content.image_url === undefined ||
          typeof content.image_url === "string") &&
        (content.file_id === null ||
          content.file_id === undefined ||
          typeof content.file_id === "string")
      );
    case "input_file":
      return (
        (content.file_data === undefined ||
          typeof content.file_data === "string") &&
        (content.file_id === null ||
          content.file_id === undefined ||
          typeof content.file_id === "string") &&
        (content.file_url === undefined ||
          typeof content.file_url === "string") &&
        (content.filename === undefined || typeof content.filename === "string")
      );
    default:
      return false;
  }
};

/**
 * Check if item is an EasyInputMessage (shorthand format)
 */
const isEasyInputMessage = (item: unknown): item is EasyInputMessage => {
  return (
    typeof item === "object" &&
    item !== null &&
    "role" in item &&
    "content" in item &&
    (!("type" in item) || (item as Record<string, unknown>).type === "message")
  );
};

/**
 * Convert EasyInputMessage to VSCode LM message
 */
const convertEasyInputMessage = (
  msg: EasyInputMessage,
): vscode.LanguageModelChatMessage => {
  if (typeof msg.content === "string") {
    switch (msg.role) {
      case "user":
        return vscode.LanguageModelChatMessage.User(msg.content);
      case "assistant":
        return vscode.LanguageModelChatMessage.Assistant(msg.content);
      case "system":
      case "developer":
        return vscode.LanguageModelChatMessage.User(msg.content);
      default:
        return vscode.LanguageModelChatMessage.User(msg.content);
    }
  }

  const parts = msg.content.map(convertInputContentToVSCodePart);
  switch (msg.role) {
    case "user":
      return vscode.LanguageModelChatMessage.User(parts);
    case "assistant":
      return vscode.LanguageModelChatMessage.Assistant(parts);
    case "system":
    case "developer":
      return vscode.LanguageModelChatMessage.User(parts);
    default:
      return vscode.LanguageModelChatMessage.User(parts);
  }
};

/**
 * Convert ResponseInputItem.Message to VSCode LM message
 */
const convertInputMessage = (
  msg: ResponseInputItem.Message,
): vscode.LanguageModelChatMessage => {
  const parts = msg.content.map(convertInputContentToVSCodePart);
  switch (msg.role) {
    case "user":
      return vscode.LanguageModelChatMessage.User(parts);
    case "system":
    case "developer":
      return vscode.LanguageModelChatMessage.User(parts);
    default:
      return vscode.LanguageModelChatMessage.User(parts);
  }
};

/**
 * Convert a single input item to VSCode LM message
 */
export const convertResponsesItemToVSCode = (
  item: ResponseInputItem,
): vscode.LanguageModelChatMessage | null => {
  if (!item || typeof item !== "object") {
    return null;
  }

  const typedItem = item as unknown as Record<string, unknown>;

  if (typedItem.type === "reasoning") {
    if (
      typedItem.encrypted_content === undefined ||
      typedItem.encrypted_content === null
    ) {
      logger.debug("Skipping Responses reasoning: summary-only item");
      return null;
    }
    if (
      (typedItem.id !== undefined &&
        (typeof typedItem.id !== "string" || !typedItem.id)) ||
      typeof typedItem.encrypted_content !== "string" ||
      !typedItem.encrypted_content
    ) {
      logger.warn(
        "Rejecting Responses reasoning: invalid ID or encrypted state",
      );
      throw new ResponsesReasoningError(
        "Reasoning requires encrypted_content and a valid ID when provided",
        "invalid_reasoning",
      );
    }
    const { id, encrypted, originApi } = decodeReasoningState(typedItem);
    const extractedThoughtText = extractReasoningContentText(typedItem.content);
    const thoughtText =
      originApi === "chatCompletions" ? extractedThoughtText : "";
    return createModelMessage(vscode.LanguageModelChatMessageRole.Assistant, [
      restoreReasoningPart(
        {
          type: "reasoning",
          id,
          encrypted_content: encrypted,
          summary: [],
        },
        getThinkingRuntime(),
        originApi,
        thoughtText,
      ),
    ]);
  }

  if (item.type === "tool_search_call") {
    if (
      (item.execution !== undefined &&
        item.execution !== null &&
        item.execution !== "client") ||
      typeof item.call_id !== "string" ||
      !item.call_id ||
      !item.arguments ||
      typeof item.arguments !== "object" ||
      Array.isArray(item.arguments)
    ) {
      throw new ResponsesToolSearchError(
        "Client tool search history requires a call_id and object arguments.",
        "input",
      );
    }
    return vscode.LanguageModelChatMessage.Assistant([
      new vscode.LanguageModelToolCallPart(
        item.call_id,
        CLIENT_TOOL_SEARCH_LM_NAME,
        item.arguments,
      ),
    ]);
  }

  if (item.type === "tool_search_output") {
    if (
      (item.execution !== undefined &&
        item.execution !== null &&
        item.execution !== "client") ||
      typeof item.call_id !== "string" ||
      !item.call_id ||
      !Array.isArray(item.tools)
    ) {
      throw new ResponsesToolSearchError(
        "Client tool search output requires a call_id and a tools array.",
        "input",
      );
    }
    // Only names (and custom formats) are replayed: the full schemas are
    // already sent as tool declarations, so repeating them here doubles input.
    // Names use the declared LM tool name so the model sees one spelling.
    type DiscoveredToolSummary = string | { name: string; format: unknown };
    type DiscoveredTool = {
      type?: string;
      name?: string;
      format?: unknown;
      tools?: DiscoveredTool[];
    };
    const summarize = (
      tool: DiscoveredTool,
      name: string,
    ): DiscoveredToolSummary =>
      tool.type === "custom" && tool.format
        ? { name, format: tool.format }
        : name;
    const discoveredTools = (
      item.tools as unknown[]
    ).flatMap<DiscoveredToolSummary>((entry) => {
      if (!entry || typeof entry !== "object") {
        return [];
      }
      const tool = entry as DiscoveredTool;
      if (tool.type === "namespace") {
        const namespace = tool.name;
        if (!namespace || !Array.isArray(tool.tools)) {
          return [];
        }
        return tool.tools.flatMap((member) =>
          member?.name
            ? [summarize(member, encodeNamespacedName(namespace, member.name))]
            : [],
        );
      }
      return tool.name ? [summarize(tool, tool.name)] : [];
    });
    return vscode.LanguageModelChatMessage.User([
      new vscode.LanguageModelToolResultPart(item.call_id, [
        new vscode.LanguageModelTextPart(
          JSON.stringify({ discovered_tools: discoveredTools }),
        ),
      ]),
    ]);
  }

  // Handle function_call (ResponseFunctionToolCall)
  if (typedItem.type === "function_call") {
    const fc = item as ResponseFunctionToolCall;
    let input = {};
    try {
      input = JSON.parse(fc.arguments);
    } catch (e) {
      logger.warn("Failed to parse function_call arguments:", e);
    }
    // Namespaced tools are registered under an encoded name; re-encode so the
    // replayed call matches a tool the model can still see (see toolMap).
    const name = fc.namespace
      ? encodeNamespacedName(fc.namespace, fc.name)
      : fc.name;
    return vscode.LanguageModelChatMessage.Assistant([
      new vscode.LanguageModelToolCallPart(fc.call_id, name, input),
    ]);
  }

  // Handle function_call_output
  if (typedItem.type === "function_call_output") {
    const fco = item as ResponseInputItem.FunctionCallOutput;
    return vscode.LanguageModelChatMessage.User([
      new vscode.LanguageModelToolResultPart(
        fco.call_id ?? "",
        convertToolOutputToVSCodeParts(fco.output),
      ),
    ]);
  }

  // Handle custom_tool_call (assistant call to a `custom` tool). Its `input`
  // is a raw string, not JSON. VSCode's tool call part requires an object
  // input, so wrap it; downstream consumers read the raw string back out.
  if (typedItem.type === "custom_tool_call") {
    const ctc = item as unknown as ResponseCustomToolCall;
    const name = ctc.namespace
      ? encodeNamespacedName(ctc.namespace, ctc.name)
      : ctc.name;
    return vscode.LanguageModelChatMessage.Assistant([
      new vscode.LanguageModelToolCallPart(ctc.call_id, name, {
        input: ctc.input,
      }),
    ]);
  }

  // Handle custom_tool_call_output (result of a `custom` tool execution).
  if (typedItem.type === "custom_tool_call_output") {
    const ctco = item as unknown as ResponseCustomToolCallOutput;
    return vscode.LanguageModelChatMessage.User([
      new vscode.LanguageModelToolResultPart(
        ctco.call_id,
        convertToolOutputToVSCodeParts(ctco.output),
      ),
    ]);
  }

  // Handle additional_tools (tools injected mid-conversation).
  // These carry no message content; their tools are merged separately via
  // extractAdditionalTools, so there is nothing to convert into a message.
  if (typedItem.type === "additional_tools") {
    return null;
  }

  if (typedItem.type === "web_search_call") {
    logger.debug(
      "Skipping hosted-search item: replay uses its final message and synthesis reasoning",
    );
    return null;
  }

  // Handle agent_message (Codex sub-agent/collaboration inter-agent message).
  // Not part of the OpenAI SDK; its `content` is an array of input_* parts.
  // Surface it as a User message so the model sees the exchanged text, tagging
  // the author/recipient so provenance survives the flattening.
  if (typedItem.type === "agent_message") {
    const am = item as unknown as {
      author?: string;
      recipient?: string;
      content?: ResponseInputContent[];
    };
    const parts = (am.content ?? []).map(convertInputContentToVSCodePart);
    const header = `[agent_message${am.author ? ` from ${am.author}` : ""}${
      am.recipient ? ` to ${am.recipient}` : ""
    }]`;
    return vscode.LanguageModelChatMessage.User([
      new vscode.LanguageModelTextPart(header),
      ...parts,
    ]);
  }

  // Handle item_reference (not supported)
  if (typedItem.type === "item_reference") {
    logger.warn(
      "item_reference is not supported without previous_response_id, skipping",
    );
    return null;
  }

  // Handle EasyInputMessage (has role and content, type is optional or "message")
  if (isEasyInputMessage(item)) {
    return convertEasyInputMessage(item as EasyInputMessage);
  }

  // Handle full InputMessage (ResponseInputItem.Message)
  if (typedItem.type === "message" && "content" in typedItem) {
    return convertInputMessage(item as unknown as ResponseInputItem.Message);
  }

  logger.warn("Unknown input item type, skipping:", typedItem.type);
  return null;
};

const responseItemToHistory = (
  item: ResponseInputItem,
): ToolHistoryMessage | null => {
  const converted = convertResponsesItemToVSCode(item);
  if (!converted) {
    return null;
  }
  const raw = item as unknown as {
    type?: string;
    role?: string;
    arguments?: unknown;
    input?: string;
    call_id?: string;
    output?: unknown;
    tools?: unknown;
  };
  const toolType = raw.type?.startsWith("custom_tool") ? "custom" : "function";
  return {
    role:
      converted.role === vscode.LanguageModelChatMessageRole.Assistant
        ? "assistant"
        : "user",
    boundary: raw.role === "system" || raw.role === "developer",
    continuesAssistantTurn: raw.role === "assistant",
    parts: converted.content.map((part): ToolHistoryPart => {
      if (isThinkingPart(part)) {
        return { kind: "reasoning", part };
      }
      if (part instanceof vscode.LanguageModelToolCallPart) {
        let value: unknown = raw.input;
        if (toolType === "function") {
          try {
            value =
              typeof raw.arguments === "string"
                ? JSON.parse(raw.arguments)
                : raw.arguments;
          } catch {
            value = raw.arguments;
          }
        }
        return {
          kind: "call",
          id: raw.call_id,
          name: part.name,
          toolType,
          input: part.input,
          value,
        };
      }
      if (part instanceof vscode.LanguageModelToolResultPart) {
        return {
          kind: "result",
          id: raw.call_id,
          toolType,
          parts: part.content as Array<
            vscode.LanguageModelTextPart | vscode.LanguageModelDataPart
          >,
          value: raw.type === "tool_search_output" ? raw.tools : raw.output,
        };
      }
      return { kind: "content", parts: [part] };
    }),
  };
};

/**
 * Convert Responses API input to VSCode LM messages
 */
export const convertResponsesInputToVSCode = (
  input: string | ResponseInput | undefined,
  instruction?: string | ResponseInput | null,
): vscode.LanguageModelChatMessage[] => {
  const history: ToolHistoryMessage[] = [];
  const reasoning = new ReasoningItems("input");
  const appendInput = (value: string | ResponseInput | undefined | null) => {
    if (typeof value === "string") {
      history.push({
        role: "user",
        parts: [
          { kind: "content", parts: [new vscode.LanguageModelTextPart(value)] },
        ],
      });
    } else if (Array.isArray(value)) {
      for (const item of value) {
        const message = responseItemToHistory(item);
        if (message) {
          const originalLength = message.parts.length;
          message.parts = message.parts.filter((part) => {
            if (part.kind !== "reasoning") {
              return true;
            }
            if (!hasEncryptedThinking(part.part)) {
              logger.warn(
                "Rejecting Responses reasoning: unsupported host state metadata",
              );
              throw new ResponsesReasoningError(
                "This VS Code host cannot preserve encrypted reasoning state metadata.",
                "reasoning_unavailable",
              );
            }
            if (
              !reasoning.accept(
                part.part.id,
                part.part.metadata.encrypted_content,
                part.part.metadata.vscode_thinking_origin_api ===
                  "chatCompletions"
                  ? thinkingPartText(part.part)
                  : "",
              )
            ) {
              logger.debug("Skipping Responses reasoning: duplicate ID");
              return false;
            }
            return true;
          });
          if (message.parts.length || originalLength === 0) {
            history.push(message);
          }
        }
      }
    }
  };
  if (instruction) {
    appendInput(instruction);
    history.push({ role: "user", parts: [], boundary: true });
  }
  appendInput(input);
  const mergedHistory: ToolHistoryMessage[] = [];
  for (const message of history) {
    const isChatCompletionsReasoningOnly =
      message.role === "assistant" &&
      message.parts.length > 0 &&
      message.parts.every(
        (part) =>
          part.kind === "reasoning" &&
          hasEncryptedThinking(part.part) &&
          part.part.metadata.vscode_thinking_origin_api === "chatCompletions",
      );
    // Copilot's chatCompletions stream emits Gemini's thoughtSignature after
    // visible assistant text (and sometimes after tool calls), so outbound
    // Responses output orders it as [message, reasoning, ...calls] or
    // [message, ...calls, reasoning]. Reattach that trailing carrier to its
    // same-turn preceding assistant message — scanning past any intervening
    // call-only items — so one model turn stays a single signed assistant
    // message instead of an unsigned text turn plus a standalone signature.
    if (isChatCompletionsReasoningOnly) {
      let scanIndex = mergedHistory.length;
      let firstCallIndex = -1;
      while (scanIndex > 0) {
        const candidate = mergedHistory[scanIndex - 1];
        if (candidate.role !== "assistant" || candidate.boundary) {
          break;
        }
        if (candidate.parts.length === 0) {
          scanIndex--;
          continue;
        }
        if (candidate.parts.every((part) => part.kind === "call")) {
          scanIndex--;
          firstCallIndex = scanIndex;
          continue;
        }
        break;
      }
      const preceding =
        scanIndex > 0 ? mergedHistory[scanIndex - 1] : undefined;
      const target =
        preceding?.role === "assistant" &&
        !preceding.boundary &&
        preceding.parts.length > 0 &&
        !preceding.parts.some((part) => part.kind === "reasoning")
          ? preceding
          : firstCallIndex >= 0
            ? mergedHistory[firstCallIndex]
            : undefined;
      if (target) {
        target.parts.unshift(...message.parts);
        continue;
      }
    }
    mergedHistory.push(message);
  }
  return toolHistoryToVSCode(mergedHistory, "Responses");
};

export const CUSTOM_TOOL_INPUT_SCHEMA = {
  type: "object",
  properties: {
    input: {
      type: "string",
      description: "The complete raw input for the custom tool, as a string.",
    },
  },
  required: ["input"],
  additionalProperties: false,
} as const;

/**
 * Convert Responses API tools to VSCode LM tools.
 *
 * VSCode's LanguageModelChatTool only models flat function-style tools
 * (name/description/inputSchema). Codex injects richer tool shapes via
 * `additional_tools`, so we flatten them here:
 *  - `function`: passed through directly.
 *  - `custom`: exposed with a required `{ input: string }` object schema,
 *    matching replayed history. The raw string is unwrapped on output.
 *    Format grammars are not enforced by this VSCode LM schema.
 *  - `namespace`: expanded into its nested function/custom tools. VSCode LM's
 *    tool-call shape has no namespace slot, so each nested tool is registered
 *    under an *encoded* name `<namespace>__<name>` to keep it unique across
 *    namespaces. The returned `toolMap` records how to decode that back into a
 *    separate `namespace` + bare `name` when serializing the model's tool call.
 *  - Client `tool_search`: exposed as a function under an internal name and
 *    returned as a native search call; discovered tools arrive in client
 *    search outputs.
 * Other tool types (file_search, web_search, etc.) are not executable via
 * VSCode LM and are skipped.
 */
export const NAMESPACE_SEPARATOR = "__";

export const encodeNamespacedName = (namespace: string, name: string): string =>
  `${namespace}${NAMESPACE_SEPARATOR}${name}`;

const TOOL_SEARCH_NAME = "tool_search";

// Copilot's Responses API path strips LM tools named `tool_search` (reserved
// for its own agent), so GPT models would never see client search under its
// wire name. See docs/llm-compatibility.md. The alias is reserved while client
// search is declared; history replay converts items without the declared
// tools, so it cannot be allocated per request.
export const CLIENT_TOOL_SEARCH_LM_NAME = "agent_maestro_tool_search";

export type ToolCallInfo = {
  namespace?: string;
  name: string;
  isCustom: boolean;
  plaintextArguments?: boolean;
  isToolSearch?: boolean;
};

export type ToolMap = Map<string, ToolCallInfo>;

export type ConvertedTools = {
  tools: vscode.LanguageModelChatTool[];
  toolMap: ToolMap;
};

const PLAINTEXT_COLLABORATION_TOOLS = new Set([
  "spawn_agent",
  "send_message",
  "followup_task",
]);

const usesPlaintextCollaborationArguments = (info: ToolCallInfo): boolean =>
  info.namespace === "collaboration" &&
  !info.isCustom &&
  PLAINTEXT_COLLABORATION_TOOLS.has(info.name);

const removeEncryptedMessageMarker = (parameters: unknown): unknown => {
  if (
    !parameters ||
    typeof parameters !== "object" ||
    Array.isArray(parameters)
  ) {
    return parameters;
  }

  const schema = parameters as Record<string, unknown>;
  const properties = schema.properties;
  if (
    !properties ||
    typeof properties !== "object" ||
    Array.isArray(properties)
  ) {
    return parameters;
  }

  const message = (properties as Record<string, unknown>).message;
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return parameters;
  }

  const messageSchema = message as Record<string, unknown>;
  if (!Object.hasOwn(messageSchema, "encrypted")) {
    return parameters;
  }

  const plaintextMessageSchema = { ...messageSchema };
  delete plaintextMessageSchema.encrypted;
  return {
    ...schema,
    properties: {
      ...properties,
      message: plaintextMessageSchema,
    },
  };
};

export const convertResponsesToolsToVSCode = (
  tools?: Tool[],
): ConvertedTools => {
  const vsCodeTools: vscode.LanguageModelChatTool[] = [];
  const toolMap: ToolMap = new Map();
  if (!tools) {
    return { tools: vsCodeTools, toolMap };
  }

  const push = (
    encodedName: string,
    info: ToolCallInfo,
    description?: string | null,
    parameters?: unknown,
  ) => {
    const conflictsWithSearch = info.isToolSearch
      ? toolMap.has(TOOL_SEARCH_NAME)
      : encodedName === TOOL_SEARCH_NAME &&
        toolMap.get(CLIENT_TOOL_SEARCH_LM_NAME)?.isToolSearch === true;
    if (conflictsWithSearch) {
      throw new ResponsesToolSearchError(
        "Client tool_search conflicts with another tool named tool_search.",
        "tools",
      );
    }
    if (toolMap.has(encodedName)) {
      if (info.isToolSearch || toolMap.get(encodedName)?.isToolSearch) {
        throw new ResponsesToolSearchError(
          `Tool name "${CLIENT_TOOL_SEARCH_LM_NAME}" is reserved while client tool_search is declared.`,
          "tools",
        );
      }
      logger.warn(
        `Duplicate tool definition for \"${encodedName}\"; keeping the first definition`,
      );
      return;
    }
    const plaintextArguments = usesPlaintextCollaborationArguments(info);
    const mappedInfo = plaintextArguments
      ? { ...info, plaintextArguments: true }
      : info;
    const inputSchema = plaintextArguments
      ? removeEncryptedMessageMarker(parameters)
      : parameters;
    vsCodeTools.push({
      name: encodedName,
      description: description ?? "",
      inputSchema: info.isCustom
        ? CUSTOM_TOOL_INPUT_SCHEMA
        : ((inputSchema as object | null | undefined) ?? undefined),
    });
    toolMap.set(encodedName, mappedInfo);
  };

  for (const tool of tools) {
    if (!tool || typeof tool !== "object") {
      continue;
    }

    if (tool.type === "tool_search") {
      if (
        tool.execution !== undefined &&
        tool.execution !== null &&
        tool.execution !== "client"
      ) {
        throw new ResponsesToolSearchError(
          "Only client-executed tool_search is supported.",
          "tools",
        );
      }
      if (
        !tool.parameters ||
        typeof tool.parameters !== "object" ||
        Array.isArray(tool.parameters)
      ) {
        throw new ResponsesToolSearchError(
          "Client tool_search requires an object parameter schema.",
          "tools",
        );
      }
      push(
        CLIENT_TOOL_SEARCH_LM_NAME,
        { name: TOOL_SEARCH_NAME, isCustom: false, isToolSearch: true },
        tool.description,
        tool.parameters,
      );
    } else if (tool.type === "function") {
      const funcTool = tool as FunctionTool;
      push(
        funcTool.name,
        { name: funcTool.name, isCustom: false },
        funcTool.description,
        funcTool.parameters,
      );
    } else if (tool.type === "custom") {
      push(tool.name, { name: tool.name, isCustom: true }, tool.description);
    } else if (tool.type === "namespace") {
      const ns = tool as NamespaceTool;
      for (const nested of ns.tools ?? []) {
        const encoded = encodeNamespacedName(ns.name, nested.name);
        const description = [ns.description, nested.description]
          .filter(Boolean)
          .join("\n\n");
        if (nested.type === "custom") {
          push(
            encoded,
            { namespace: ns.name, name: nested.name, isCustom: true },
            description,
          );
        } else {
          push(
            encoded,
            { namespace: ns.name, name: nested.name, isCustom: false },
            description,
            nested.parameters,
          );
        }
      }
    } else {
      // Known tool types are expected and frequent, so keep the log at debug.
      logger.debug(`Tool type "${tool.type}" not supported, skipping`);
    }
  }

  return { tools: vsCodeTools, toolMap };
};

/**
 * Extract declarations from additional tools and client search results.
 * These are tools the developer injects mid-conversation; they must be merged
 * with the request-level tools before being handed to the VSCode LM.
 */
export const extractAdditionalTools = (
  input: string | ResponseInput | undefined,
  requestTools: Tool[] = [],
): Tool[] => {
  if (!Array.isArray(input)) {
    return [];
  }

  const tools: Tool[] = [];
  for (const item of input) {
    if (item && typeof item === "object" && item.type === "additional_tools") {
      if (Array.isArray(item.tools)) {
        tools.push(...item.tools);
      }
    }
  }

  const declared = convertResponsesToolsToVSCode([...requestTools, ...tools]);
  const declaredNames = new Set(declared.tools.map((tool) => tool.name));
  if (declared.toolMap.get(CLIENT_TOOL_SEARCH_LM_NAME)?.isToolSearch) {
    declaredNames.add(TOOL_SEARCH_NAME);
  }
  const acceptDiscoveredTool = (
    tool: Tool | NamespaceTool["tools"][number],
  ): boolean => {
    if (
      !tool ||
      typeof tool !== "object" ||
      (tool.type !== "function" && tool.type !== "custom") ||
      typeof tool.name !== "string" ||
      !tool.name ||
      (tool.description !== undefined &&
        tool.description !== null &&
        typeof tool.description !== "string") ||
      (tool.type === "function" &&
        tool.parameters !== undefined &&
        tool.parameters !== null &&
        (typeof tool.parameters !== "object" || Array.isArray(tool.parameters)))
    ) {
      logger.warn("Skipping invalid discovered tool declaration");
      return false;
    }
    return true;
  };
  const mergeDiscoveredTool = (tool: Tool): boolean => {
    const names = convertResponsesToolsToVSCode([tool]).tools.map(
      (converted) => converted.name,
    );
    if (names.some((name) => declaredNames.has(name))) {
      logger.warn("Skipping colliding discovered tool declaration");
      return false;
    }
    names.forEach((name) => declaredNames.add(name));
    return true;
  };
  const searchCalls = new Set<string>();
  for (const item of input) {
    if (!item || typeof item !== "object") {
      continue;
    }
    if (item.type === "tool_search_call") {
      if (
        typeof item.call_id === "string" &&
        item.call_id &&
        (item.execution === undefined ||
          item.execution === null ||
          item.execution === "client")
      ) {
        searchCalls.add(item.call_id);
      }
    } else if (item.type === "tool_search_output") {
      if (!item.call_id || !searchCalls.has(item.call_id)) {
        logger.warn("Skipping discovered tools from an orphaned search output");
        continue;
      }
      if (!Array.isArray(item.tools)) {
        continue;
      }
      for (const tool of item.tools) {
        if (tool && typeof tool === "object" && tool.type === "namespace") {
          if (
            typeof tool.name !== "string" ||
            !tool.name ||
            (tool.description !== undefined &&
              tool.description !== null &&
              typeof tool.description !== "string") ||
            !Array.isArray(tool.tools)
          ) {
            logger.warn("Skipping invalid discovered tool namespace");
            continue;
          }
          const members = tool.tools.filter((member) => {
            if (!acceptDiscoveredTool(member)) {
              return false;
            }
            return mergeDiscoveredTool({ ...tool, tools: [member] });
          });
          if (members.length > 0) {
            tools.push({ ...tool, tools: members });
          }
        } else if (acceptDiscoveredTool(tool) && mergeDiscoveredTool(tool)) {
          tools.push(tool);
        }
      }
    }
  }

  return tools;
};

/**
 * Convert tool choice to VSCode LM tool mode
 */
export const convertToolChoice = (
  toolChoice?: ToolChoice,
): vscode.LanguageModelChatToolMode | undefined => {
  if (!toolChoice || toolChoice === "none") {
    return undefined;
  }
  if (
    toolChoice === "required" ||
    (typeof toolChoice === "object" &&
      (toolChoice.type === "function" || toolChoice.type === "custom"))
  ) {
    return vscode.LanguageModelChatToolMode.Required;
  }
  return vscode.LanguageModelChatToolMode.Auto; // Default for "auto"
};

/**
 * When `tool_choice` names a single tool (`{ type: "function" | "custom", name }`),
 * VSCode LM's `Required` mode can only force *some* tool call, not a *specific*
 * one. To honor the choice we narrow the exposed tool list to just that tool.
 *
 * `tool_choice` carries no namespace, so we match by the tool's bare name via
 * the `toolMap`, and additionally require the chosen `type` to agree with the
 * tool's kind (`function` ↔ non-custom, `custom` ↔ custom) so a named choice
 * can't select a tool of the wrong kind. Exactly one match narrows to it
 * (`ok: true`). Zero or multiple matches cannot be represented safely —
 * exposing every tool under `Required` would let the model call a *different*
 * tool than requested — so we report `ok: false` and let the caller reject.
 */
export type NarrowToolsResult =
  | { ok: true; tools: vscode.LanguageModelChatTool[] }
  | { ok: false; targetName: string; matchCount: number };

export const narrowToolsForChoice = (
  toolChoice: ToolChoice | undefined,
  vsCodeTools: vscode.LanguageModelChatTool[],
  toolMap: ToolMap,
): NarrowToolsResult => {
  if (
    !toolChoice ||
    typeof toolChoice !== "object" ||
    (toolChoice.type !== "function" && toolChoice.type !== "custom") ||
    !toolChoice.name
  ) {
    return { ok: true, tools: vsCodeTools };
  }

  const targetName = toolChoice.name;
  const wantCustom = toolChoice.type === "custom";
  const matches = vsCodeTools.filter((t) => {
    const info = toolMap.get(t.name);
    if (info?.isToolSearch) {
      return false;
    }
    const name = info?.name ?? t.name;
    const isCustom = info?.isCustom ?? false;
    return name === targetName && isCustom === wantCustom;
  });

  if (matches.length === 1) {
    return { ok: true, tools: matches };
  }

  return { ok: false, targetName, matchCount: matches.length };
};

/**
 * Build output array from accumulated text and tool calls
 * Returns simplified output objects compatible with OpenAI Responses API
 */
export const buildResponseOutput = (
  accumulatedText: string,
  toolCalls: { callId: string; name: string; input: unknown }[],
  toolMap?: ToolMap,
): OutputItem[] => {
  const output: OutputItem[] = [];

  if (accumulatedText) {
    output.push({
      type: "message",
      id: generateMessageId(),
      role: "assistant",
      content: [
        { type: "output_text", text: accumulatedText, annotations: [] },
      ],
      status: "completed",
    } as ResponseOutputMessage);
  }

  for (const tc of toolCalls) {
    const info = toolMap?.get(tc.name);
    const name = info?.name ?? tc.name;
    if (info?.isToolSearch) {
      output.push(buildToolSearchCall(tc.callId, tc.input));
    } else if (info?.isCustom) {
      output.push({
        type: "custom_tool_call",
        id: generateCustomToolCallId(),
        call_id: tc.callId,
        name,
        input: customToolCallInput(tc.input),
        ...(info.namespace ? { namespace: info.namespace } : {}),
      } as ResponseCustomToolCall);
    } else {
      output.push({
        type: "function_call",
        id: generateFunctionCallId(),
        call_id: tc.callId,
        name,
        arguments: JSON.stringify(tc.input ?? {}),
        status: "completed",
        ...(info?.namespace ? { namespace: info.namespace } : {}),
        ...plaintextFunctionCallMetadata(info),
      } as PlaintextResponseFunctionToolCall);
    }
  }

  return output;
};

export const buildToolSearchCall = (
  callId: string,
  input: unknown,
): ResponseToolSearchCall => {
  const validInput =
    input !== null && typeof input === "object" && !Array.isArray(input);
  if (!validInput) {
    logger.warn("Replacing non-object model tool search arguments with {}");
  }
  return {
    type: "tool_search_call",
    id: `ts_AM-${randomString(12)}`,
    call_id: callId,
    execution: "client",
    arguments: validInput ? input : {},
    status: "completed",
  };
};

export const plaintextFunctionCallMetadata = (
  info?: ToolCallInfo,
): { encrypted_function_args?: string[] } =>
  info?.plaintextArguments ? { encrypted_function_args: [] } : {};

/**
 * A `custom` tool's input is a raw string. We wrap it as `{ input: <string> }`
 * when replaying history into VSCode LM, while Copilot may return generated
 * free-form input as `{ source: <string> }`. Unwrap either shape on the way
 * out; fall back to JSON for anything else.
 */
export const customToolCallInput = (input: unknown): string => {
  if (typeof input === "string") {
    return input;
  }
  if (input && typeof input === "object") {
    const wrappedInput = input as {
      input?: unknown;
      source?: unknown;
    };
    if (typeof wrappedInput.input === "string") {
      return wrappedInput.input;
    }
    if (typeof wrappedInput.source === "string") {
      return wrappedInput.source;
    }
  }
  return input === null || input === undefined ? "" : JSON.stringify(input);
};
