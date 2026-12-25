import Anthropic from "@anthropic-ai/sdk";
import * as fs from "fs";
import { Context } from "hono";
import * as path from "path";
import * as vscode from "vscode";

import {
  displayName as metaDisplayName,
  name as metaName,
  version as metaVersion,
} from "../../../package.json";
import { logger } from "../../utils/logger";

interface ErrorLogContext {
  requestBody?: any;
  lmChatMessages?: vscode.LanguageModelChatMessage[];
  error: Error | unknown;
  endpoint: string;
  modelId?: string;
  inputTokens?: number;
}

/**
 * Generates a timestamped log filename
 */
function generateLogFilename(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  const hours = String(now.getHours()).padStart(2, "0");
  const minutes = String(now.getMinutes()).padStart(2, "0");
  const seconds = String(now.getSeconds()).padStart(2, "0");
  const milliseconds = String(now.getMilliseconds()).padStart(3, "0");

  return `${year}-${month}-${day}_${hours}-${minutes}-${seconds}-${milliseconds}-debug.log`;
}

// Generate log filename once at extension launch
const LOG_FILENAME = generateLogFilename();

/**
 * Gets extension metadata for logging
 */
function getExtensionMetadata() {
  return {
    name: metaName,
    displayName: metaDisplayName,
    version: metaVersion,
    vscodeVersion: vscode.version,
  };
}

/**
 * Sanitizes Anthropic request body to protect user privacy
 * Removes message content while keeping metadata useful for debugging
 */
function sanitizeAnthropicRequestBody(requestBody: any): any {
  if (!requestBody || typeof requestBody !== "object") {
    return requestBody;
  }

  const body = requestBody as Anthropic.Messages.MessageCreateParams;

  // Sanitize messages array inline
  const sanitizedMessages = body.messages?.map((message) => {
    let content;
    // Sanitize content
    if (typeof message.content === "string") {
      content = "[REDACTED]";
    } else if (Array.isArray(message.content)) {
      content = message.content.map((contentBlock) => {
        // Sanitize each content block type
        switch (contentBlock.type) {
          case "text":
            return { type: "text", text: "[REDACTED]" };

          case "image":
            if (contentBlock.source.type === "base64") {
              return {
                type: "image",
                source: {
                  type: "base64",
                  media_type: contentBlock.source.media_type,
                  data: "[REDACTED]",
                },
              };
            } else {
              return {
                type: "image",
                source: {
                  type: "url",
                  url: "[REDACTED]",
                },
              };
            }

          // Do not support "document" content currently, redact entirely
          case "document":
            return {
              type: "document",
              source: {},
            };

          case "search_result":
            return {
              type: "search_result",
              source: "[REDACTED]",
              title: "[REDACTED]",
              content: [],
            };

          case "thinking":
            return {
              type: "thinking",
              thinking: "[REDACTED]",
              signature: contentBlock.signature,
            };

          case "redacted_thinking":
            return contentBlock;

          case "tool_use":
            return {
              type: "tool_use",
              id: contentBlock.id,
              name: contentBlock.name,
              input: {},
            };

          case "tool_result":
            return {
              type: "tool_result",
              tool_use_id: contentBlock.tool_use_id,
              content: "[REDACTED]",
              ...(contentBlock.is_error !== undefined && {
                is_error: contentBlock.is_error,
              }),
            };

          case "server_tool_use":
            return {
              type: "server_tool_use",
              id: contentBlock.id,
              name: contentBlock.name,
              input: {},
            };

          case "web_search_tool_result":
            return {
              type: "web_search_tool_result",
              tool_use_id: contentBlock.tool_use_id,
              content: [],
            };

          default:
            return contentBlock;
        }
      });
    }

    return {
      ...message,
      content,
    };
  });

  return {
    ...body,
    messages: sanitizedMessages,
  };
}

/**
 * Sanitizes VSCode LanguageModelChatMessage array to protect user privacy
 * Removes message content while keeping metadata useful for debugging
 */
function sanitizeLmChatMessages(
  messages?: vscode.LanguageModelChatMessage[],
): any[] | undefined {
  return messages?.map((message) => {
    // Extract role
    const role =
      message.role === vscode.LanguageModelChatMessageRole.User
        ? "user"
        : "assistant";

    // Sanitize content parts
    const sanitizedContent = message.content.map((part: any) => {
      if (part instanceof vscode.LanguageModelTextPart) {
        return {
          type: "text",
          value: "[REDACTED]",
        };
      } else if (part instanceof vscode.LanguageModelToolCallPart) {
        return {
          type: "tool_call",
          callId: part.callId,
          name: part.name,
          input: {}, // Redact input
        };
      } else if (part instanceof vscode.LanguageModelToolResultPart) {
        return {
          type: "tool_result",
          callId: part.callId,
          content: part.content.map(() => ({
            type: "text",
            value: "[REDACTED]",
          })),
        };
      } else {
        // Handle any other part types (like LanguageModelDataPart)
        return {
          type: "unknown",
          className: part.constructor?.name || "UnknownPart",
        };
      }
    });

    return {
      role,
      content: sanitizedContent,
    };
  });
}

/**
 * Sanitizes request body based on the endpoint
 * @param requestBody - The request body to sanitize
 * @param endpoint - The API endpoint to determine sanitization strategy
 * @returns Sanitized request body
 */
function sanitizeRequestBody(requestBody: any, endpoint: string): any {
  // Sanitize Anthropic API payloads
  if (endpoint.includes("/v1/messages")) {
    return sanitizeAnthropicRequestBody(requestBody);
  }

  // TODO: Add sanitization for Gemini and OpenAI request formats to protect user privacy
  // For other endpoints, return as-is
  return requestBody;
}

/**
 * Logs error details to a shared log file, appending each error as a formatted JSON entry
 * @returns The absolute path to the log file
 */
export async function logErrorToFile(
  context: ErrorLogContext,
): Promise<string> {
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
  if (!workspaceFolder) {
    throw new Error("No workspace folder found");
  }
  const cwd = workspaceFolder.uri.fsPath;
  const logPath = path.join(cwd, LOG_FILENAME);

  const errorMessage =
    context.error instanceof Error
      ? context.error.message
      : String(context.error);
  const errorStack =
    context.error instanceof Error ? context.error.stack : undefined;

  const logData = {
    timestamp: new Date().toISOString(),
    endpoint: context.endpoint,
    extension: getExtensionMetadata(),
    modelId: context.modelId,
    inputTokens: context.inputTokens,
    error: {
      message: errorMessage,
      stack: errorStack,
      raw: context.error,
    },
    requestBody: sanitizeRequestBody(context.requestBody, context.endpoint),
    lmChatMessages: sanitizeLmChatMessages(context.lmChatMessages),
  };

  // Format as pretty-printed JSON with separator for readability
  const logContent = JSON.stringify(logData, null, 2) + "\n";

  try {
    await fs.promises.appendFile(logPath, logContent, "utf8");
    return logPath;
  } catch (writeError) {
    // If we can't write the log file, at least log to logger
    logger.error("Failed to write error log file:", writeError);
    logger.error("Original error context:", logData);
    throw writeError;
  }
}

/**
 * Logs error details to a diagnostic file with sanitized user data
 * @param ctx - Error context containing request body, error, endpoint, and optional model ID
 * @returns The absolute path to the log file, or undefined if logging failed
 */
export async function handleErrorWithLogging(
  ctx: ErrorLogContext,
): Promise<string | undefined> {
  // Log error details to file
  try {
    return await logErrorToFile(ctx);
  } catch (logError) {
    logger.error("Failed to write error log file:", logError);
    return undefined;
  }
}

const MISSING_TOOL_CALL_PREFIX_PATTERN =
  /No tool call found for function call output with call_id\s+/i;
const MISSING_TOOL_CALL_ID_QUOTED_PATTERNS = [
  /No tool call found for function call output with call_id\s+"([^"\r\n]+)"/i,
  /No tool call found for function call output with call_id\s+'([^'\r\n]+)'/i,
  /No tool call found for function call output with call_id\s+`([^`\r\n]+)`/i,
];
const MAX_ERROR_CAUSE_DEPTH = 4;

export interface MissingToolCallBoundaryDiagnostic {
  callPresent: boolean;
  resultPresent: boolean;
  pairedAtLmBoundary: boolean;
  callCount: number;
  resultCount: number;
  callOrdinal: number | null;
  callMessageIndex: number | null;
  callPartIndex: number | null;
  callGroupSize: number | null;
  resultMessageIndex: number | null;
  resultPartIndex: number | null;
  resultGroupSize: number | null;
  messageDelta: number | null;
  resultInAdjacentMessage: boolean | null;
  totalCalls: number;
  totalResults: number;
  totalPairedCalls: number;
  totalMessages: number;
  streamPartArrived: boolean;
}

const decodeEmbeddedJsonErrorMessage = (
  message: string,
): string | undefined => {
  const jsonStart = message.indexOf("{");
  if (jsonStart === -1) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(message.slice(jsonStart)) as {
      message?: unknown;
      error?: { message?: unknown };
    };
    if (typeof parsed?.error?.message === "string") {
      return parsed.error.message;
    }
    if (typeof parsed?.message === "string") {
      return parsed.message;
    }
  } catch {
    // Not valid JSON; fall back to parsing the raw message string.
  }
  return undefined;
};

const extractMissingToolCallIdFromPlainMessage = (
  message: string,
): string | undefined => {
  for (const pattern of MISSING_TOOL_CALL_ID_QUOTED_PATTERNS) {
    const quotedMatch = pattern.exec(message);
    if (quotedMatch?.[1]) {
      return quotedMatch[1];
    }
  }
  const prefixMatch = MISSING_TOOL_CALL_PREFIX_PATTERN.exec(message);
  if (!prefixMatch) {
    return undefined;
  }
  const tail = message.slice(prefixMatch.index + prefixMatch[0].length);
  const token = tail.match(/^[^\s\r\n]+/)?.[0];
  if (!token) {
    return undefined;
  }
  const trimmed = token.endsWith(".") ? token.slice(0, -1) : token;
  return trimmed || undefined;
};

const extractMissingToolCallIdFromMessage = (
  message: string,
): string | undefined => {
  const decoded = decodeEmbeddedJsonErrorMessage(message);
  if (decoded !== undefined) {
    return extractMissingToolCallIdFromPlainMessage(decoded);
  }
  return extractMissingToolCallIdFromPlainMessage(message);
};

/**
 * Extracts the rejected `call_id` from Copilot's Responses 400 rejection:
 * `No tool call found for function call output with call_id <id>`.
 * Walks a bounded `cause` chain to handle wrapped VS Code LanguageModelError instances.
 */
export function extractMissingToolCallId(error: unknown): string | undefined {
  try {
    let current: unknown = error;
    const visited = new Set<unknown>();

    for (
      let depth = 0;
      depth <= MAX_ERROR_CAUSE_DEPTH &&
      current !== null &&
      current !== undefined;
      depth++
    ) {
      if (typeof current === "string") {
        return extractMissingToolCallIdFromMessage(current);
      }
      if (typeof current !== "object" || visited.has(current)) {
        return undefined;
      }
      visited.add(current);

      const record = current as { message?: unknown; cause?: unknown };
      if (typeof record.message === "string") {
        const matched = extractMissingToolCallIdFromMessage(record.message);
        if (matched) {
          return matched;
        }
      }
      current = record.cause;
    }
  } catch {
    return undefined;
  }

  return undefined;
}

/**
 * Inspects the prepared VS Code LM messages actually dispatched to `sendRequest`
 * and builds a content-free structural summary for the rejected `call_id`.
 * Never includes raw IDs, tool names, arguments, outputs, or message contents.
 */
export function inspectMissingToolCallAtLmBoundary(
  messages: readonly vscode.LanguageModelChatMessage[],
  rejectedCallId: string,
  streamPartArrived: boolean,
): MissingToolCallBoundaryDiagnostic {
  const callStats = new Map<
    string,
    {
      count: number;
      firstMessageIndex: number;
      firstRole: vscode.LanguageModelChatMessageRole;
    }
  >();
  const resultStats = new Map<
    string,
    {
      count: number;
      firstMessageIndex: number;
      firstRole: vscode.LanguageModelChatMessageRole;
    }
  >();
  let totalCalls = 0;
  let totalResults = 0;
  let callCount = 0;
  let resultCount = 0;
  let callOrdinal: number | null = null;
  let callMessageIndex: number | null = null;
  let callMessageRole: vscode.LanguageModelChatMessageRole | null = null;
  let callPartIndex: number | null = null;
  let callGroupSize: number | null = null;
  let resultMessageIndex: number | null = null;
  let resultMessageRole: vscode.LanguageModelChatMessageRole | null = null;
  let resultPartIndex: number | null = null;
  let resultGroupSize: number | null = null;

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const message = messages[messageIndex];
    const content = message.content;
    let messageCallCount = 0;
    let messageResultCount = 0;
    let matchedCallInMessage = false;
    let matchedResultInMessage = false;

    for (let partIndex = 0; partIndex < content.length; partIndex++) {
      const part = content[partIndex];
      if (part instanceof vscode.LanguageModelToolCallPart) {
        messageCallCount++;
        totalCalls++;
        const existingCall = callStats.get(part.callId);
        if (existingCall) {
          existingCall.count++;
        } else {
          callStats.set(part.callId, {
            count: 1,
            firstMessageIndex: messageIndex,
            firstRole: message.role,
          });
        }
        if (part.callId === rejectedCallId) {
          callCount++;
          if (callOrdinal === null) {
            callOrdinal = totalCalls;
            callMessageIndex = messageIndex;
            callMessageRole = message.role;
            callPartIndex = partIndex;
            matchedCallInMessage = true;
          }
        }
      } else if (part instanceof vscode.LanguageModelToolResultPart) {
        messageResultCount++;
        totalResults++;
        const existingResult = resultStats.get(part.callId);
        if (existingResult) {
          existingResult.count++;
        } else {
          resultStats.set(part.callId, {
            count: 1,
            firstMessageIndex: messageIndex,
            firstRole: message.role,
          });
        }
        if (part.callId === rejectedCallId) {
          resultCount++;
          if (resultMessageIndex === null) {
            resultMessageIndex = messageIndex;
            resultMessageRole = message.role;
            resultPartIndex = partIndex;
            matchedResultInMessage = true;
          }
        }
      }
    }

    if (matchedCallInMessage) {
      callGroupSize = messageCallCount;
    }
    if (matchedResultInMessage) {
      resultGroupSize = messageResultCount;
    }
  }

  let totalPairedCalls = 0;
  for (const [id, callStat] of callStats) {
    const resultStat = resultStats.get(id);
    if (
      resultStat &&
      callStat.count === 1 &&
      resultStat.count === 1 &&
      callStat.firstRole === vscode.LanguageModelChatMessageRole.Assistant &&
      resultStat.firstRole === vscode.LanguageModelChatMessageRole.User &&
      resultStat.firstMessageIndex > callStat.firstMessageIndex
    ) {
      totalPairedCalls++;
    }
  }

  const callPresent = callCount > 0;
  const resultPresent = resultCount > 0;
  const messageDelta =
    callMessageIndex !== null && resultMessageIndex !== null
      ? resultMessageIndex - callMessageIndex
      : null;
  const pairedAtLmBoundary =
    callCount === 1 &&
    resultCount === 1 &&
    callMessageRole === vscode.LanguageModelChatMessageRole.Assistant &&
    resultMessageRole === vscode.LanguageModelChatMessageRole.User &&
    messageDelta !== null &&
    messageDelta > 0;
  const resultInAdjacentMessage =
    messageDelta !== null ? messageDelta === 1 : null;

  return {
    callPresent,
    resultPresent,
    pairedAtLmBoundary,
    callCount,
    resultCount,
    callOrdinal,
    callMessageIndex,
    callPartIndex,
    callGroupSize,
    resultMessageIndex,
    resultPartIndex,
    resultGroupSize,
    messageDelta,
    resultInAdjacentMessage,
    totalCalls,
    totalResults,
    totalPairedCalls,
    totalMessages: messages.length,
    streamPartArrived,
  };
}

/**
 * Emits a content-free warning diagnostic when the LM backend rejects a
 * Responses request with `No tool call found for function call output with call_id …`.
 */
export function logMissingToolCallBoundaryDiagnostic(
  error: unknown,
  messages: readonly vscode.LanguageModelChatMessage[] | undefined,
  streamPartArrived: boolean,
): MissingToolCallBoundaryDiagnostic | undefined {
  if (!messages) {
    return undefined;
  }
  try {
    const rejectedCallId = extractMissingToolCallId(error);
    if (!rejectedCallId) {
      return undefined;
    }
    const diagnostic = inspectMissingToolCallAtLmBoundary(
      messages,
      rejectedCallId,
      streamPartArrived,
    );
    logger.warn(
      `OpenAI Responses missing tool call at VS Code LM boundary: ${JSON.stringify(diagnostic)}`,
    );
    return diagnostic;
  } catch (diagnosticError) {
    logger.debug(
      "Failed to emit missing tool call boundary diagnostic:",
      diagnosticError,
    );
    return undefined;
  }
}
