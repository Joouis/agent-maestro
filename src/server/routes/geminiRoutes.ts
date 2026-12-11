import type { FinishReason, Part } from "@google/genai";
import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import { Context } from "hono";
import { streamSSE } from "hono/streaming";
import * as vscode from "vscode";

import {
  getChatModelClient,
  getCopilotModelConfiguration,
} from "../../utils/chatModels";
import { logger } from "../../utils/logger";
import {
  GeminiErrorResponseSchema,
  GenerateContentRequest,
  GenerateContentResponse,
} from "../schemas/gemini";
import { handleErrorWithLogging } from "../utils/errorDiagnostics";
import {
  type GeminiTokenUsage,
  convertGeminiContentsToVSCode,
  convertGeminiSystemInstructionToVSCode,
  convertGeminiToolConfigToVSCode,
  convertGeminiToolsToVSCode,
  extractGeminiUsage,
  isBadRequestLikeError,
  stripThinkingPartsFromMessages,
  thinkingToGeminiThoughtSignature,
} from "../utils/gemini";
import {
  type SentLanguageModelRequest,
  isGeminiClient,
  prepareMessagesForLanguageModel,
  sendLanguageModelRequest,
} from "../utils/languageModelRequest";
import {
  LanguageModelClientDisconnectedError,
  LanguageModelRequestLifecycle,
  LanguageModelRequestTimeoutError,
  interruptibleLanguageModelStream,
} from "../utils/languageModelRequestLifecycle";
import {
  encryptedThinkingOptions,
  isThinkingPart,
} from "../utils/languageModelThinking";
import { SSE_HEARTBEAT, withSseHeartbeat } from "../utils/sseHeartbeat";

// ============================================================================
// Shared Helper Functions
// ============================================================================

/**
 * Prepare Gemini request by converting to VSCode format.
 */
const prepareGeminiRequest = ({
  client,
  requestBody,
}: {
  client: vscode.LanguageModelChat;
  requestBody: GenerateContentRequest;
}) => {
  logger.debug("Gemini request payload:");
  logger.debug(JSON.stringify(requestBody, null, 2));

  const { systemInstruction, contents, tools, generationConfig, toolConfig } =
    requestBody;
  const geminiClient = isGeminiClient(client);

  // Convert to VSCode messages
  const vsCodeLmMessages: vscode.LanguageModelChatMessage[] = [
    ...convertGeminiSystemInstructionToVSCode(systemInstruction),
    ...convertGeminiContentsToVSCode(contents || [], {
      preserveThoughtSignatures: geminiClient,
    }),
  ];

  // Build request options
  const lmRequestOptions: vscode.LanguageModelChatRequestOptions = {
    justification:
      "Gemini-compatible API endpoint using VS Code Language Model API",
    modelOptions: generationConfig,
    tools: convertGeminiToolsToVSCode(tools),
    toolMode: convertGeminiToolConfigToVSCode(
      toolConfig?.functionCallingConfig,
    ),
    ...(geminiClient ? encryptedThinkingOptions() : {}),
  };

  return {
    vsCodeLmMessages,
    lmRequestOptions,
    copilotConfiguration: getCopilotModelConfiguration({
      reasoningEffort: geminiThinkingLevelToEffort(generationConfig),
    }),
  };
};

/**
 * Maps `thinkingConfig.thinkingLevel` (`MINIMAL` to `XHIGH`, sent by Gemini
 * CLI and Antigravity CLI) to a Copilot reasoning effort. Levels pass through
 * lowercased; `withCopilotConfiguration` fits them to the model. The installed
 * `@google/genai` types predate the field, so it is read loosely.
 * `thinkingBudget` is a token count with model-specific ranges and has no
 * reliable mapping, so it is not translated.
 */
export const geminiThinkingLevelToEffort = (
  generationConfig: GenerateContentRequest["generationConfig"],
): string | undefined => {
  const level = (
    generationConfig?.thinkingConfig as { thinkingLevel?: unknown } | undefined
  )?.thinkingLevel;
  if (typeof level !== "string") {
    return undefined;
  }
  const effort = level.trim().toLowerCase();
  // MODEL_DEFAULT and UNSPECIFIED mean "let the model decide".
  return ["minimal", "low", "medium", "high", "xhigh", "max"].includes(effort)
    ? effort
    : undefined;
};

const getFallbackGeminiUsage = async ({
  accumulatedText,
  cancellationToken,
  client,
  requestBody,
}: {
  accumulatedText: string;
  cancellationToken: vscode.CancellationToken;
  client: vscode.LanguageModelChat;
  requestBody: GenerateContentRequest;
}): Promise<GeminiTokenUsage> => {
  const [promptTokenCount, candidatesTokenCount] = await Promise.all([
    client.countTokens(JSON.stringify(requestBody), cancellationToken),
    accumulatedText
      ? client.countTokens(accumulatedText, cancellationToken)
      : 0,
  ]);

  return {
    cachedContentTokenCount: 0,
    candidatesTokenCount,
    promptTokenCount,
    thoughtsTokenCount: 0,
    totalTokenCount: promptTokenCount + candidatesTokenCount,
  };
};

const isRetryableSignatureError = (error: unknown): boolean =>
  !(error instanceof LanguageModelRequestTimeoutError) &&
  !(error instanceof LanguageModelClientDisconnectedError) &&
  isBadRequestLikeError(error);

const sendGeminiRequestWithSignatureFallback = async ({
  client,
  messages,
  options,
  copilotConfiguration,
  lifecycle,
  resolve,
  onFallbackMessages,
  onFallbackClient,
}: {
  client: vscode.LanguageModelChat;
  messages: vscode.LanguageModelChatMessage[];
  options: vscode.LanguageModelChatRequestOptions;
  copilotConfiguration: ReturnType<typeof getCopilotModelConfiguration>;
  lifecycle: LanguageModelRequestLifecycle;
  resolve: typeof getChatModelClient;
  onFallbackMessages?: (messages: vscode.LanguageModelChatMessage[]) => void;
  onFallbackClient?: (client: vscode.LanguageModelChat) => void;
}): Promise<{
  stream: AsyncIterable<unknown>;
  client: vscode.LanguageModelChat;
  dispatchedMessages: vscode.LanguageModelChatMessage[];
}> => {
  const stripped = stripThinkingPartsFromMessages(messages);
  let sent: SentLanguageModelRequest;
  try {
    sent = await sendLanguageModelRequest({
      client,
      messages,
      options,
      copilotConfiguration,
      lifecycle,
      resolve,
    });
  } catch (error) {
    if (!stripped || !isRetryableSignatureError(error)) {
      throw error;
    }
    logger.warn(
      `Gemini request rejected with replayed thoughtSignature; retrying once without thoughtSignatures (${error instanceof Error ? error.message : String(error)})`,
    );
    onFallbackMessages?.(stripped);
    const retried = await sendLanguageModelRequest({
      client,
      messages: stripped,
      options,
      copilotConfiguration,
      lifecycle,
      resolve,
    });
    return {
      stream: retried.response.stream,
      client: retried.client,
      dispatchedMessages: stripped,
    };
  }

  if (!stripped) {
    return {
      stream: sent.response.stream,
      client: sent.client,
      dispatchedMessages: messages,
    };
  }

  // VS Code LM providers can resolve sendRequest and surface HTTP 400 errors on
  // the first stream iteration. Keep the one-shot fallback active until the
  // first chunk is yielded so JSON and SSE both recover cleanly without
  // retrying after any output has started.
  async function* streamWithStartupFallback(): AsyncGenerator<unknown> {
    let yieldedAnyChunk = false;
    try {
      for await (const chunk of sent.response.stream) {
        yieldedAnyChunk = true;
        yield chunk;
      }
      return;
    } catch (error) {
      if (
        yieldedAnyChunk ||
        lifecycle.signal.aborted ||
        !isRetryableSignatureError(error)
      ) {
        throw error;
      }
      logger.warn(
        `Gemini stream rejected with replayed thoughtSignature before first chunk; retrying once without thoughtSignatures (${error instanceof Error ? error.message : String(error)})`,
      );
    }

    onFallbackMessages?.(stripped!);
    const retried = await sendLanguageModelRequest({
      client: sent.client,
      messages: stripped!,
      options,
      copilotConfiguration,
      lifecycle,
      resolve,
    });
    onFallbackClient?.(retried.client);
    yield* retried.response.stream;
  }

  return {
    stream: streamWithStartupFallback(),
    client: sent.client,
    dispatchedMessages: messages,
  };
};

// ============================================================================
// OpenAPI Route Definitions
// ============================================================================

const generateContentRoute = createRoute({
  method: "post",
  path: "/v1beta/models/:modelWithMethod{[^/\\:]+\\:generateContent}",
  tags: ["Google Gemini API"],
  summary: "Generate content with Gemini-compatible API",
  description:
    "Generate content using the Gemini-compatible API interface, powered by VSCode Language Models. Always returns non-streaming responses.",
  request: {
    params: z.object({
      modelWithMethod: z
        .string()
        .describe(
          "Model ID with method (e.g., gemini-2.5-pro:generateContent)",
        ),
    }),
    body: {
      content: {
        "application/json": {
          // Skip schema validation to support API schema changes without requiring immediate updates.
          schema: z
            .object()
            .describe(
              "Gemini GenerateContent request body. See https://ai.google.dev/api/generate-content#request-body for schema details.",
            ),
        },
      },
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          // Skip schema validation to support API schema changes without requiring immediate updates.
          schema: z
            .object()
            .describe(
              "Gemini GenerateContent response body. See https://ai.google.dev/api/generate-content#v1beta.GenerateContentResponse for schema details.",
            ),
        },
      },
      description: "Successfully generated content (non-streaming)",
    },
    400: {
      content: {
        "application/json": {
          schema: GeminiErrorResponseSchema,
        },
      },
      description: "Bad request - invalid parameters",
    },
    404: {
      content: {
        "application/json": {
          schema: GeminiErrorResponseSchema,
        },
      },
      description: "Model not found",
    },
    499: {
      description: "Client disconnected before the response completed",
    },
    500: {
      content: {
        "application/json": {
          schema: GeminiErrorResponseSchema,
        },
      },
      description: "Internal server error",
    },
    504: {
      content: {
        "application/json": {
          schema: GeminiErrorResponseSchema,
        },
      },
      description:
        "Gateway timeout - language model request exceeded 10 minutes",
    },
  },
});

const streamGenerateContentRoute = createRoute({
  method: "post",
  path: "/v1beta/models/:modelWithMethod{[^/\\:]+\\:streamGenerateContent}",
  tags: ["Google Gemini API"],
  summary: "Stream generate content with Gemini-compatible API",
  description:
    "Stream generate content using the Gemini-compatible API interface, powered by VSCode Language Models. Always returns Server-Sent Events stream.",
  request: {
    params: z.object({
      modelWithMethod: z
        .string()
        .describe(
          "Model ID with method (e.g., gemini-2.5-pro:streamGenerateContent)",
        ),
    }),
    body: {
      content: {
        "application/json": {
          // Skip schema validation to support API schema changes without requiring immediate updates.
          schema: z
            .object()
            .describe(
              "Gemini GenerateContent request body. See https://ai.google.dev/api/generate-content#request-body_1 for schema details.",
            ),
        },
      },
    },
  },
  responses: {
    200: {
      content: {
        "text/event-stream": {
          schema: z
            .string()
            .describe(
              "Server-sent events stream for streaming responses. See https://ai.google.dev/api/generate-content#v1beta.GenerateContentResponse for schema details.",
            ),
        },
      },
      description: "Successfully generated content stream",
    },
    400: {
      content: {
        "application/json": {
          schema: GeminiErrorResponseSchema,
        },
      },
      description: "Bad request - invalid parameters",
    },
    404: {
      content: {
        "application/json": {
          schema: GeminiErrorResponseSchema,
        },
      },
      description: "Model not found",
    },
    500: {
      content: {
        "application/json": {
          schema: GeminiErrorResponseSchema,
        },
      },
      description: "Internal server error",
    },
  },
});

const countTokensRoute = createRoute({
  method: "post",
  path: "/v1beta/models/:modelWithMethod{[^/\\:]+\\:countTokens}",
  tags: ["Google Gemini API"],
  summary: "Count tokens with Gemini-compatible API",
  description:
    "Count input tokens using the Gemini-compatible API interface, powered by VSCode Language Models.",
  request: {
    params: z.object({
      modelWithMethod: z
        .string()
        .describe("Model ID with method (e.g., gemini-2.5-pro:countTokens)"),
    }),
    body: {
      content: {
        "application/json": {
          // Skip schema validation to support API schema changes without requiring immediate updates.
          schema: z
            .object()
            .describe(
              "Gemini CountTokens request body. See https://ai.google.dev/api/tokens#request-body for schema details.",
            ),
        },
      },
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          // Skip schema validation to support API schema changes without requiring immediate updates.
          schema: z
            .object()
            .describe(
              "Gemini CountTokens response body. See https://ai.google.dev/api/tokens#response-body for schema details.",
            ),
        },
      },
      description: "Successfully counted tokens",
    },
    400: {
      content: {
        "application/json": {
          schema: GeminiErrorResponseSchema,
        },
      },
      description: "Bad request - invalid parameters",
    },
    404: {
      content: {
        "application/json": {
          schema: GeminiErrorResponseSchema,
        },
      },
      description: "Model not found",
    },
    500: {
      content: {
        "application/json": {
          schema: GeminiErrorResponseSchema,
        },
      },
      description: "Internal server error",
    },
  },
});

// ============================================================================
// Route Handlers
// ============================================================================

export interface GeminiRoutesOptions {
  heartbeatIntervalMs?: number;
  requestTimeoutMs?: number;
  resolveChatModelClient?: typeof getChatModelClient;
}

export function registerGeminiRoutes(
  app: OpenAPIHono,
  options: GeminiRoutesOptions = {},
) {
  const resolveChatModelClient =
    options.resolveChatModelClient ?? getChatModelClient;

  // POST /v1beta/models/{model}:generateContent
  app.openapi(generateContentRoute, async (c: Context): Promise<Response> => {
    let rawRequestBody: GenerateContentRequest | undefined;
    let lmChatMessages: vscode.LanguageModelChatMessage[] | undefined;
    let modelId = "";
    let inputTokens = 0;
    let requestLifecycle: LanguageModelRequestLifecycle | undefined;

    try {
      // Parse request
      const { modelWithMethod } = c.req.param();
      modelId = modelWithMethod.split(":")[0]; // Extract model ID from "model:generateContent"
      const requestBody = await c.req.json();
      rawRequestBody = requestBody;

      // 1. Get chat model client
      const { client: initialClient, error: clientError } =
        await resolveChatModelClient(modelId);

      if (clientError) {
        return c.json(
          {
            error: {
              code: 404,
              message: clientError.error.message,
              status: "NOT_FOUND",
            },
          },
          404,
        );
      }
      let client = initialClient!;

      // 2. Prepare request
      requestLifecycle = new LanguageModelRequestLifecycle(
        c.req.raw.signal,
        options.requestTimeoutMs,
      );
      const { vsCodeLmMessages, lmRequestOptions, copilotConfiguration } =
        prepareGeminiRequest({
          client,
          requestBody,
        });
      const preparedMessages = prepareMessagesForLanguageModel(
        client,
        vsCodeLmMessages,
      );
      lmChatMessages = preparedMessages;

      logger.info(
        `→ /v1beta/models/${modelWithMethod} | model: ${
          modelId === client.id ? modelId : `${modelId} → ${client.id}`
        }`,
      );

      // 3. Send request to VSCode LM API
      const cancellationToken = requestLifecycle.token;
      const {
        stream: responseStream,
        client: activeClient,
        dispatchedMessages,
      } = await sendGeminiRequestWithSignatureFallback({
        client,
        messages: preparedMessages,
        options: lmRequestOptions,
        copilotConfiguration,
        lifecycle: requestLifecycle,
        resolve: resolveChatModelClient,
        onFallbackMessages: (messages) => {
          lmChatMessages = messages;
        },
        onFallbackClient: (nextClient) => {
          client = nextClient;
        },
      });
      lmChatMessages = dispatchedMessages;
      client = activeClient;

      // 4. Process response (always non-streaming for generateContent)
      const parts: Part[] = [];
      let accumulatedText = "";
      let responseUsage: GeminiTokenUsage | undefined;
      let pendingLeadingWhitespace = "";
      let hasVisibleOutput = false;
      let hasToolCall = false;
      let pendingThoughtSignature: string | undefined;

      for await (const chunk of interruptibleLanguageModelStream(
        responseStream,
        requestLifecycle,
      )) {
        if (chunk instanceof vscode.LanguageModelTextPart) {
          const text = chunk.value;
          if (!hasVisibleOutput) {
            if (!text.trim()) {
              pendingLeadingWhitespace += text;
              continue;
            }
            const combined = pendingLeadingWhitespace + text;
            pendingLeadingWhitespace = "";
            hasVisibleOutput = true;
            parts.push({ text: combined });
            accumulatedText += combined;
          } else {
            parts.push({ text });
            accumulatedText += text;
          }
        } else if (chunk instanceof vscode.LanguageModelToolCallPart) {
          // Discard pre-tool whitespace-only filler (e.g. "\n" or Copilot's
          // pre-tool spacer " ") so tool-call turns stay clean.
          pendingLeadingWhitespace = "";
          hasVisibleOutput = true;
          const attachSignature = !hasToolCall && pendingThoughtSignature;
          const functionCallPart: Part = {
            functionCall: {
              id: chunk.callId,
              name: chunk.name,
              args: chunk.input as Record<string, unknown>,
            },
            ...(attachSignature ? { thoughtSignature: attachSignature } : {}),
          };
          if (attachSignature) {
            pendingThoughtSignature = undefined;
          }
          hasToolCall = true;
          parts.push(functionCallPart);
          accumulatedText += JSON.stringify(chunk);
        } else if (isThinkingPart(chunk)) {
          const signature = thinkingToGeminiThoughtSignature(chunk);
          if (signature) {
            pendingThoughtSignature = signature;
          }
        } else if (chunk instanceof vscode.LanguageModelDataPart) {
          responseUsage = extractGeminiUsage(chunk) ?? responseUsage;
        }
      }

      // Emit trailing thoughtSignature only when the turn produced visible
      // output. When a signature arrives after tool calls, attach it to the
      // first functionCall part (matching Gemini's documented wire shape);
      // otherwise append a trailing signature carrier for text-only turns.
      // Dropping whitespace-only turns lets clients such as Antigravity CLI
      // trigger their empty-output retry.
      if (
        !hasVisibleOutput &&
        (pendingLeadingWhitespace || pendingThoughtSignature)
      ) {
        logger.debug(
          `/v1beta/models/${modelWithMethod} | dropped empty/whitespace-only turn (whitespace=${pendingLeadingWhitespace.length}, thoughtSignature=${Boolean(pendingThoughtSignature)})`,
        );
      } else if (hasVisibleOutput && pendingThoughtSignature) {
        const firstCallPart = parts.find(
          (part) => part.functionCall !== undefined,
        );
        if (firstCallPart && !firstCallPart.thoughtSignature) {
          firstCallPart.thoughtSignature = pendingThoughtSignature;
        } else {
          parts.push({
            text: "",
            thoughtSignature: pendingThoughtSignature,
          });
        }
      }

      const usageMetadata =
        responseUsage ??
        (await requestLifecycle.waitFor(
          getFallbackGeminiUsage({
            accumulatedText,
            cancellationToken,
            client,
            requestBody,
          }),
        ));
      inputTokens = usageMetadata.promptTokenCount;

      const geminiResponse: GenerateContentResponse = {
        candidates: [
          {
            content: {
              parts,
              role: "model",
            },
            finishReason: "STOP" as FinishReason,
            index: 0,
          },
        ],
        usageMetadata,
        modelVersion: client.id,
      };

      logger.debug("generateContent response:");
      logger.debug(JSON.stringify(geminiResponse, null, 2));
      logger.info(
        `← /v1beta/models/${modelWithMethod} | input: ${usageMetadata.promptTokenCount} | cache_read: ${usageMetadata.cachedContentTokenCount} | output: ${usageMetadata.candidatesTokenCount} | thoughts: ${usageMetadata.thoughtsTokenCount}`,
      );

      requestLifecycle.dispose();
      return c.json(geminiResponse, 200);
    } catch (error) {
      requestLifecycle?.dispose();

      if (error instanceof LanguageModelRequestTimeoutError) {
        logger.error(`✕ /v1beta/models/${modelId}:generateContent |`, error);
        return c.json(
          {
            error: {
              code: 504,
              message: error.message,
              status: "DEADLINE_EXCEEDED",
            },
          },
          504,
        );
      }

      if (error instanceof LanguageModelClientDisconnectedError) {
        logger.info(
          `/v1beta/models/${modelId}:generateContent | client disconnected`,
        );
        return new Response(null, { status: 499 });
      }

      logger.error(`✕ /v1beta/models/${modelId}:generateContent |`, error);

      const logFilePath = await handleErrorWithLogging({
        requestBody: rawRequestBody,
        inputTokens,
        lmChatMessages,
        error,
        endpoint: `/api/gemini/v1beta/models/${modelId}:generateContent`,
        modelId,
      });

      return c.json(
        {
          error: {
            code: 500,
            message:
              error instanceof Error ? error.message : "Internal server error",
            status: "INTERNAL_ERROR",
            log_file: logFilePath,
          },
        },
        500,
      );
    }
  });

  // POST /v1beta/models/{model}:streamGenerateContent
  app.openapi(
    streamGenerateContentRoute,
    async (c: Context): Promise<Response> => {
      let rawRequestBody: GenerateContentRequest | undefined;
      let lmChatMessages: vscode.LanguageModelChatMessage[] | undefined;
      let modelId = "";
      let inputTokens = 0;
      let requestLifecycle: LanguageModelRequestLifecycle | undefined;

      try {
        // Parse request
        const { modelWithMethod } = c.req.param();
        modelId = modelWithMethod.split(":")[0]; // Extract model ID from "model:streamGenerateContent"
        const requestBody = await c.req.json();
        rawRequestBody = requestBody;

        // 1. Get chat model client
        const { client: initialClient, error: clientError } =
          await resolveChatModelClient(modelId);

        if (clientError) {
          return c.json(
            {
              error: {
                code: 404,
                message: clientError.error.message,
                status: "NOT_FOUND",
              },
            },
            404,
          );
        }
        let client = initialClient!;

        // 2. Prepare request
        requestLifecycle = new LanguageModelRequestLifecycle(
          c.req.raw.signal,
          options.requestTimeoutMs,
        );
        const { vsCodeLmMessages, lmRequestOptions, copilotConfiguration } =
          prepareGeminiRequest({
            client,
            requestBody,
          });
        const preparedMessages = prepareMessagesForLanguageModel(
          client,
          vsCodeLmMessages,
        );
        lmChatMessages = preparedMessages;

        logger.info(
          `→ /v1beta/models/${modelWithMethod} | model: ${
            modelId === client.id ? modelId : `${modelId} → ${client.id}`
          }`,
        );

        // 3. Send request to VSCode LM API
        const cancellationToken = requestLifecycle.token;
        const {
          stream: responseStream,
          client: activeClient,
          dispatchedMessages,
        } = await sendGeminiRequestWithSignatureFallback({
          client,
          messages: preparedMessages,
          options: lmRequestOptions,
          copilotConfiguration,
          lifecycle: requestLifecycle,
          resolve: resolveChatModelClient,
          onFallbackMessages: (messages) => {
            lmChatMessages = messages;
          },
          onFallbackClient: (nextClient) => {
            client = nextClient;
          },
        });
        lmChatMessages = dispatchedMessages;
        client = activeClient;

        // 4. Always stream the response
        return streamSSE(
          c,
          async (stream) => {
            let accumulatedText = "";
            let responseUsage: GeminiTokenUsage | undefined;
            let pendingLeadingWhitespace = "";
            let hasVisibleOutput = false;
            let hasToolCall = false;
            let pendingThoughtSignature: string | undefined;

            for await (const chunk of withSseHeartbeat(
              interruptibleLanguageModelStream(
                responseStream,
                requestLifecycle!,
              ),
              options.heartbeatIntervalMs,
            )) {
              if (chunk === SSE_HEARTBEAT) {
                // An empty SSE event. The JS Google Gen AI SDK stalls on SSE
                // comments, and the Go SDK (Antigravity CLI) splits events on
                // "\n\n", so a single "\n" left the next event prefixed with a
                // newline it rejects as an invalid chunk.
                await requestLifecycle!.waitFor(stream.write("\n\n"));
                continue;
              }

              if (chunk instanceof vscode.LanguageModelTextPart) {
                let text = chunk.value;
                if (!hasVisibleOutput) {
                  if (!text.trim()) {
                    pendingLeadingWhitespace += text;
                    continue;
                  }
                  text = pendingLeadingWhitespace + text;
                  pendingLeadingWhitespace = "";
                  hasVisibleOutput = true;
                }
                accumulatedText += text;

                // Send streaming chunk
                const streamChunk: GenerateContentResponse = {
                  candidates: [
                    {
                      content: {
                        parts: [{ text }],
                        role: "model",
                      },
                      index: 0,
                    },
                  ],
                };

                await requestLifecycle!.waitFor(
                  stream.writeSSE({
                    data: JSON.stringify(streamChunk),
                  }),
                );
              } else if (chunk instanceof vscode.LanguageModelToolCallPart) {
                pendingLeadingWhitespace = "";
                hasVisibleOutput = true;
                const attachSignature = !hasToolCall && pendingThoughtSignature;
                const functionCallPart: Part = {
                  functionCall: {
                    id: chunk.callId,
                    name: chunk.name,
                    args: chunk.input as Record<string, unknown>,
                  },
                  ...(attachSignature
                    ? { thoughtSignature: attachSignature }
                    : {}),
                };
                if (attachSignature) {
                  pendingThoughtSignature = undefined;
                }
                hasToolCall = true;
                accumulatedText += JSON.stringify(chunk);

                // Send function call chunk
                const streamChunk: GenerateContentResponse = {
                  candidates: [
                    {
                      content: {
                        parts: [functionCallPart],
                        role: "model",
                      },
                      index: 0,
                    },
                  ],
                };

                await requestLifecycle!.waitFor(
                  stream.writeSSE({
                    data: JSON.stringify(streamChunk),
                  }),
                );
              } else if (isThinkingPart(chunk)) {
                const signature = thinkingToGeminiThoughtSignature(chunk);
                if (signature) {
                  pendingThoughtSignature = signature;
                }
              } else if (chunk instanceof vscode.LanguageModelDataPart) {
                responseUsage = extractGeminiUsage(chunk) ?? responseUsage;
              }
            }

            // Send final chunk with usage metadata (and any trailing
            // thoughtSignature when the turn produced visible output).
            const usageMetadata =
              responseUsage ??
              (await requestLifecycle!.waitFor(
                getFallbackGeminiUsage({
                  accumulatedText,
                  cancellationToken,
                  client,
                  requestBody,
                }),
              ));
            inputTokens = usageMetadata.promptTokenCount;

            if (
              !hasVisibleOutput &&
              (pendingLeadingWhitespace || pendingThoughtSignature)
            ) {
              logger.debug(
                `/v1beta/models/${modelWithMethod} (stream) | dropped empty/whitespace-only turn (whitespace=${pendingLeadingWhitespace.length}, thoughtSignature=${Boolean(pendingThoughtSignature)})`,
              );
            }

            const finalChunk: GenerateContentResponse = {
              candidates: [
                {
                  ...(hasVisibleOutput && pendingThoughtSignature
                    ? {
                        content: {
                          parts: [
                            {
                              text: "",
                              thoughtSignature: pendingThoughtSignature,
                            },
                          ],
                          role: "model",
                        },
                      }
                    : !hasVisibleOutput
                      ? {
                          content: {
                            parts: [],
                            role: "model",
                          },
                        }
                      : {}),
                  finishReason: "STOP" as FinishReason,
                  index: 0,
                },
              ],
              usageMetadata,
              modelVersion: client.id,
            };

            await requestLifecycle!.waitFor(
              stream.writeSSE({
                data: JSON.stringify(finalChunk),
              }),
            );

            logger.info(
              `← /v1beta/models/${modelWithMethod} (stream) | input: ${usageMetadata.promptTokenCount} | cache_read: ${usageMetadata.cachedContentTokenCount} | output: ${usageMetadata.candidatesTokenCount} | thoughts: ${usageMetadata.thoughtsTokenCount}`,
            );
            requestLifecycle?.dispose();
          },
          async (error, stream) => {
            if (error instanceof LanguageModelClientDisconnectedError) {
              logger.info(
                `/v1beta/models/${modelWithMethod} | client disconnected`,
              );
              requestLifecycle?.dispose();
              await stream.close();
              return;
            }

            logger.error(
              `✕ /v1beta/models/${modelWithMethod} (stream) |`,
              error,
            );

            // Send final chunk with error finish reason
            const errorChunk: GenerateContentResponse = {
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: String(error),
                      },
                    ],
                    role: "model",
                  },
                  finishReason: "OTHER" as FinishReason,
                  index: 0,
                },
              ],
              usageMetadata: {
                promptTokenCount: inputTokens,
                cachedContentTokenCount: 0,
                candidatesTokenCount: 0,
                totalTokenCount: inputTokens,
              },
              modelVersion: client.id,
            };

            try {
              await stream.writeSSE({
                data: JSON.stringify(errorChunk),
              });
            } finally {
              requestLifecycle?.dispose();
              await stream.close();
            }
          },
        );
      } catch (error) {
        requestLifecycle?.dispose();

        if (error instanceof LanguageModelRequestTimeoutError) {
          logger.error(
            `✕ /v1beta/models/${modelId}:streamGenerateContent |`,
            error,
          );
          return c.json(
            {
              error: {
                code: 504,
                message: error.message,
                status: "DEADLINE_EXCEEDED",
              },
            },
            504,
          );
        }

        if (error instanceof LanguageModelClientDisconnectedError) {
          logger.info(
            `/v1beta/models/${modelId}:streamGenerateContent | client disconnected`,
          );
          return new Response(null, { status: 499 });
        }

        logger.error(
          `✕ /v1beta/models/${modelId}:streamGenerateContent |`,
          error,
        );

        const logFilePath = await handleErrorWithLogging({
          requestBody: rawRequestBody,
          inputTokens,
          lmChatMessages,
          error,
          endpoint: `/api/gemini/v1beta/models/${modelId}:streamGenerateContent`,
          modelId,
        });

        return c.json(
          {
            error: {
              code: 500,
              message:
                error instanceof Error
                  ? error.message
                  : "Internal server error",
              status: "INTERNAL_ERROR",
              log_file: logFilePath,
            },
          },
          500,
        );
      }
    },
  );

  // POST /v1beta/models/{model}:countTokens
  app.openapi(countTokensRoute, async (c: Context) => {
    let modelId = "";
    let cancellationTokenSource: vscode.CancellationTokenSource | undefined;
    try {
      // Parse request
      const { modelWithMethod } = c.req.param();
      modelId = modelWithMethod.split(":")[0]; // Extract model ID from "model:countTokens"
      const requestBody = await c.req.json();

      // 1. Get chat model client
      const { client, error: clientError } =
        await resolveChatModelClient(modelId);

      if (clientError) {
        return c.json(
          {
            error: {
              code: 404,
              message: clientError.error.message,
              status: "NOT_FOUND",
            },
          },
          404,
        );
      }

      // 2. Count tokens using the simple fallback path. countTokens has no
      // response stream, so no real Copilot usage metadata is available.
      cancellationTokenSource = new vscode.CancellationTokenSource();
      const inputTokenCount = await client.countTokens(
        JSON.stringify(requestBody),
        cancellationTokenSource.token,
      );
      cancellationTokenSource.dispose();

      logger.info(
        `→ /v1beta/models/${modelWithMethod} | model: ${
          modelId === client.id ? modelId : `${modelId} → ${client.id}`
        } | input: ${inputTokenCount}`,
      );

      return c.json(
        {
          totalTokens: inputTokenCount,
          ...(requestBody.cachedContent ? { cachedContentTokenCount: 0 } : {}),
        },
        200,
      );
    } catch (error) {
      cancellationTokenSource?.dispose();
      logger.error(`✕ /v1beta/models/${modelId}:countTokens |`, error);
      return c.json(
        {
          error: {
            code: 500,
            message:
              error instanceof Error ? error.message : "Internal server error",
            status: "INTERNAL_ERROR",
          },
        },
        500,
      );
    }
  });
}
