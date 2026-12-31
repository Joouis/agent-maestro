import Anthropic from "@anthropic-ai/sdk";
import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import { Context } from "hono";
import { streamSSE } from "hono/streaming";
import * as vscode from "vscode";

import {
  chatModelsCache,
  getChatModelClient,
  getCopilotModelConfiguration,
  withCopilotConfiguration,
} from "../../utils/chatModels";
import { logger } from "../../utils/logger";
import { AnthropicErrorResponseSchema } from "../schemas/anthropic";
import {
  type AnthropicTokenUsage,
  convertAnthropicMessagesToVSCode,
  convertAnthropicSystemToVSCode,
  extractAnthropicUsage,
} from "../utils/anthropic";
import {
  createAnthropicModelsResponse,
  findAnthropicModelById,
} from "../utils/anthropicModels";
import {
  AnthropicRequestValidationError,
  prepareAnthropicTools,
} from "../utils/anthropicWebSearch";
import { handleErrorWithLogging } from "../utils/errorDiagnostics";
import { isResponseTooLongError } from "../utils/languageModelErrors";
import {
  prepareMessagesForLanguageModel,
  sendLanguageModelRequest,
} from "../utils/languageModelRequest";
import {
  LANGUAGE_MODEL_REQUEST_TIMEOUT_MS,
  LanguageModelClientDisconnectedError,
  LanguageModelRequestLifecycle,
  LanguageModelRequestTimeoutError,
  interruptibleLanguageModelStream,
} from "../utils/languageModelRequestLifecycle";
import { SSE_HEARTBEAT, withSseHeartbeat } from "../utils/sseHeartbeat";
import {
  WEB_SEARCH_PROVIDER_TIMEOUT_MS,
  WebSearchProvider,
} from "../webSearch/webSearchProvider";
import { handleAnthropicWebSearch } from "./anthropicWebSearchHandler";

const prepareAnthropicMessages = async ({
  requestBody,
}: {
  requestBody: Anthropic.Messages.MessageCreateParams;
}) => {
  const { system, messages } = requestBody;

  const vsCodeLmMessages: vscode.LanguageModelChatMessage[] = [
    ...convertAnthropicSystemToVSCode(system),
    ...convertAnthropicMessagesToVSCode(messages),
  ];

  return {
    vsCodeLmMessages,
  };
};

// OpenAPI route definition
const messagesRoute = createRoute({
  method: "post",
  path: "/v1/messages",
  tags: ["Anthropic API"],
  summary: "Create a message with Anthropic-compatible API",
  description:
    "Create a message using the Anthropic-compatible API interface, powered by VSCode Language Models. Supports both streaming and non-streaming responses.",
  request: {
    body: {
      content: {
        "application/json": {
          // Skip schema validation to support API schema changes without requiring immediate updates.
          schema: z
            .object()
            .describe(
              "Anthropic Messages API request body. See https://docs.anthropic.com/en/api/messages for schema details.",
            ),
        },
      },
    },
    description: "Message creation parameters",
  },
  responses: {
    200: {
      content: {
        "application/json": {
          // Skip schema validation to support API schema changes without requiring immediate updates.
          schema: z
            .object()
            .describe(
              "Anthropic Messages API response body. See https://docs.anthropic.com/en/api/messages for schema details.",
            ),
        },
        "text/event-stream": {
          schema: z
            .string()
            .describe("Server-sent events stream for streaming responses"),
        },
      },
      description: "Successfully created message",
    },
    400: {
      content: {
        "application/json": {
          schema: AnthropicErrorResponseSchema,
        },
      },
      description: "Bad request - invalid parameters",
    },
    404: {
      content: {
        "application/json": {
          schema: AnthropicErrorResponseSchema,
        },
      },
      description: "Model not found",
    },
    500: {
      content: {
        "application/json": {
          schema: AnthropicErrorResponseSchema,
        },
      },
      description: "Internal server error",
    },
    504: {
      content: {
        "application/json": {
          schema: AnthropicErrorResponseSchema,
        },
      },
      description:
        "Gateway timeout - language model request exceeded 10 minutes",
    },
  },
});

const countTokensRoute = createRoute({
  method: "post",
  path: "/v1/messages/count_tokens",
  tags: ["Anthropic API"],
  summary: "Count input tokens for Anthropic-compatible messages",
  description:
    "Count the input tokens for messages using the Anthropic-compatible API interface, powered by VSCode Language Models.",
  request: {
    body: {
      content: {
        "application/json": {
          // Skip schema validation to support API schema changes without requiring immediate updates.
          schema: z
            .object()
            .describe(
              "Anthropic Messages API request body. See https://docs.claude.com/en/api/messages-count-tokens for schema details.",
            ),
        },
      },
    },
    description: "Message parameters for token counting",
  },
  responses: {
    200: {
      content: {
        "application/json": {
          // Skip schema validation to support API schema changes without requiring immediate updates.
          schema: z
            .object()
            .describe(
              "Anthropic Messages API response body. See https://docs.claude.com/en/api/messages-count-tokens for schema details.",
            ),
        },
      },
      description: "Successfully counted input tokens",
    },
    400: {
      content: {
        "application/json": {
          schema: AnthropicErrorResponseSchema,
        },
      },
      description: "Bad request - invalid parameters",
    },
    404: {
      content: {
        "application/json": {
          schema: AnthropicErrorResponseSchema,
        },
      },
      description: "Model not found",
    },
    500: {
      content: {
        "application/json": {
          schema: AnthropicErrorResponseSchema,
        },
      },
      description: "Internal server error",
    },
  },
});

const modelsRoute = createRoute({
  method: "get",
  path: "/v1/models",
  tags: ["Anthropic API"],
  summary: "List Anthropic-compatible models",
  description:
    "List all models available through VS Code Language Models using an Anthropic-compatible response shape.",
  responses: {
    200: {
      content: {
        "application/json": {
          // Skip schema validation to support API schema changes without requiring immediate updates.
          schema: z
            .object()
            .describe(
              "Anthropic Models API response body. See https://docs.anthropic.com/en/api/models-list for schema details.",
            ),
        },
      },
      description: "Successfully listed models",
    },
    500: {
      content: {
        "application/json": {
          schema: AnthropicErrorResponseSchema,
        },
      },
      description: "Internal server error",
    },
  },
});

const modelRoute = createRoute({
  method: "get",
  path: "/v1/models/{model_id}",
  tags: ["Anthropic API"],
  summary: "Retrieve an Anthropic-compatible model",
  description:
    "Retrieve one model available through VS Code Language Models using an Anthropic-compatible response shape.",
  request: {
    params: z.object({
      model_id: z.string().describe("Model identifier"),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          // Skip schema validation to support API schema changes without requiring immediate updates.
          schema: z
            .object()
            .describe(
              "Anthropic Models API response body. See https://docs.anthropic.com/en/api/models-retrieve for schema details.",
            ),
        },
      },
      description: "Successfully retrieved model",
    },
    404: {
      content: {
        "application/json": {
          schema: AnthropicErrorResponseSchema,
        },
      },
      description: "Model not found",
    },
    500: {
      content: {
        "application/json": {
          schema: AnthropicErrorResponseSchema,
        },
      },
      description: "Internal server error",
    },
  },
});

export interface AnthropicRoutesOptions {
  heartbeatIntervalMs?: number;
  providerTimeoutMs?: number;
  requestTimeoutMs?: number;
  resolveChatModelClient?: typeof getChatModelClient;
  webSearchProvider?: WebSearchProvider;
}

export function registerAnthropicRoutes(
  app: OpenAPIHono,
  options: AnthropicRoutesOptions = {},
) {
  const requestTimeoutMs =
    options.requestTimeoutMs ?? LANGUAGE_MODEL_REQUEST_TIMEOUT_MS;
  const resolveChatModelClient =
    options.resolveChatModelClient ?? getChatModelClient;
  const providerTimeoutMs =
    options.providerTimeoutMs ?? WEB_SEARCH_PROVIDER_TIMEOUT_MS;
  // GET /v1/models - Anthropic-compatible models endpoint
  app.openapi(modelsRoute, async (c) => {
    try {
      logger.info("Fetching Anthropic-compatible models from VS Code LM API");
      const models = await chatModelsCache.getChatModels();
      const response = createAnthropicModelsResponse(models);
      logger.info(`Retrieved ${response.data.length} Anthropic models`);
      return c.json(response, 200);
    } catch (error) {
      logger.error("Error fetching Anthropic-compatible models:", error);
      return c.json(
        {
          error: {
            message:
              error instanceof Error ? error.message : "Failed to fetch models",
            type: "api_error",
          },
        },
        500,
      );
    }
  });

  // GET /v1/models/{model_id} - Anthropic-compatible model retrieval endpoint
  app.openapi(modelRoute, async (c) => {
    const { model_id: modelId } = c.req.valid("param");

    try {
      logger.info(`Fetching Anthropic-compatible model: ${modelId}`);
      const models = await chatModelsCache.getChatModels();
      const model = findAnthropicModelById(models, modelId);

      if (!model) {
        return c.json(
          {
            error: {
              message: `Model '${modelId}' not found`,
              type: "not_found_error",
            },
          },
          404,
        );
      }

      return c.json(model, 200);
    } catch (error) {
      logger.error("Error fetching Anthropic-compatible model:", error);
      return c.json(
        {
          error: {
            message:
              error instanceof Error ? error.message : "Failed to fetch model",
            type: "api_error",
          },
        },
        500,
      );
    }
  });

  // POST /v1/messages - Anthropic-compatible messages endpoint
  app.openapi(messagesRoute, async (c: Context): Promise<Response> => {
    let effectiveModelId = "";
    let rawRequestBody;
    let lmChatMessages: vscode.LanguageModelChatMessage[] | undefined;
    let requestLifecycle: LanguageModelRequestLifecycle | undefined;

    try {
      // Parse request body
      const requestBody =
        (await c.req.json()) as Anthropic.Messages.MessageCreateParams;
      rawRequestBody = requestBody;
      const {
        model,
        system,
        messages,
        tools,
        tool_choice,
        output_config,
        ...msgCreateParams
      } = requestBody;
      if (typeof model !== "string" || !model) {
        return c.json(
          {
            type: "error",
            error: {
              type: "invalid_request_error",
              message: "model: Field required",
            },
          },
          400,
        );
      }
      const preparedTools = prepareAnthropicTools({
        tools,
        toolChoice: tool_choice,
        messages,
        serverWebSearchAvailable: options.webSearchProvider !== undefined,
      });
      // 1. Get chat model client (handles model mapping internally)
      const { client: initialClient, error: clientError } =
        await resolveChatModelClient(model);

      if (initialClient) {
        effectiveModelId = initialClient.id;
      }

      if (clientError) {
        return c.json(clientError, 404);
      }

      let client = initialClient!;

      // 3. Map Anthropic messages to VS Code LM API messages
      const { vsCodeLmMessages } = await prepareAnthropicMessages({
        requestBody,
      });
      const preparedMessages = prepareMessagesForLanguageModel(
        client,
        vsCodeLmMessages,
      );
      lmChatMessages = preparedMessages;
      requestLifecycle = new LanguageModelRequestLifecycle(
        c.req.raw.signal,
        requestTimeoutMs,
      );
      const cancellationToken = requestLifecycle.token;
      logger.info(
        `→ /v1/messages | model: ${
          model === effectiveModelId ? model : `${model} → ${effectiveModelId}`
        }`,
      );

      // 4. Build VS Code Language Model request options
      // Copilot Chat checks its private _enableThinking flag before applying Claude's effort.
      const rawThinkingType = msgCreateParams.thinking?.type;
      const thinkingType =
        typeof rawThinkingType === "string" ? rawThinkingType.trim() : "";
      const lmRequestOptions: vscode.LanguageModelChatRequestOptions = {
        justification:
          "Anthropic-compatible /v1/messages endpoint with streaming support using VS Code Language Model API",
        modelOptions:
          thinkingType && thinkingType !== "disabled"
            ? { ...msgCreateParams, _enableThinking: true }
            : msgCreateParams,
        tools: preparedTools.tools,
        toolMode: preparedTools.toolMode,
      };
      const copilotConfiguration = getCopilotModelConfiguration({
        reasoningEffort: output_config?.effort,
      });
      const configuredRequestOptions = withCopilotConfiguration(
        client,
        lmRequestOptions,
        copilotConfiguration,
      );

      if (preparedTools.usesWebSearchLoop) {
        return await handleAnthropicWebSearch({
          c,
          client,
          heartbeatIntervalMs: options.heartbeatIntervalMs,
          lifecycle: requestLifecycle,
          maxTokens: requestBody.max_tokens,
          messages: preparedMessages,
          model: client.id,
          preparedTools,
          provider: options.webSearchProvider!,
          providerTimeoutMs,
          requestOptions: configuredRequestOptions,
          stream: msgCreateParams.stream,
        });
      }

      // 5. Send request to the VS Code LM API
      const sent = await sendLanguageModelRequest({
        client,
        messages: preparedMessages,
        options: lmRequestOptions,
        copilotConfiguration,
        lifecycle: requestLifecycle,
        resolve: resolveChatModelClient,
      });
      const response = sent.response;
      client = sent.client;

      const getFallbackUsage = async (
        accumulatedText: string,
      ): Promise<AnthropicTokenUsage> => {
        const inputTokenCount = await requestLifecycle!.waitFor(
          client.countTokens(JSON.stringify(requestBody), cancellationToken),
        );
        const outputTokenCount = accumulatedText
          ? await requestLifecycle!.waitFor(
              client.countTokens(accumulatedText, cancellationToken),
            )
          : 1;

        return {
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          input_tokens: inputTokenCount,
          output_tokens: outputTokenCount,
        };
      };

      // 6. Non-streaming response: collect content blocks using unified approach
      if (!msgCreateParams.stream) {
        const content: Anthropic.Messages.ContentBlock[] = [];
        let accumulatedText = "";
        let responseUsage: AnthropicTokenUsage | undefined;
        let stopReason: Anthropic.Messages.StopReason = "end_turn";

        try {
          for await (const chunk of interruptibleLanguageModelStream(
            response.stream,
            requestLifecycle,
          )) {
            if (chunk instanceof vscode.LanguageModelTextPart) {
              let lastBlock = content.at(-1);
              if (!lastBlock || lastBlock.type !== "text") {
                lastBlock = { type: "text", text: "", citations: null };
                content.push(lastBlock);
              }
              lastBlock.text += chunk.value;
              accumulatedText += chunk.value;
            } else if (chunk instanceof vscode.LanguageModelToolCallPart) {
              content.push({
                type: "tool_use",
                id: chunk.callId,
                caller: { type: "direct" },
                name: chunk.name,
                input: chunk.input,
              });

              accumulatedText += JSON.stringify(chunk);
            } else if (chunk instanceof vscode.LanguageModelDataPart) {
              responseUsage = extractAnthropicUsage(chunk) ?? responseUsage;
            }
          }
        } catch (streamError) {
          if (!isResponseTooLongError(streamError)) {
            throw streamError;
          }

          stopReason = "max_tokens";
          logger.warn(
            `/v1/messages | returning truncated response after length error | contentBlocks: ${content.length}`,
          );
        }

        const usage =
          responseUsage ?? (await getFallbackUsage(accumulatedText));

        // https://docs.anthropic.com/en/api/messages#response-id
        const resp: Anthropic.Messages.Message = {
          id: `msg_${Date.now()}`,
          type: "message",
          role: "assistant",
          model: client.id,
          container: null,
          content,
          diagnostics: null,
          stop_details: null,
          stop_reason:
            stopReason === "max_tokens"
              ? "max_tokens"
              : content.some((block) => block.type === "tool_use")
                ? "tool_use"
                : "end_turn",
          stop_sequence: null,
          usage: {
            cache_creation: null,
            cache_creation_input_tokens: usage.cache_creation_input_tokens,
            cache_read_input_tokens: usage.cache_read_input_tokens,
            inference_geo: null,
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            output_tokens_details: null,
            server_tool_use: null,
            service_tier: null,
            speed: null,
          },
          // container: null,
        };

        logger.debug("/v1/messages response:");
        logger.debug(JSON.stringify(resp, null, 2));
        logger.info(
          `← /v1/messages | input: ${usage.input_tokens} | cache_read: ${usage.cache_read_input_tokens} | cache_creation: ${usage.cache_creation_input_tokens} | output: ${usage.output_tokens}`,
        );

        requestLifecycle.dispose();
        return c.json(resp);
      }

      // 7. If streaming, pipe chunks as SSE
      return streamSSE(
        c,
        async (stream) => {
          const writeSSE = async (
            message: Anthropic.Messages.RawMessageStreamEvent,
          ) => {
            await requestLifecycle!.waitFor(
              stream.writeSSE({
                event: message.type,
                data: JSON.stringify(message),
              }),
            );
          };

          await writeSSE({
            type: "message_start",
            message: {
              id: `msg_${Date.now()}`,
              type: "message",
              role: "assistant",
              model: client.id,
              container: null,
              content: [],
              diagnostics: null,
              stop_details: null,
              stop_reason: null,
              stop_sequence: null,
              usage: {
                cache_creation: null,
                input_tokens: 1,
                output_tokens: 1,
                output_tokens_details: null,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 0,
                inference_geo: null,
                server_tool_use: null,
                service_tier: "standard",
                speed: null,
              },
            },
          });

          const contentBlocks: Anthropic.Messages.ContentBlock[] = [];
          let accumulatedText = "";
          let responseUsage: AnthropicTokenUsage | undefined;
          let stopReason: Anthropic.Messages.StopReason = "end_turn";

          try {
            for await (const chunk of withSseHeartbeat(
              interruptibleLanguageModelStream(
                response.stream,
                requestLifecycle!,
              ),
              options.heartbeatIntervalMs,
            )) {
              if (chunk === SSE_HEARTBEAT) {
                await requestLifecycle!.waitFor(
                  stream.writeSSE({
                    event: "ping",
                    data: JSON.stringify({ type: "ping" }),
                  }),
                );
                continue;
              }

              const lastBlock = contentBlocks.at(-1);
              if (chunk instanceof vscode.LanguageModelTextPart) {
                // Stop last non-text block if it exists
                if (lastBlock && lastBlock.type !== "text") {
                  await writeSSE({
                    type: "content_block_stop",
                    index: contentBlocks.length - 1,
                  });
                }

                // Start a new text block
                if (!lastBlock || lastBlock.type !== "text") {
                  contentBlocks.push({
                    type: "text",
                    text: "",
                    citations: null,
                  });
                  await writeSSE({
                    type: "content_block_start",
                    index: contentBlocks.length - 1,
                    content_block: { type: "text", text: "", citations: null },
                  });
                }

                // Append text to the current text block
                (contentBlocks.at(-1) as Anthropic.Messages.TextBlock).text +=
                  chunk.value;
                await writeSSE({
                  type: "content_block_delta",
                  index: contentBlocks.length - 1,
                  delta: { type: "text_delta", text: chunk.value },
                });

                accumulatedText += chunk.value;
              } else if (chunk instanceof vscode.LanguageModelToolCallPart) {
                // Every tool call is a new content block
                if (lastBlock) {
                  await writeSSE({
                    type: "content_block_stop",
                    index: contentBlocks.length - 1,
                  });
                }

                contentBlocks.push({
                  type: "tool_use",
                  id: chunk.callId,
                  caller: { type: "direct" },
                  name: chunk.name,
                  input: chunk.input,
                });

                await writeSSE({
                  type: "content_block_start",
                  index: contentBlocks.length - 1,
                  content_block: {
                    type: "tool_use",
                    id: chunk.callId,
                    caller: { type: "direct" },
                    name: chunk.name,
                    input: {},
                  },
                });

                await writeSSE({
                  type: "content_block_delta",
                  index: contentBlocks.length - 1,
                  delta: {
                    type: "input_json_delta",
                    partial_json: JSON.stringify(chunk.input),
                  },
                });

                accumulatedText += JSON.stringify(chunk);
              } else if (chunk instanceof vscode.LanguageModelDataPart) {
                responseUsage = extractAnthropicUsage(chunk) ?? responseUsage;
              }
            }
          } catch (streamError) {
            if (!isResponseTooLongError(streamError)) {
              throw streamError;
            }

            stopReason = "max_tokens";
            logger.warn(
              `/v1/messages (stream) | returning truncated response after length error | contentBlocks: ${contentBlocks.length}`,
            );
          }

          logger.debug("/v1/messages streamed content block responses:");
          logger.debug(JSON.stringify(contentBlocks, null, 2));

          // Finalize last content block if it exists
          if (contentBlocks.length > 0) {
            await writeSSE({
              type: "content_block_stop",
              index: contentBlocks.length - 1,
            });
          }

          const usage =
            responseUsage ?? (await getFallbackUsage(accumulatedText));

          await writeSSE({
            type: "message_delta",
            delta: {
              container: null,
              stop_details: null,
              stop_reason:
                stopReason === "max_tokens"
                  ? "max_tokens"
                  : contentBlocks.some((block) => block.type === "tool_use")
                    ? "tool_use"
                    : "end_turn",
              stop_sequence: null,
            },
            usage: {
              input_tokens: usage.input_tokens,
              output_tokens: usage.output_tokens,
              output_tokens_details: null,
              cache_creation_input_tokens: usage.cache_creation_input_tokens,
              cache_read_input_tokens: usage.cache_read_input_tokens,
              server_tool_use: null,
            },
          });

          await writeSSE({ type: "message_stop" });

          logger.info(
            `← /v1/messages (stream) | input: ${usage.input_tokens} | cache_read: ${usage.cache_read_input_tokens} | cache_creation: ${usage.cache_creation_input_tokens} | output: ${usage.output_tokens}`,
          );
          requestLifecycle?.dispose();
        },
        async (error, stream) => {
          if (error instanceof LanguageModelClientDisconnectedError) {
            logger.info("/v1/messages | client disconnected");
            requestLifecycle?.dispose();
            await stream.close();
            return;
          }

          if (error instanceof LanguageModelRequestTimeoutError) {
            logger.error("✕ /v1/messages |", error);
            try {
              await stream.writeSSE({
                event: "error",
                data: JSON.stringify({
                  type: "error",
                  error: {
                    type: "timeout_error",
                    message: error.message,
                  },
                  request_id: null,
                }),
              });
            } finally {
              requestLifecycle?.dispose();
              await stream.close();
            }
            return;
          }

          logger.error("✕ /v1/messages |", error);
          requestLifecycle?.dispose();
        },
      );
    } catch (error) {
      requestLifecycle?.dispose();

      if (error instanceof AnthropicRequestValidationError) {
        return c.json(
          {
            error: {
              message: error.message,
              type: "invalid_request_error",
              code: error.code,
            },
          },
          400,
        );
      }

      if (error instanceof LanguageModelRequestTimeoutError) {
        logger.error("✕ /v1/messages |", error);
        return c.json(
          {
            error: {
              message: error.message,
              type: "timeout_error",
            },
          },
          504,
        );
      }

      if (error instanceof LanguageModelClientDisconnectedError) {
        logger.info("/v1/messages | client disconnected");
        return new Response(null, { status: 499 });
      }

      logger.error("✕ /v1/messages |", error);

      const logFilePath = await handleErrorWithLogging({
        requestBody: rawRequestBody,
        lmChatMessages,
        error,
        endpoint: "/api/anthropic/v1/messages",
        modelId: effectiveModelId,
      });

      const errorMessage =
        error instanceof Error ? error.message : JSON.stringify(error);

      const isModelNotSupportedError = errorMessage.includes(
        "model_not_supported",
      );

      let hintMessage: string | undefined;

      if (isModelNotSupportedError) {
        hintMessage =
          "This error may be caused by network connectivity issues. Try these steps: 1. Check your network connection and VPN settings; 2. Reload VS Code to refresh the model cache (Cmd/Ctrl+R or Cmd/Ctrl+Shift+P > 'Developer: Reload Window').";
      }

      return c.json(
        {
          error: {
            message: errorMessage,
            type: "internal_server_error",
            log_file: logFilePath,
            ...(hintMessage && { hint: hintMessage }),
          },
        },
        500,
      );
    }
  });

  // POST /v1/messages/count_tokens - Count input tokens
  app.openapi(countTokensRoute, async (c: Context) => {
    const cancellationTokenSource = new vscode.CancellationTokenSource();
    try {
      const requestBody =
        (await c.req.json()) as Anthropic.Messages.MessageCreateParams;
      if (typeof requestBody.model !== "string" || !requestBody.model) {
        return c.json(
          {
            type: "error",
            error: {
              type: "invalid_request_error",
              message: "model: Field required",
            },
          },
          400,
        );
      }
      const { client, error: clientError } = await resolveChatModelClient(
        requestBody.model,
      );

      if (clientError) {
        return c.json(clientError, 404);
      }
      const inputTokenCount = await client.countTokens(
        JSON.stringify(requestBody),
        cancellationTokenSource.token,
      );

      return c.json(
        {
          input_tokens: inputTokenCount,
        },
        200,
      );
    } catch (error) {
      logger.error("Anthropic API token count request failed:", error);

      return c.json(
        {
          error: {
            message:
              error instanceof Error ? error.message : JSON.stringify(error),
            type: "internal_server_error",
          },
        },
        500,
      );
    } finally {
      cancellationTokenSource.dispose();
    }
  });
}
