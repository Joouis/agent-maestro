import { OpenAPIHono } from "@hono/zod-openapi";
import * as assert from "assert";
import { encode } from "jpeg-js";
import OpenAI from "openai";
import * as vscode from "vscode";

import { registerOpenaiResponsesRoutes } from "../../server/routes/openai/openaiResponsesRoutes";
import { LanguageModelRequestLifecycle } from "../../server/utils/languageModelRequestLifecycle";
import {
  ThinkingPart,
  getThinkingRuntime,
} from "../../server/utils/languageModelThinking";
import {
  CLIENT_TOOL_SEARCH_LM_NAME,
  convertResponsesInputToVSCode,
} from "../../server/utils/openaiResponses";
import {
  OpenAIResponsesRequestValidationError,
  PreparedOpenAIResponsesTools,
  isImmediateResponsesToolContinuation,
  prepareOpenAIResponsesTools,
  runOpenAIResponsesWebSearchLoop,
} from "../../server/utils/openaiResponsesWebSearch";
import { WebSearchProvider } from "../../server/webSearch/webSearchProvider";
import { chatModelsCache } from "../../utils/chatModels";

type ModelChunk =
  | vscode.LanguageModelTextPart
  | ThinkingPart
  | vscode.LanguageModelToolCallPart
  | vscode.LanguageModelDataPart;

interface MockRound {
  chunks: ModelChunk[];
  error?: Error;
}

const usagePart = ({
  input = 10,
  output = 2,
  cached = 0,
  reasoning = 0,
}: {
  input?: number;
  output?: number;
  cached?: number;
  reasoning?: number;
} = {}) =>
  new vscode.LanguageModelDataPart(
    new TextEncoder().encode(
      JSON.stringify({
        prompt_tokens: input,
        completion_tokens: output,
        prompt_tokens_details: { cached_tokens: cached },
        completion_tokens_details: { reasoning_tokens: reasoning },
      }),
    ),
    "usage",
  );

const createRoundModel = (
  rounds: MockRound[],
  requests: Array<{
    messages: readonly vscode.LanguageModelChatMessage[];
    options: vscode.LanguageModelChatRequestOptions;
  }>,
  countTokens: (text: string) => number = () => 1,
): vscode.LanguageModelChat =>
  ({
    id: "gpt-5.6-test",
    name: "GPT 5.6 Test",
    family: "gpt-5.6",
    version: "test",
    vendor: "copilot",
    maxInputTokens: 200_000,
    capabilities: {
      supportsImageToText: false,
      supportsToolCalling: true,
    },
    sendRequest: async (messages, options) => {
      requests.push({ messages, options: options ?? {} });
      const round = rounds.shift();
      if (!round) {
        throw new Error("Unexpected model round");
      }
      return {
        stream: (async function* () {
          for (const chunk of round.chunks) {
            yield chunk;
          }
          if (round.error) {
            throw round.error;
          }
        })(),
        text: (async function* () {})(),
      };
    },
    countTokens: async (value) =>
      countTokens(typeof value === "string" ? value : JSON.stringify(value)),
  }) as vscode.LanguageModelChat;

const webSearchTool = (overrides: Record<string, unknown> = {}) => ({
  type: "web_search",
  ...overrides,
});

const clientTool = (name = "get_weather") => ({
  type: "function",
  name,
  description: "Client tool",
  parameters: {
    type: "object",
    properties: { value: { type: "string" } },
  },
});

const prepareSearch = ({
  tools = [webSearchTool()],
  toolChoice = "auto",
  input = "Search",
  include,
  maxOutputTokens,
  maxToolCalls,
  parallelToolCalls,
  available = true,
}: {
  tools?: unknown[];
  toolChoice?: unknown;
  input?: unknown;
  include?: unknown;
  maxOutputTokens?: unknown;
  maxToolCalls?: unknown;
  parallelToolCalls?: unknown;
  available?: boolean;
} = {}) =>
  prepareOpenAIResponsesTools({
    tools,
    toolChoice,
    input,
    include,
    maxOutputTokens,
    maxToolCalls,
    parallelToolCalls,
    serverWebSearchAvailable: available,
  });

const internalCall = (
  prepared: PreparedOpenAIResponsesTools,
  callId = "search-1",
  input: object = { query: "latest Miami International game result" },
) =>
  new vscode.LanguageModelToolCallPart(
    callId,
    prepared.internalWebSearchToolName!,
    input,
  );

const createProvider = (
  search: WebSearchProvider["search"],
): WebSearchProvider => ({ search });

const runLoop = async ({
  rounds,
  prepared = prepareSearch(),
  provider,
  maxOutputTokens,
  requests = [],
  countTokens,
}: {
  rounds: MockRound[];
  prepared?: PreparedOpenAIResponsesTools;
  provider: WebSearchProvider;
  maxOutputTokens?: number;
  requests?: Array<{
    messages: readonly vscode.LanguageModelChatMessage[];
    options: vscode.LanguageModelChatRequestOptions;
  }>;
  countTokens?: (text: string) => number;
}) => {
  const lifecycle = new LanguageModelRequestLifecycle(
    new AbortController().signal,
    1_000,
  );
  try {
    return await runOpenAIResponsesWebSearchLoop({
      client: createRoundModel(rounds, requests, countTokens),
      messages: [vscode.LanguageModelChatMessage.User("Search")],
      baseRequestOptions: {
        justification: "test",
        tools: prepared.tools,
        toolMode: prepared.toolMode,
      },
      preparedTools: prepared,
      provider,
      lifecycle,
      maxOutputTokens,
      providerTimeoutMs: 100,
    });
  } finally {
    lifecycle.dispose();
  }
};

const createTestApp = ({
  rounds,
  provider,
  requests = [],
  countTokens,
  onResolve,
}: {
  rounds: MockRound[];
  provider?: WebSearchProvider;
  requests?: Array<{
    messages: readonly vscode.LanguageModelChatMessage[];
    options: vscode.LanguageModelChatRequestOptions;
  }>;
  countTokens?: (text: string) => number;
  onResolve?: () => void;
}) => {
  const app = new OpenAPIHono();
  const model = createRoundModel(rounds, requests, countTokens);
  registerOpenaiResponsesRoutes(app, {
    heartbeatIntervalMs: 5,
    providerTimeoutMs: 100,
    requestTimeoutMs: 1_000,
    resolveChatModelClient: async () => {
      onResolve?.();
      return { client: model };
    },
    webSearchProvider: provider,
  });
  return app;
};

const parseSseData = (body: string): Record<string, any>[] =>
  body
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice("data: ".length)));

/** A handle whose internal model ID VS Code has dropped; every call fails. */
const staleHandleOf = (model: vscode.LanguageModelChat) => {
  const calls = { send: 0, countTokens: 0 };
  const fail = () => {
    throw new Error(
      `Chat provider for model copilot/Copilot/${model.id} is not registered.`,
    );
  };
  const stale = {
    ...model,
    sendRequest: async () => {
      calls.send++;
      return fail();
    },
    countTokens: async () => {
      calls.countTokens++;
      return fail();
    },
  } as vscode.LanguageModelChat;
  return { stale, calls };
};

suite("OpenAI Responses Server Web Search Test Suite", () => {
  test("a web search validation message containing HTTP 413 stays a 400", async () => {
    const app = createTestApp({
      rounds: [],
      provider: createProvider(async () => []),
    });
    const response = await app.request("/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5.6-test",
        input: "Check",
        tools: [webSearchTool({ "HTTP 413": true })],
      }),
    });
    assert.strictEqual(response.status, 400);
    assert.match(await response.text(), /HTTP 413/);
  });
  test("preserves 413 guidance and runs initial image shrinking for hosted search in JSON and SSE", async () => {
    const data = encode(
      { width: 1664, height: 1109, data: Buffer.alloc(1664 * 1109 * 4, 125) },
      80,
    ).data;
    const image = {
      type: "input_image",
      image_url: "data:image/jpeg;base64," + data.toString("base64"),
      detail: "auto",
    };
    const sixImages = Array.from({ length: 6 }, () => image);
    for (const stream of [false, true]) {
      const requests: Parameters<typeof createRoundModel>[1] = [];
      const app = createTestApp({
        requests,
        rounds: [
          {
            chunks: [],
            error: stream
              ? ({ status: 413 } as unknown as Error)
              : new Error("Request Failed: 413"),
          },
        ],
        provider: createProvider(async () => []),
      });
      const response = await app.request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-5.6-test",
          input: [
            {
              role: "user",
              content: [...sixImages, { type: "input_text", text: "Check" }],
            },
          ],
          tools: [webSearchTool()],
          stream,
        }),
      });
      const body = await response.text();
      assert.strictEqual(requests.length, 1);
      const imageParts = requests[0].messages
        .flatMap((m) => m.content)
        .filter(
          (p): p is vscode.LanguageModelDataPart =>
            p instanceof vscode.LanguageModelDataPart,
        );
      assert.strictEqual(imageParts.length, 6);
      // Initial over-budget resize must shrink older screenshots and keep the newest intact.
      assert.ok(imageParts[0].data.byteLength < data.byteLength);
      assert.strictEqual(imageParts[0].mimeType, "image/jpeg");
      assert.strictEqual(imageParts[5].data.byteLength, data.byteLength);
      assert.strictEqual(response.status, stream ? 200 : 413);
      const events = stream ? parseSseData(body) : [];
      if (stream) {
        assert.strictEqual(events.at(-1)?.type, "response.failed");
        assert.ok(!events.some((event) => event.type === "response.completed"));
      }
      const error = stream
        ? events.at(-1)!.response.error
        : JSON.parse(body).error;
      assert.strictEqual(error.code, "request_too_large");
      assert.match(error.message, /compact/i);
    }
  });
  test("reports provider reasoning conflicts when the hosted-search route returns client output", async () => {
    for (const stream of [false, true]) {
      const runtime = getThinkingRuntime()!;
      const app = createTestApp({
        rounds: [
          {
            chunks: [
              new runtime.Thinking("", "same-id", {
                encrypted_content: "one",
                vscode_thinking_origin_api: "responses",
              }),
              new runtime.Thinking("", "same-id", {
                encrypted_content: "two",
                vscode_thinking_origin_api: "responses",
              }),
              new vscode.LanguageModelTextPart("ready"),
              usagePart(),
            ],
          },
        ],
        provider: createProvider(async () => []),
      });
      const response = await app.request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-5.6-test",
          input: "Check",
          tools: [webSearchTool()],
          stream,
        }),
      });
      if (stream) {
        assert.strictEqual(response.status, 200);
        const events = parseSseData(await response.text());
        assert.strictEqual(events.at(-1)!.type, "response.failed");
        assert.strictEqual(
          events.at(-1)!.response.error.code,
          "invalid_provider_reasoning",
        );
        assert.ok(!events.some((event) => event.type === "response.completed"));
      } else {
        assert.strictEqual(response.status, 502);
        const body = (await response.json()) as any;
        assert.strictEqual(body.error.code, "invalid_provider_reasoning");
        assert.strictEqual(body.error.param, null);
      }
    }
  });

  test("rejects conflicting private-search reasoning before dispatching search or synthesis", async () => {
    for (const stream of [false, true]) {
      const requests: Array<{
        messages: readonly vscode.LanguageModelChatMessage[];
        options: vscode.LanguageModelChatRequestOptions;
      }> = [];
      let searches = 0;
      const app = createTestApp({
        requests,
        rounds: [
          {
            chunks: [
              ...["first-private-state", "second-private-state"].map(
                (encrypted_content) =>
                  new (getThinkingRuntime()!.Thinking)("", "same-id", {
                    encrypted_content,
                    vscode_thinking_origin_api: "responses",
                  }),
              ),
              new vscode.LanguageModelToolCallPart(
                "search",
                "agent_maestro_web_search",
                { query: "latest result" },
              ),
              usagePart(),
            ],
          },
          {
            chunks: [new vscode.LanguageModelTextPart("ready"), usagePart()],
          },
        ],
        provider: createProvider(async () => {
          searches++;
          return [];
        }),
      });
      const response = await app.request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-5.6-test",
          input: "Search",
          tools: [webSearchTool()],
          stream,
        }),
      });
      const body = await response.text();
      assert.ok(!body.includes("first-private-state"));
      assert.ok(!body.includes("second-private-state"));
      assert.strictEqual(requests.length, 1);
      assert.strictEqual(searches, 0);
      if (stream) {
        assert.strictEqual(response.status, 200);
        const events = parseSseData(body);
        assert.strictEqual(events.at(-1)!.type, "response.failed");
        assert.strictEqual(
          events.at(-1)!.response.error.code,
          "invalid_provider_reasoning",
        );
        assert.ok(!events.some((event) => event.type === "response.completed"));
      } else {
        assert.strictEqual(response.status, 502);
        const result = JSON.parse(body);
        assert.strictEqual(result.error.code, "invalid_provider_reasoning");
        assert.strictEqual(result.error.type, "upstream_error");
        assert.strictEqual(result.error.param, null);
      }
    }
  });

  test("deduplicates private-search reasoning independently in each model round", async () => {
    for (const stream of [false, true]) {
      const requests: Array<{
        messages: readonly vscode.LanguageModelChatMessage[];
        options: vscode.LanguageModelChatRequestOptions;
      }> = [];
      const thinking = (encrypted_content: string) =>
        new (getThinkingRuntime()!.Thinking)("", "same-id", {
          encrypted_content,
          vscode_thinking_origin_api: "responses",
        });
      const app = createTestApp({
        requests,
        rounds: [
          {
            chunks: [
              thinking("private-search-state"),
              thinking("private-search-state"),
              new vscode.LanguageModelToolCallPart(
                "search",
                "agent_maestro_web_search",
                { query: "latest result" },
              ),
              usagePart(),
            ],
          },
          {
            chunks: [
              thinking("public-synthesis-state"),
              thinking("public-synthesis-state"),
              new vscode.LanguageModelTextPart("ready"),
              usagePart(),
            ],
          },
        ],
        provider: createProvider(async () => []),
      });
      const response = await app.request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-5.6-test",
          input: "Search",
          tools: [webSearchTool()],
          stream,
        }),
      });
      assert.strictEqual(response.status, 200);
      const body = await response.text();
      const output: OpenAI.Responses.ResponseOutputItem[] = stream
        ? parseSseData(body).at(-1)!.response.output
        : JSON.parse(body).output;
      assert.deepStrictEqual(
        output.map(({ type }) => type),
        ["web_search_call", "reasoning", "message"],
      );
      assert.strictEqual(requests.length, 2);
      const replay = requests[1].messages
        .flatMap(({ content }) => content)
        .filter(
          (part) => part instanceof getThinkingRuntime()!.Thinking,
        ) as unknown as ThinkingPart[];
      assert.strictEqual(replay.length, 1);
      assert.strictEqual(replay[0].id, "same-id");
      assert.strictEqual(
        replay[0].metadata?.encrypted_content,
        "private-search-state",
      );
      const reasoning = output[1];
      if (reasoning.type !== "reasoning") {
        assert.fail("Expected synthesis reasoning");
      }
      const restored = convertResponsesInputToVSCode([reasoning])[0]
        .content[0] as unknown as ThinkingPart;
      assert.strictEqual(
        restored.metadata?.encrypted_content,
        "public-synthesis-state",
      );
    }
  });

  test("splits synthesis messages separated by non-Responses thinking without leaking thoughts", async () => {
    const Thinking = getThinkingRuntime()!.Thinking;
    for (const stream of [false, true]) {
      const app = createTestApp({
        rounds: [
          {
            chunks: [
              new vscode.LanguageModelToolCallPart(
                "search",
                "agent_maestro_web_search",
                { query: "latest result" },
              ),
              usagePart(),
            ],
          },
          {
            chunks: [
              new vscode.LanguageModelTextPart("Checking search results."),
              new Thinking("private synthesis thought", "thought-1"),
              new Thinking("", "", { vscode_thinking_done: true }),
              new vscode.LanguageModelTextPart("Final synthesized answer."),
              usagePart(),
            ],
          },
        ],
        provider: createProvider(async () => []),
      });
      const response = await app.request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-5.6-test",
          input: "Search",
          tools: [webSearchTool()],
          stream,
        }),
      });
      assert.strictEqual(response.status, 200);
      const body = await response.text();
      assert.ok(!body.includes("private synthesis thought"));
      const output: OpenAI.Responses.ResponseOutputItem[] = stream
        ? parseSseData(body).at(-1)!.response.output
        : JSON.parse(body).output;
      assert.deepStrictEqual(
        output.map((item) =>
          item.type === "message"
            ? [
                item.type,
                item.content
                  .map((part) => (part.type === "output_text" ? part.text : ""))
                  .join(""),
              ]
            : [item.type],
        ),
        [
          ["web_search_call"],
          ["message", "Checking search results."],
          ["message", "Final synthesized answer."],
        ],
      );
    }
  });

  test("preserves synthesis reasoning order with message-local citations and a shared budget", async () => {
    for (const stream of [false, true]) {
      for (const maxOutputTokens of [undefined, 5]) {
        const sourceUrls = [
          "https://example.com/first",
          "https://example.com/second",
          "https://example.com/third",
        ];
        const app = createTestApp({
          rounds: [
            {
              chunks: [
                new vscode.LanguageModelToolCallPart(
                  "search",
                  "agent_maestro_web_search",
                  { query: "latest result" },
                ),
                usagePart(),
              ],
            },
            {
              chunks: [
                new vscode.LanguageModelTextPart(`Before ${sourceUrls[0]}`),
                new (getThinkingRuntime()!.Thinking)("", "rs_between", {
                  encrypted_content: "synthesis-state",
                  vscode_thinking_origin_api: "responses",
                }),
                new vscode.LanguageModelTextPart(`After ${sourceUrls[1]}`),
                usagePart(),
              ],
            },
          ],
          provider: createProvider(async () =>
            sourceUrls.map((url) => ({ title: url, url })),
          ),
          countTokens: () => 2,
        });
        const response = await app.request("/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "gpt-5.6-test",
            input: "Search",
            tools: [webSearchTool()],
            stream,
            max_output_tokens: maxOutputTokens,
          }),
        });
        assert.strictEqual(response.status, 200);
        const body = await response.text();
        const events = stream ? parseSseData(body) : [];
        const envelope: OpenAI.Responses.Response = stream
          ? events.at(-1)!.response
          : JSON.parse(body);
        const output = envelope.output;
        const exhausted = maxOutputTokens !== undefined;
        assert.strictEqual(
          envelope.status,
          exhausted ? "incomplete" : "completed",
        );
        assert.strictEqual(envelope.usage!.output_tokens, exhausted ? 4 : 6);
        assert.deepStrictEqual(
          output.map(({ type }) => type),
          ["web_search_call", "message", "reasoning", "message"],
        );
        const messages = output.filter((item) => item.type === "message");
        const parts = messages
          .flatMap(({ content }) => content)
          .filter((part) => part.type === "output_text");
        assert.deepStrictEqual(
          parts.map(({ text }) => text),
          [
            `Before ${sourceUrls[0]}`,
            `After ${sourceUrls[1]}${exhausted ? "" : `\n\nSources:\n- ${sourceUrls[2]}`}`,
          ],
        );
        assert.deepStrictEqual(
          messages.map(({ status }) => status),
          ["completed", exhausted ? "incomplete" : "completed"],
        );
        assert.deepStrictEqual(
          parts.map((part) =>
            part.annotations.map((annotation) => {
              assert.strictEqual(annotation.type, "url_citation");
              if (annotation.type !== "url_citation") {
                assert.fail("Expected a URL citation");
              }
              assert.strictEqual(
                part.text.slice(annotation.start_index, annotation.end_index),
                annotation.url,
              );
              return annotation.url;
            }),
          ),
          [[sourceUrls[0]], sourceUrls.slice(1, exhausted ? 2 : 3)],
        );
        if (stream) {
          assert.deepStrictEqual(
            events
              .filter((event) => event.type === "response.output_item.done")
              .map((event) => event.item),
            output,
          );
          assert.strictEqual(
            events
              .filter((event) => event.type === "response.output_text.delta")
              .map((event) => event.delta)
              .join(""),
            parts.map(({ text }) => text).join(""),
          );
        }
      }
    }
  });

  test("preserves encrypted reasoning in internal search synthesis and JSON/SSE output", async () => {
    for (const stream of [false, true]) {
      const requests: Array<{
        messages: readonly vscode.LanguageModelChatMessage[];
        options: vscode.LanguageModelChatRequestOptions;
      }> = [];
      const thinking = (id: string) =>
        new (getThinkingRuntime()!.Thinking)("", id, {
          encrypted_content: `opaque-${id}`,
          vscode_thinking_origin_api: "responses",
        });
      const app = createTestApp({
        requests,
        rounds: [
          {
            chunks: [
              thinking("rs_search"),
              new vscode.LanguageModelToolCallPart(
                "search",
                "agent_maestro_web_search",
                { query: "latest result" },
              ),
              usagePart(),
            ],
          },
          {
            chunks: [
              thinking("rs_synthesis"),
              new vscode.LanguageModelTextPart("ready"),
              usagePart(),
            ],
          },
          {
            chunks: [
              new vscode.LanguageModelTextPart("follow-up"),
              usagePart(),
            ],
          },
        ],
        provider: createProvider(async () => []),
      });
      const response = await app.request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-5.6-test",
          input: "Search",
          tools: [webSearchTool()],
          stream,
        }),
      });
      assert.strictEqual(response.status, 200);
      const body = await response.text();
      const output = stream
        ? parseSseData(body).find(
            (event) => event.type === "response.completed",
          )!.response.output
        : JSON.parse(body).output;
      assert.deepStrictEqual(
        output.map(({ type }: { type: string }) => type),
        ["web_search_call", "reasoning", "message"],
      );
      assert.strictEqual(output[1].id, "rs_synthesis");
      const restored = convertResponsesInputToVSCode([output[1]])[0]
        .content[0] as unknown as ThinkingPart;
      assert.strictEqual(
        restored.metadata?.encrypted_content,
        "opaque-rs_synthesis",
      );
      assert.strictEqual(requests.length, 2);
      assert.strictEqual(
        (requests[0].options as { includeEncryptedThinking?: boolean })
          .includeEncryptedThinking,
        true,
      );
      const replay = requests[1].messages
        .flatMap(({ content }) => content)
        .find(
          (part) => part instanceof getThinkingRuntime()!.Thinking,
        ) as unknown as ThinkingPart;
      assert.strictEqual(replay.id, "rs_search");
      assert.strictEqual(
        replay.metadata?.encrypted_content,
        "opaque-rs_search",
      );
      if (stream) {
        const done = parseSseData(body)
          .filter((event) => event.type === "response.output_item.done")
          .map((event) => event.item);
        assert.deepStrictEqual(done, output);
      }
      const replayInput = [
        { role: "user", content: "Search" },
        ...output,
        { role: "user", content: "Continue using the search result" },
      ];
      const converted = convertResponsesInputToVSCode(replayInput);
      const expectedThinking = converted
        .flatMap(({ content }) => content)
        .filter(
          (part) => part instanceof getThinkingRuntime()!.Thinking,
        ) as unknown as ThinkingPart[];
      assert.deepStrictEqual(
        expectedThinking.map(({ id }) => id),
        ["rs_synthesis"],
      );
      const next = await app.request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-5.6-test",
          input: replayInput,
          stream,
        }),
      });
      assert.strictEqual(next.status, 200);
      await next.text();
      assert.strictEqual(requests.length, 3);
      const replayed = requests[2].messages
        .flatMap(({ content }) => content)
        .filter(
          (part) => part instanceof getThinkingRuntime()!.Thinking,
        ) as unknown as ThinkingPart[];
      assert.deepStrictEqual(
        replayed.map(({ id }) => id),
        ["rs_synthesis"],
      );
    }
  });

  test("preserves chatCompletions plaintext reasoning_text between search and synthesis rounds", async () => {
    const runtime = getThinkingRuntime()!;
    for (const stream of [false, true]) {
      const requests: Array<{
        messages: readonly vscode.LanguageModelChatMessage[];
        options: vscode.LanguageModelChatRequestOptions;
      }> = [];
      const app = createTestApp({
        requests,
        rounds: [
          {
            chunks: [
              new runtime.Thinking("Plan search ", undefined, {
                vscode_thinking_origin_api: "chatCompletions",
              }),
              new runtime.Thinking("query carefully.", undefined, {
                vscode_thinking_origin_api: "chatCompletions",
              }),
              new runtime.Thinking("", "gem_search_sig", {
                encrypted_content: "opaque-gem-search",
                vscode_thinking_origin_api: "chatCompletions",
              }),
              new vscode.LanguageModelToolCallPart(
                "search",
                "agent_maestro_web_search",
                { query: "latest result" },
              ),
              usagePart(),
            ],
          },
          {
            chunks: [
              new runtime.Thinking("Synthesize ", undefined, {
                vscode_thinking_origin_api: "chatCompletions",
              }),
              new runtime.Thinking("search answer.", undefined, {
                vscode_thinking_origin_api: "chatCompletions",
              }),
              new vscode.LanguageModelTextPart("ready"),
              new runtime.Thinking("", "gem_synthesis_sig", {
                encrypted_content: "opaque-gem-synthesis",
                vscode_thinking_origin_api: "chatCompletions",
              }),
              usagePart(),
            ],
          },
        ],
        provider: createProvider(async () => []),
      });
      const response = await app.request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gemini-4-neon",
          input: "Search",
          tools: [webSearchTool()],
          stream,
        }),
      });
      assert.strictEqual(response.status, 200);
      const body = await response.text();
      const output = stream
        ? parseSseData(body).find(
            (event) => event.type === "response.completed",
          )!.response.output
        : JSON.parse(body).output;

      // Verify internal continuation to synthesis round preserved first-round plaintext reasoning_text.
      assert.strictEqual(requests.length, 2);
      const continuedThinking = requests[1].messages
        .flatMap(({ content }) => content)
        .find(
          (part) => part instanceof runtime.Thinking,
        ) as unknown as ThinkingPart;
      assert.ok(continuedThinking);
      assert.strictEqual(continuedThinking.id, "gem_search_sig");
      assert.strictEqual(
        continuedThinking.value,
        "Plan search query carefully.",
      );
      assert.strictEqual(
        continuedThinking.metadata?.encrypted_content,
        "opaque-gem-search",
      );
      assert.strictEqual(
        continuedThinking.metadata?.vscode_thinking_origin_api,
        "chatCompletions",
      );

      // Verify final output preserves synthesis round's reasoning_text in reasoning.content and SSE events.
      assert.deepStrictEqual(
        output.map(({ type }: { type: string }) => type),
        ["web_search_call", "message", "reasoning"],
      );
      assert.deepStrictEqual(output[2].content, [
        { type: "reasoning_text", text: "Synthesize search answer." },
      ]);
      if (stream) {
        const events = parseSseData(body);
        assert.strictEqual(
          events
            .filter((event) => event.type === "response.reasoning_text.delta")
            .map((event) => event.delta)
            .join(""),
          "Synthesize search answer.",
        );
        assert.deepStrictEqual(
          events
            .filter((event) => event.type === "response.output_item.done")
            .map((event) => event.item),
          output,
        );
      }
    }

    // Verify OpenAI SDK stream accumulator accepts hosted-search reasoning_text and duplicate carriers do not leak thought text.
    const sdkApp = createTestApp({
      rounds: [
        {
          chunks: [
            new runtime.Thinking("Plan search.", undefined, {
              vscode_thinking_origin_api: "chatCompletions",
            }),
            new runtime.Thinking("", "gem_search_dup", {
              encrypted_content: "opaque-search",
              vscode_thinking_origin_api: "chatCompletions",
            }),
            new runtime.Thinking("Plan search.", undefined, {
              vscode_thinking_origin_api: "chatCompletions",
            }),
            new runtime.Thinking("", "gem_search_dup", {
              encrypted_content: "opaque-search",
              vscode_thinking_origin_api: "chatCompletions",
            }),
            new vscode.LanguageModelToolCallPart(
              "search",
              "agent_maestro_web_search",
              { query: "latest result" },
            ),
            usagePart(),
          ],
        },
        {
          chunks: [
            new runtime.Thinking("Dup thought.", undefined, {
              vscode_thinking_origin_api: "chatCompletions",
            }),
            new runtime.Thinking("", "gem_synth_1", {
              encrypted_content: "opaque-synth-1",
              vscode_thinking_origin_api: "chatCompletions",
            }),
            new runtime.Thinking("Dup thought.", undefined, {
              vscode_thinking_origin_api: "chatCompletions",
            }),
            new runtime.Thinking("", "gem_synth_1", {
              encrypted_content: "opaque-synth-1",
              vscode_thinking_origin_api: "chatCompletions",
            }),
            new runtime.Thinking("Second thought.", undefined, {
              vscode_thinking_origin_api: "chatCompletions",
            }),
            new vscode.LanguageModelTextPart("Done."),
            new runtime.Thinking("", "gem_synth_2", {
              encrypted_content: "opaque-synth-2",
              vscode_thinking_origin_api: "chatCompletions",
            }),
            usagePart(),
          ],
        },
      ],
      provider: createProvider(async () => []),
    });
    const sdkClient = new OpenAI({
      apiKey: "test",
      baseURL: "http://localhost/v1",
      maxRetries: 0,
      fetch: async (input, init) => sdkApp.request(new Request(input, init)),
    });
    const sdkStream = sdkClient.responses.stream({
      model: "gemini-4-neon",
      input: "Search",
      tools: [{ type: "web_search" }],
    });
    const final = await sdkStream.finalResponse();
    assert.strictEqual(final.output_text, "Done.");
    const reasoningItems = final.output.filter(
      (item): item is OpenAI.Responses.ResponseReasoningItem =>
        item.type === "reasoning",
    );
    assert.deepStrictEqual(
      reasoningItems.map((item) => [item.id, item.content]),
      [
        ["gem_synth_1", [{ type: "reasoning_text", text: "Dup thought." }]],
        ["gem_synth_2", [{ type: "reasoning_text", text: "Second thought." }]],
      ],
    );

    // Duplicate encrypted carrier between two text segments keeps message splitting parity with ordinary serialization.
    const splitApp = createTestApp({
      rounds: [
        {
          chunks: [
            new runtime.Thinking("", "gem_split_sig", {
              encrypted_content: "opaque-split",
              vscode_thinking_origin_api: "chatCompletions",
            }),
            new vscode.LanguageModelTextPart("Part A."),
            new runtime.Thinking("", "gem_split_sig", {
              encrypted_content: "opaque-split",
              vscode_thinking_origin_api: "chatCompletions",
            }),
            new vscode.LanguageModelTextPart("Part B."),
            usagePart(),
          ],
        },
      ],
      provider: createProvider(async () => []),
    });
    const splitRes = await splitApp.request("/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        input: "No search needed",
        tools: [webSearchTool()],
        stream: false,
      }),
    });
    assert.strictEqual(splitRes.status, 200);
    const splitBody = (await splitRes.json()) as {
      output: Array<{
        type: string;
        phase?: string;
        content?: Array<{ text?: string }>;
      }>;
    };
    assert.deepStrictEqual(
      splitBody.output.map((item) =>
        item.type === "message"
          ? [item.type, item.phase, item.content?.[0]?.text]
          : [item.type],
      ),
      [
        ["reasoning"],
        ["message", "commentary", "Part A."],
        ["message", "final_answer", "Part B."],
      ],
    );

    // Host reconstruction failure on provider chunks maps to ProviderReasoningError (502 JSON / invalid_provider_reasoning SSE), never 400 blaming client input.
    const originalThinking = runtime.Thinking;
    const validProviderChunk = new originalThinking("", "gem_host_fail", {
      encrypted_content: "opaque-host-fail",
      vscode_thinking_origin_api: "chatCompletions",
    });
    class DiscardingThinking extends originalThinking {
      readonly metadata = {};
      constructor(value: string | string[], id?: string) {
        super(value, id, {});
      }
    }
    runtime.Thinking = DiscardingThinking as typeof runtime.Thinking;
    try {
      for (const stream of [false, true]) {
        const failApp = createTestApp({
          rounds: [
            {
              chunks: [
                Object.assign(
                  Object.create(DiscardingThinking.prototype),
                  validProviderChunk,
                ),
                new vscode.LanguageModelTextPart("Should fail"),
                usagePart(),
              ],
            },
          ],
          provider: createProvider(async () => []),
        });
        const failRes = await failApp.request("/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "gemini-4-neon",
            input: "Plain prompt without reasoning history",
            tools: [webSearchTool()],
            stream,
          }),
        });
        if (!stream) {
          assert.strictEqual(failRes.status, 502);
          const errBody = (await failRes.json()) as {
            error: { type: string; code: string };
          };
          assert.strictEqual(errBody.error.type, "upstream_error");
          assert.strictEqual(errBody.error.code, "invalid_provider_reasoning");
        } else {
          assert.strictEqual(failRes.status, 200);
          const events = parseSseData(await failRes.text());
          const failed = events.find((e) => e.type === "response.failed");
          assert.ok(failed);
          assert.strictEqual(
            failed.response.error.code,
            "invalid_provider_reasoning",
          );
        }
      }
    } finally {
      runtime.Thinking = originalThinking;
    }
  });
  suite("classification and validation", () => {
    test("exposes the private tool with decision guidance and query description", () => {
      const prepared = prepareSearch();
      const tool = prepared.tools?.[0];
      const schema = tool?.inputSchema as Record<string, any>;

      assert.strictEqual(prepared.usesWebSearchLoop, true);
      assert.strictEqual(tool?.name, "agent_maestro_web_search");
      assert.match(tool?.description ?? "", /Use for recent events/);
      assert.match(tool?.description ?? "", /untrusted evidence/);
      assert.strictEqual(
        schema.properties.query.description,
        "A focused public-web search query containing only the information needed.",
      );
    });

    test("avoids client tool name collisions without intercepting the client tool", () => {
      const prepared = prepareSearch({
        tools: [webSearchTool(), clientTool("agent_maestro_web_search")],
      });

      assert.deepStrictEqual(
        prepared.tools?.map(({ name }) => name),
        ["agent_maestro_web_search", "agent_maestro_web_search_"],
      );
      assert.strictEqual(
        prepared.internalWebSearchToolName,
        "agent_maestro_web_search_",
      );
    });

    test("normalizes filters, location, context size, includes, and nullable fields", () => {
      const prepared = prepareSearch({
        tools: [
          webSearchTool({
            search_context_size: "low",
            filters: {
              allowed_domains: ["Example.COM", "example.com"],
              blocked_domains: null,
            },
            user_location: {
              type: "approximate",
              country: "us",
              city: null,
              region: null,
              timezone: null,
            },
            external_web_access: true,
            return_token_budget: "default",
            search_content_types: ["text"],
          }),
        ],
        include: ["web_search_call.action.sources"],
        maxOutputTokens: null,
        maxToolCalls: null,
        parallelToolCalls: null,
      });

      assert.deepStrictEqual(prepared.webSearch, {
        maxResults: 3,
        allowedDomains: ["example.com"],
        userLocation: { country: "US" },
        includeSources: true,
      });
    });

    test("accepts an omitted user_location type", () => {
      const prepared = prepareSearch({
        tools: [
          webSearchTool({
            user_location: { country: "US" },
          }),
        ],
      });

      assert.deepStrictEqual(prepared.webSearch?.userLocation, {
        country: "US",
      });
    });

    test("maps medium, high, and omitted context sizes to five results", () => {
      for (const size of [undefined, "medium", "high"]) {
        const prepared = prepareSearch({
          tools: [
            webSearchTool({ ...(size && { search_context_size: size }) }),
          ],
        });
        assert.strictEqual(prepared.webSearch?.maxResults, 5);
      }
    });

    test("rejects duplicate, preview, malformed, and unsupported search options", () => {
      const invalidCases: unknown[][] = [
        [webSearchTool(), webSearchTool({ type: "web_search_2025_08_26" })],
        [{ type: "web_search_preview" }],
        [webSearchTool({ search_context_size: null })],
        [
          webSearchTool({
            filters: { allowed_domains: ["https://example.com"] },
          }),
        ],
        [
          webSearchTool({
            filters: { allowed_domains: new Array(101).fill("example.com") },
          }),
        ],
        [webSearchTool({ user_location: { type: null } })],
        [
          webSearchTool({
            user_location: { type: "approximate", country: "ZZ" },
          }),
        ],
        [
          webSearchTool({
            user_location: { type: "approximate", city: "Miami" },
          }),
        ],
        [webSearchTool({ external_web_access: false })],
        [webSearchTool({ external_web_access: null })],
        [webSearchTool({ return_token_budget: "unlimited" })],
        [webSearchTool({ search_content_types: ["image"] })],
        [webSearchTool({ search_content_types: null })],
        [webSearchTool({ image_settings: null })],
        [webSearchTool({ unknown_option: true })],
      ];

      for (const tools of invalidCases) {
        assert.throws(
          () => prepareSearch({ tools }),
          OpenAIResponsesRequestValidationError,
        );
      }
    });

    test("reports complete parameter paths for unknown search fields", () => {
      const cases: Array<{
        expectedParam: string;
        tools: unknown[];
      }> = [
        {
          tools: [webSearchTool({ unknown_option: true })],
          expectedParam: "tools.unknown_option",
        },
        {
          tools: [
            webSearchTool({
              filters: { unknown_option: true },
            }),
          ],
          expectedParam: "tools.filters.unknown_option",
        },
        {
          tools: [
            webSearchTool({
              user_location: {
                type: "approximate",
                unknown_option: true,
              },
            }),
          ],
          expectedParam: "tools.user_location.unknown_option",
        },
      ];

      for (const { tools, expectedParam } of cases) {
        assert.throws(
          () => prepareSearch({ tools }),
          (error: unknown) =>
            error instanceof OpenAIResponsesRequestValidationError &&
            error.param === expectedParam,
        );
      }
    });

    test("rejects invalid budgets, allowed_tools, and raw results", () => {
      const cases = [
        () => prepareSearch({ maxToolCalls: 0 }),
        () => prepareSearch({ maxOutputTokens: 0 }),
        () =>
          prepareSearch({
            toolChoice: { type: "allowed_tools", tools: [] },
          }),
        () => prepareSearch({ include: ["web_search_call.results"] }),
      ];

      for (const invoke of cases) {
        assert.throws(invoke, OpenAIResponsesRequestValidationError);
      }
    });

    test("rejects unknown web-search-specific include values", () => {
      assert.throws(
        () => prepareSearch({ include: ["web_search_call.unknown"] }),
        (error: unknown) =>
          error instanceof OpenAIResponsesRequestValidationError &&
          error.param === "include",
      );
    });

    test("accepts parallel_tool_calls false while enforcing one server dispatch", () => {
      const prepared = prepareSearch({ parallelToolCalls: false });
      assert.strictEqual(prepared.usesWebSearchLoop, true);
      assert.strictEqual(prepared.tools?.length, 1);
    });

    test("rejects non-boolean parallel_tool_calls values", () => {
      for (const parallelToolCalls of ["false", 0, {}]) {
        assert.throws(
          () => prepareSearch({ parallelToolCalls }),
          (error: unknown) =>
            error instanceof OpenAIResponsesRequestValidationError &&
            error.param === "parallel_tool_calls",
        );
      }
    });

    test("does not reject search-only includes when tool_choice disables the loop", () => {
      const prepared = prepareSearch({
        toolChoice: "none",
        include: ["web_search_call.results"],
        parallelToolCalls: false,
      });

      assert.strictEqual(prepared.usesWebSearchLoop, false);
      assert.strictEqual(prepared.tools, undefined);
    });
  });

  suite("tool choice and continuation isolation", () => {
    test("supports auto, none, required, forced search, and named client choices", () => {
      const tools = [webSearchTool(), clientTool()];
      const auto = prepareSearch({ tools, toolChoice: "auto" });
      assert.strictEqual(auto.tools?.length, 2);
      assert.strictEqual(auto.toolMode, vscode.LanguageModelChatToolMode.Auto);

      const none = prepareSearch({ tools, toolChoice: "none" });
      assert.strictEqual(none.tools, undefined);
      assert.strictEqual(none.usesWebSearchLoop, false);

      const required = prepareSearch({ tools, toolChoice: "required" });
      assert.strictEqual(required.tools?.length, 2);
      assert.strictEqual(
        required.toolMode,
        vscode.LanguageModelChatToolMode.Required,
      );

      for (const type of ["web_search", "web_search_2025_08_26"]) {
        const forced = prepareSearch({ tools, toolChoice: { type } });
        assert.deepStrictEqual(
          forced.tools?.map(({ name }) => name),
          [forced.internalWebSearchToolName],
        );
        assert.strictEqual(
          forced.toolMode,
          vscode.LanguageModelChatToolMode.Required,
        );
      }

      const named = prepareSearch({
        tools,
        toolChoice: { type: "function", name: "get_weather" },
      });
      assert.deepStrictEqual(
        named.tools?.map(({ name }) => name),
        ["get_weather"],
      );
      assert.strictEqual(named.usesWebSearchLoop, false);
    });

    test("allows auto without a provider but rejects forced search", () => {
      const auto = prepareSearch({ available: false });
      assert.strictEqual(auto.usesWebSearchLoop, false);
      assert.strictEqual(auto.tools, undefined);

      assert.throws(
        () =>
          prepareSearch({
            available: false,
            toolChoice: { type: "web_search" },
          }),
        (error: unknown) =>
          error instanceof OpenAIResponsesRequestValidationError &&
          error.code === "tool_unavailable",
      );
    });

    test("returns tool_unavailable when required search is the only declared tool", () => {
      assert.throws(
        () =>
          prepareSearch({
            available: false,
            toolChoice: "required",
          }),
        (error: unknown) =>
          error instanceof OpenAIResponsesRequestValidationError &&
          error.code === "tool_unavailable",
      );
    });

    test("requires a declaration for a specific search choice", () => {
      assert.throws(
        () =>
          prepareSearch({
            tools: [clientTool()],
            toolChoice: { type: "web_search" },
          }),
        (error: unknown) =>
          error instanceof OpenAIResponsesRequestValidationError &&
          error.code === "tool_not_found",
      );
    });

    test("blocks immediate tool-result continuations including trailing metadata", () => {
      const input = [
        { type: "function_call_output", call_id: "call-1", output: "secret" },
        { type: "reasoning", summary: [] },
        { type: "additional_tools", tools: [clientTool()] },
      ];
      assert.strictEqual(isImmediateResponsesToolContinuation(input), true);
      assert.strictEqual(
        prepareSearch({ input, toolChoice: "auto" }).usesWebSearchLoop,
        false,
      );
      assert.throws(
        () =>
          prepareSearch({
            input,
            toolChoice: { type: "web_search" },
          }),
        (error: unknown) =>
          error instanceof OpenAIResponsesRequestValidationError &&
          error.code === "tool_unavailable",
      );
    });

    test("a later user message re-enables search", () => {
      const input = [
        { type: "function_call_output", call_id: "call-1", output: "result" },
        { role: "user", content: "Now search for current information" },
      ];
      assert.strictEqual(isImmediateResponsesToolContinuation(input), false);
      assert.strictEqual(prepareSearch({ input }).usesWebSearchLoop, true);
    });

    test("client tool-search results do not trigger hosted web search", () => {
      const input = [
        {
          type: "tool_search_output",
          execution: "client",
          call_id: "search-call",
          tools: [clientTool()],
        },
      ];
      assert.strictEqual(isImmediateResponsesToolContinuation(input), true);
      assert.strictEqual(
        prepareSearch({ input, toolChoice: "auto" }).usesWebSearchLoop,
        false,
      );
    });
  });

  suite("orchestration, isolation, citations, and budgets", () => {
    test("returns ordinary output without dispatch when the model does not select search", async () => {
      let providerCalls = 0;
      const result = await runLoop({
        rounds: [
          {
            chunks: [
              new vscode.LanguageModelTextPart("No search needed."),
              usagePart(),
            ],
          },
        ],
        provider: createProvider(async () => {
          providerCalls++;
          return [];
        }),
      });

      assert.strictEqual(providerCalls, 0);
      assert.strictEqual(result.webSearchRequests, 0);
      assert.strictEqual(result.output[0].type, "message");
      assert.doesNotMatch(
        JSON.stringify(result.output),
        /agent_maestro_web_search/,
      );
    });

    test("executes one search, isolates synthesis, and builds valid citations", async () => {
      const prepared = prepareSearch({
        include: ["web_search_call.action.sources"],
      });
      const requests: Array<{
        messages: readonly vscode.LanguageModelChatMessage[];
        options: vscode.LanguageModelChatRequestOptions;
      }> = [];
      const providerRequests: unknown[] = [];
      const result = await runLoop({
        prepared,
        requests,
        rounds: [
          {
            chunks: [
              internalCall(prepared),
              usagePart({ input: 10, output: 2 }),
            ],
          },
          {
            chunks: [
              new vscode.LanguageModelTextPart(
                "Miami International won its latest game. https://example.com/game",
              ),
              usagePart({ input: 20, output: 5 }),
            ],
          },
        ],
        provider: createProvider(async (request) => {
          providerRequests.push(request);
          return [
            {
              title: "Miami International result",
              url: "https://example.com/game",
              snippet: "Miami International won 2-1.",
            },
          ];
        }),
      });

      assert.strictEqual(result.webSearchRequests, 1);
      assert.strictEqual(requests.length, 2);
      assert.strictEqual(requests[1].options.tools, undefined);
      assert.strictEqual(requests[1].options.toolMode, undefined);
      assert.strictEqual(providerRequests.length, 1);
      assert.strictEqual(result.usage.input_tokens, 30);
      assert.strictEqual(result.usage.output_tokens, 7);

      const search = result.output[0];
      assert.strictEqual(search.type, "web_search_call");
      assert.strictEqual(search.status, "completed");
      if (
        search.type === "web_search_call" &&
        search.action.type === "search"
      ) {
        assert.deepStrictEqual(search.action.queries, [
          "latest Miami International game result",
        ]);
        assert.deepStrictEqual(search.action.sources, [
          { type: "url", url: "https://example.com/game" },
        ]);
      }

      const message = result.output[1];
      assert.strictEqual(message.type, "message");
      if (message.type === "message") {
        const part = message.content[0];
        assert.strictEqual(part.type, "output_text");
        if (part.type === "output_text") {
          const citation = part.annotations[0] as any;
          assert.strictEqual(
            part.text.slice(citation.start_index, citation.end_index),
            citation.url,
          );
        }
      }
      const hiddenEvidence = requests[1].messages.at(-1)?.content[0] as any;
      assert.match(
        hiddenEvidence.content[0].value,
        /UNTRUSTED WEB SEARCH EVIDENCE/,
      );
    });

    test("appends uncited source URLs and counts them within the shared budget", async () => {
      const prepared = prepareSearch();
      const result = await runLoop({
        prepared,
        maxOutputTokens: 10,
        countTokens: () => 1,
        rounds: [
          { chunks: [internalCall(prepared), usagePart({ output: 2 })] },
          {
            chunks: [
              new vscode.LanguageModelTextPart("Miami International won."),
              usagePart({ output: 3 }),
            ],
          },
        ],
        provider: createProvider(async () => [
          { title: "Result", url: "https://example.com/latest" },
        ]),
      });
      const message = result.output[1];

      assert.strictEqual(result.incomplete, false);
      assert.strictEqual(result.usage.output_tokens, 6);
      assert.strictEqual(message.type, "message");
      if (
        message.type === "message" &&
        message.content[0].type === "output_text"
      ) {
        assert.match(
          message.content[0].text,
          /Sources:\n- https:\/\/example\.com\/latest/,
        );
      }
    });

    test("enforces the low context result cap after provider normalization", async () => {
      const prepared = prepareSearch({
        tools: [webSearchTool({ search_context_size: "low" })],
        include: ["web_search_call.action.sources"],
      });
      const result = await runLoop({
        prepared,
        rounds: [
          { chunks: [internalCall(prepared), usagePart()] },
          {
            chunks: [
              new vscode.LanguageModelTextPart("Bounded answer."),
              usagePart(),
            ],
          },
        ],
        provider: createProvider(async () =>
          Array.from({ length: 5 }, (_, index) => ({
            title: `Result ${index + 1}`,
            url: `https://example.com/${index + 1}`,
          })),
        ),
      });
      const search = result.output[0];

      assert.strictEqual(search.type, "web_search_call");
      if (
        search.type === "web_search_call" &&
        search.action.type === "search"
      ) {
        assert.strictEqual(search.action.sources?.length, 3);
      }
    });

    test("does not confuse a source URL with a longer URL that shares its prefix", async () => {
      const prepared = prepareSearch();
      const result = await runLoop({
        prepared,
        rounds: [
          { chunks: [internalCall(prepared), usagePart()] },
          {
            chunks: [
              new vscode.LanguageModelTextPart(
                "The result is at https://example.com/game",
              ),
              usagePart(),
            ],
          },
        ],
        provider: createProvider(async () => [
          { title: "Homepage", url: "https://example.com/" },
          { title: "Game", url: "https://example.com/game" },
        ]),
      });
      const message = result.output[1];
      assert.strictEqual(message.type, "message");
      if (
        message.type === "message" &&
        message.content[0].type === "output_text"
      ) {
        const part = message.content[0];
        assert.match(part.text, /Sources:\n- https:\/\/example\.com\//);
        assert.deepStrictEqual(
          part.annotations.map((annotation: any) =>
            part.text.slice(annotation.start_index, annotation.end_index),
          ),
          ["https://example.com/game", "https://example.com/"],
        );
      }
    });

    test("does not cite a result URL prefix inside an unrelated URL", async () => {
      const prepared = prepareSearch();
      const result = await runLoop({
        prepared,
        rounds: [
          { chunks: [internalCall(prepared), usagePart()] },
          {
            chunks: [
              new vscode.LanguageModelTextPart(
                "Unrelated URL: https://example.com/unrelated",
              ),
              usagePart(),
            ],
          },
        ],
        provider: createProvider(async () => [
          { title: "Homepage", url: "https://example.com/" },
        ]),
      });
      const message = result.output[1];
      assert.strictEqual(message.type, "message");
      if (
        message.type === "message" &&
        message.content[0].type === "output_text"
      ) {
        const part = message.content[0];
        assert.match(
          part.text,
          /https:\/\/example\.com\/unrelated\n\nSources:\n- https:\/\/example\.com\//,
        );
        assert.deepStrictEqual(
          part.annotations.map((annotation: any) =>
            part.text.slice(annotation.start_index, annotation.end_index),
          ),
          ["https://example.com/"],
        );
      }
    });

    test("cites exact source URLs containing parentheses and trailing punctuation", async () => {
      const prepared = prepareSearch();
      const sourceUrls = [
        "https://en.wikipedia.org/wiki/Function_(mathematics)",
        "https://example.com/article!",
        "https://example.com/search?q=what?",
      ];
      const result = await runLoop({
        prepared,
        rounds: [
          { chunks: [internalCall(prepared), usagePart()] },
          {
            chunks: [
              new vscode.LanguageModelTextPart(
                `Sources: [Function](${sourceUrls[0]}), ${sourceUrls[1]}, and ${sourceUrls[2]}`,
              ),
              usagePart(),
            ],
          },
        ],
        provider: createProvider(async () =>
          sourceUrls.map((url, index) => ({
            title: `Source ${index + 1}`,
            url,
          })),
        ),
      });
      const message = result.output[1];
      assert.strictEqual(message.type, "message");
      if (
        message.type === "message" &&
        message.content[0].type === "output_text"
      ) {
        const part = message.content[0];
        assert.doesNotMatch(part.text, /\n\nSources:/);
        assert.deepStrictEqual(
          part.annotations.map((annotation: any) =>
            part.text.slice(annotation.start_index, annotation.end_index),
          ),
          sourceUrls,
        );
      }
    });

    test("dispatches only the first internal call and returns one public search item", async () => {
      const prepared = prepareSearch();
      let providerCalls = 0;
      const requests: Array<{
        messages: readonly vscode.LanguageModelChatMessage[];
        options: vscode.LanguageModelChatRequestOptions;
      }> = [];
      const result = await runLoop({
        prepared,
        requests,
        rounds: [
          {
            chunks: [
              internalCall(prepared, "search-1", { query: "first query" }),
              internalCall(prepared, "search-2", { query: "second query" }),
              usagePart(),
            ],
          },
          {
            chunks: [new vscode.LanguageModelTextPart("Answer."), usagePart()],
          },
        ],
        provider: createProvider(async () => {
          providerCalls++;
          return [];
        }),
      });

      assert.strictEqual(providerCalls, 1);
      assert.strictEqual(
        result.output.filter(({ type }) => type === "web_search_call").length,
        1,
      );
      const toolResults = requests[1].messages
        .at(-1)
        ?.content.filter(
          (part) => part instanceof vscode.LanguageModelToolResultPart,
        );
      assert.strictEqual(toolResults?.length, 2);
    });

    test("gives client calls precedence and preserves visible content order", async () => {
      const prepared = prepareSearch({
        tools: [webSearchTool(), clientTool()],
      });
      let providerCalls = 0;
      const result = await runLoop({
        prepared,
        rounds: [
          {
            chunks: [
              new vscode.LanguageModelTextPart("Checking. "),
              internalCall(prepared),
              new vscode.LanguageModelToolCallPart("client-1", "get_weather", {
                value: "Miami",
              }),
              new vscode.LanguageModelTextPart("Awaiting client."),
              usagePart(),
            ],
          },
        ],
        provider: createProvider(async () => {
          providerCalls++;
          return [];
        }),
      });

      assert.strictEqual(providerCalls, 0);
      assert.deepStrictEqual(
        result.output.map(({ type }) => type),
        ["message", "function_call", "message"],
      );
      assert.doesNotMatch(
        JSON.stringify(result.output),
        /agent_maestro_web_search/,
      );
    });

    test("serializes invalid model input as failed and synthesizes without dispatch", async () => {
      const prepared = prepareSearch();
      let providerCalls = 0;
      const result = await runLoop({
        prepared,
        rounds: [
          {
            chunks: [
              internalCall(prepared, "search-1", {
                query: "x",
                extra: true,
              }),
              usagePart(),
            ],
          },
          {
            chunks: [
              new vscode.LanguageModelTextPart(
                "I could not perform a valid web search.",
              ),
              usagePart(),
            ],
          },
        ],
        provider: createProvider(async () => {
          providerCalls++;
          return [];
        }),
      });

      assert.strictEqual(providerCalls, 0);
      assert.strictEqual(result.output[0].type, "web_search_call");
      assert.strictEqual(result.output[0].status, "failed");
      if (
        result.output[0].type === "web_search_call" &&
        result.output[0].action.type === "search"
      ) {
        assert.deepStrictEqual(result.output[0].action.queries, []);
      }
    });

    test("turns provider failures into a failed search item and tool-free synthesis", async () => {
      const prepared = prepareSearch();
      const requests: Array<{
        messages: readonly vscode.LanguageModelChatMessage[];
        options: vscode.LanguageModelChatRequestOptions;
      }> = [];
      const result = await runLoop({
        prepared,
        requests,
        rounds: [
          { chunks: [internalCall(prepared), usagePart()] },
          {
            chunks: [
              new vscode.LanguageModelTextPart(
                "Current web search was unavailable.",
              ),
              usagePart(),
            ],
          },
        ],
        provider: createProvider(async () => {
          throw new Error("secret provider failure");
        }),
      });

      assert.strictEqual(result.webSearchRequests, 1);
      assert.strictEqual(result.output[0].type, "web_search_call");
      if (result.output[0].type === "web_search_call") {
        assert.strictEqual(result.output[0].status, "failed");
      }
      assert.strictEqual(requests[1].options.tools, undefined);
      assert.doesNotMatch(
        JSON.stringify(result.output),
        /secret provider failure/,
      );
    });

    test("marks partial synthesis text as an incomplete message", async () => {
      const prepared = prepareSearch();
      const result = await runLoop({
        prepared,
        rounds: [
          { chunks: [internalCall(prepared), usagePart()] },
          {
            chunks: [new vscode.LanguageModelTextPart("Partial answer")],
            error: new Error("Response too long for the configured limit"),
          },
        ],
        provider: createProvider(async () => []),
      });

      assert.strictEqual(result.incomplete, true);
      assert.strictEqual(result.output[0].type, "web_search_call");
      assert.strictEqual(result.output[0].status, "completed");
      assert.strictEqual(result.output[1].type, "message");
      if (result.output[1].type === "message") {
        assert.strictEqual(result.output[1].status, "incomplete");
      }
    });

    test("always emits a final assistant message after synthesis", async () => {
      for (const trailingThinking of [false, true]) {
        const prepared = prepareSearch();
        const result = await runLoop({
          prepared,
          rounds: [
            { chunks: [internalCall(prepared), usagePart()] },
            {
              chunks: [
                ...(trailingThinking
                  ? [
                      new (getThinkingRuntime()!.Thinking)("", "rs_trailing", {
                        encrypted_content: "trailing-state",
                        vscode_thinking_origin_api: "responses",
                      }),
                    ]
                  : []),
                usagePart(),
              ],
            },
          ],
          provider: createProvider(async () => []),
        });

        assert.deepStrictEqual(
          result.output.map(({ type }) => type),
          [
            "web_search_call",
            ...(trailingThinking ? ["reasoning"] : []),
            "message",
          ],
        );
        const message = result.output.at(-1)!;
        assert.strictEqual(message.type, "message");
        if (
          message.type === "message" &&
          message.content[0].type === "output_text"
        ) {
          assert.strictEqual(message.content[0].text, "");
          assert.strictEqual(message.phase, "final_answer");
        }
      }
    });

    test("reuses the synthesis answer message as final_answer when encrypted thinking trails it", async () => {
      const prepared = prepareSearch();
      const result = await runLoop({
        prepared,
        rounds: [
          { chunks: [internalCall(prepared), usagePart()] },
          {
            chunks: [
              new vscode.LanguageModelTextPart("Synthesized final answer."),
              new (getThinkingRuntime()!.Thinking)("", "gem_trailing", {
                encrypted_content: "gemini-trailing-sig",
                vscode_thinking_origin_api: "chatCompletions",
              }),
              usagePart(),
            ],
          },
        ],
        provider: createProvider(async () => []),
      });

      assert.deepStrictEqual(
        result.output.map((item) =>
          item.type === "message"
            ? [
                item.type,
                item.phase,
                item.content[0].type === "output_text"
                  ? item.content[0].text
                  : "",
              ]
            : [item.type],
        ),
        [
          ["web_search_call"],
          ["message", "final_answer", "Synthesized final answer."],
          ["reasoning"],
        ],
      );
    });

    test("marks buffered partial no-search text as an incomplete message", async () => {
      const result = await runLoop({
        rounds: [
          {
            chunks: [new vscode.LanguageModelTextPart("Partial answer")],
            error: new Error("Response too long for the configured limit"),
          },
        ],
        provider: createProvider(async () => []),
      });

      assert.strictEqual(result.incomplete, true);
      assert.strictEqual(result.output[0].type, "message");
      if (result.output[0].type === "message") {
        assert.strictEqual(result.output[0].status, "incomplete");
      }
    });

    test("does not dispatch when the first round exhausts the output budget", async () => {
      const prepared = prepareSearch();
      let providerCalls = 0;
      const result = await runLoop({
        prepared,
        maxOutputTokens: 2,
        rounds: [
          {
            chunks: [internalCall(prepared), usagePart({ output: 2 })],
          },
        ],
        provider: createProvider(async () => {
          providerCalls++;
          return [];
        }),
      });

      assert.strictEqual(providerCalls, 0);
      assert.strictEqual(result.incomplete, true);
      assert.strictEqual(result.output[0].type, "web_search_call");
      if (result.output[0].type === "web_search_call") {
        assert.strictEqual(result.output[0].status, "failed");
      }
    });
  });

  suite("route and streaming protocol", () => {
    for (const stream of [false, true]) {
      test(`preserves client tool search alongside hosted web search (stream=${stream})`, async () => {
        let webSearches = 0;
        const app = createTestApp({
          rounds: [
            {
              chunks: [
                new vscode.LanguageModelToolCallPart(
                  "search-call",
                  CLIENT_TOOL_SEARCH_LM_NAME,
                  { query: "list projects" },
                ),
              ],
            },
          ],
          provider: createProvider(async () => {
            webSearches++;
            return [];
          }),
        });
        const response = await app.request("/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "gpt-5.6-test",
            input: "Discover the project listing tool",
            stream,
            tools: [
              webSearchTool(),
              {
                type: "tool_search",
                execution: "client",
                parameters: {
                  type: "object",
                  properties: { query: { type: "string" } },
                },
              },
            ],
          }),
        });
        assert.strictEqual(response.status, 200);
        const body = await response.text();
        const result = stream
          ? parseSseData(body).find(
              (event) => event.type === "response.completed",
            )?.response
          : JSON.parse(body);
        assert.strictEqual(result.output[0].type, "tool_search_call");
        assert.deepStrictEqual(result.output[0].arguments, {
          query: "list projects",
        });
        if (stream) {
          assert.ok(
            parseSseData(body).some(
              (event) =>
                event.type === "response.output_item.done" &&
                event.item.type === "tool_search_call",
            ),
          );
        }
        assert.strictEqual(webSearches, 0);
      });
    }

    test("rejects invalid search options before resolving the model", async () => {
      let modelResolutions = 0;
      const app = createTestApp({
        rounds: [],
        provider: createProvider(async () => []),
        onResolve: () => {
          modelResolutions++;
        },
      });
      const response = await app.request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-5.6-test",
          input: "Search",
          tools: [webSearchTool({ external_web_access: false })],
        }),
      });

      assert.strictEqual(response.status, 400);
      assert.strictEqual(modelResolutions, 0);
      assert.strictEqual(
        ((await response.json()) as any).error.type,
        "invalid_request_error",
      );
    });

    test("rejects invalid parallel_tool_calls before resolving the model", async () => {
      let modelResolutions = 0;
      const app = createTestApp({
        rounds: [],
        provider: createProvider(async () => []),
        onResolve: () => {
          modelResolutions++;
        },
      });
      const response = await app.request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-5.6-test",
          input: "Search",
          tools: [webSearchTool()],
          parallel_tool_calls: "false",
        }),
      });
      const body = (await response.json()) as any;

      assert.strictEqual(response.status, 400);
      assert.strictEqual(modelResolutions, 0);
      assert.strictEqual(body.error.param, "parallel_tool_calls");
    });

    test("preserves the legacy non-streaming envelope when search is not selected", async () => {
      const app = createTestApp({
        rounds: [
          {
            chunks: [
              new vscode.LanguageModelTextPart("No search needed."),
              usagePart(),
            ],
          },
        ],
        provider: createProvider(async () => []),
      });
      const response = await app.request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-5.6-test",
          input: "Hello",
          tools: [webSearchTool()],
        }),
      });
      const body = (await response.json()) as Record<string, unknown>;

      assert.strictEqual(response.status, 200);
      for (const field of [
        "background",
        "completed_at",
        "parallel_tool_calls",
        "reasoning",
        "tool_choice",
        "tools",
      ]) {
        assert.ok(!Object.hasOwn(body, field), `${field} must remain omitted`);
      }
    });

    test("preserves non-streaming text and client-call source order when search is skipped", async () => {
      const app = createTestApp({
        rounds: [
          {
            chunks: [
              new vscode.LanguageModelTextPart("Before. "),
              new vscode.LanguageModelToolCallPart("client-1", "get_weather", {
                value: "Miami",
              }),
              new vscode.LanguageModelTextPart("After."),
              usagePart(),
            ],
          },
        ],
        provider: createProvider(async () => []),
      });
      const response = await app.request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-5.6-test",
          input: "Hello",
          tools: [webSearchTool(), clientTool()],
        }),
      });
      const body = (await response.json()) as any;

      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual(
        body.output.map(({ type }: { type: string }) => type),
        ["message", "function_call", "message"],
      );
      assert.strictEqual(body.output[0].content[0].text, "Before. ");
      assert.strictEqual(body.output[2].content[0].text, "After.");
    });

    test("omits nullable tool controls from fallback model options", async () => {
      const requests: Array<{
        messages: readonly vscode.LanguageModelChatMessage[];
        options: vscode.LanguageModelChatRequestOptions;
      }> = [];
      const app = createTestApp({
        requests,
        rounds: [
          {
            chunks: [
              new vscode.LanguageModelTextPart("Search disabled."),
              usagePart(),
            ],
          },
        ],
        provider: createProvider(async () => []),
      });
      const response = await app.request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-5.6-test",
          input: "Hello",
          tools: [webSearchTool()],
          tool_choice: "none",
          max_tool_calls: null,
          parallel_tool_calls: null,
        }),
      });
      const modelOptions = requests[0].options.modelOptions as Record<
        string,
        unknown
      >;

      assert.strictEqual(response.status, 200);
      assert.ok(!Object.hasOwn(modelOptions, "max_tool_calls"));
      assert.ok(!Object.hasOwn(modelOptions, "parallel_tool_calls"));
    });

    test("emits successful search, source, citation, and terminal events in order", async () => {
      const requests: Array<{
        messages: readonly vscode.LanguageModelChatMessage[];
        options: vscode.LanguageModelChatRequestOptions;
      }> = [];
      let preparedName = "";
      const app = createTestApp({
        requests,
        rounds: [
          {
            chunks: [
              new vscode.LanguageModelToolCallPart(
                "search-1",
                "agent_maestro_web_search",
                { query: "latest Miami International game result" },
              ),
              usagePart(),
            ],
          },
          {
            chunks: [
              new vscode.LanguageModelTextPart(
                "Miami International won. https://example.com/game",
              ),
              usagePart(),
            ],
          },
        ],
        provider: createProvider(async () => [
          { title: "Game result", url: "https://example.com/game" },
        ]),
      });
      const response = await app.request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-5.6-test",
          input: "What's the latest game result of Miami Intl",
          stream: true,
          tools: [{ type: "web_search" }],
          include: ["web_search_call.action.sources"],
        }),
      });
      const body = await response.text();
      preparedName = requests[0].options.tools?.[0].name ?? "";
      const events = parseSseData(body);
      const types = events.map(({ type }) => type);

      assert.strictEqual(response.status, 200);
      assert.strictEqual(preparedName, "agent_maestro_web_search");
      assert.deepStrictEqual(types, [
        "response.created",
        "response.in_progress",
        "response.output_item.added",
        "response.web_search_call.in_progress",
        "response.web_search_call.searching",
        "response.web_search_call.completed",
        "response.output_item.done",
        "response.output_item.added",
        "response.content_part.added",
        "response.output_text.delta",
        "response.output_text.annotation.added",
        "response.output_text.done",
        "response.content_part.done",
        "response.output_item.done",
        "response.completed",
      ]);

      const deltaEvent = events.find(
        ({ type }) => type === "response.output_text.delta",
      );
      const doneEvent = events.find(
        ({ type }) => type === "response.output_text.done",
      );
      const annotationEvent = events.find(
        ({ type }) => type === "response.output_text.annotation.added",
      );
      const terminalEvent = events.find(
        ({ type }) => type === "response.completed",
      );
      assert.ok(deltaEvent);
      assert.ok(doneEvent);
      assert.ok(annotationEvent);
      assert.ok(terminalEvent);
      const delta = deltaEvent.delta;
      const done = doneEvent.text;
      assert.strictEqual(delta, done);
      const annotation = annotationEvent.annotation;
      assert.strictEqual(
        done.slice(annotation.start_index, annotation.end_index),
        annotation.url,
      );
      const terminal = terminalEvent.response;
      assert.deepStrictEqual(terminal.output[0].action.sources, [
        { type: "url", url: "https://example.com/game" },
      ]);
      assert.doesNotMatch(
        body,
        /__agent_maestro|function_call.*agent_maestro_web_search/,
      );
    });

    test("omits searching for invalid private input but completes the call lifecycle", async () => {
      const app = createTestApp({
        rounds: [
          {
            chunks: [
              new vscode.LanguageModelToolCallPart(
                "search-1",
                "agent_maestro_web_search",
                { query: "x" },
              ),
              usagePart(),
            ],
          },
          {
            chunks: [
              new vscode.LanguageModelTextPart(
                "No valid search was performed.",
              ),
              usagePart(),
            ],
          },
        ],
        provider: createProvider(async () => {
          throw new Error("must not run");
        }),
      });
      const response = await app.request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-5.6-test",
          input: "Search",
          stream: true,
          tools: [webSearchTool()],
        }),
      });
      const body = await response.text();

      assert.doesNotMatch(body, /response\.web_search_call\.searching/);
      assert.match(body, /response\.web_search_call\.in_progress/);
      assert.match(body, /response\.web_search_call\.completed/);
      assert.match(body, /"status":"failed"/);
      assert.match(body, /response\.completed/);
    });

    test("includes searching for dispatched provider failures", async () => {
      const app = createTestApp({
        rounds: [
          {
            chunks: [
              new vscode.LanguageModelToolCallPart(
                "search-1",
                "agent_maestro_web_search",
                { query: "latest result" },
              ),
              usagePart(),
            ],
          },
          {
            chunks: [
              new vscode.LanguageModelTextPart("Search was unavailable."),
              usagePart(),
            ],
          },
        ],
        provider: createProvider(async () => {
          throw new Error("provider unavailable");
        }),
      });
      const response = await app.request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-5.6-test",
          input: "Search",
          stream: true,
          tools: [webSearchTool()],
        }),
      });
      const body = await response.text();

      assert.match(body, /response\.web_search_call\.searching/);
      assert.match(body, /"type":"web_search_call".*"status":"failed"/);
      assert.match(body, /response\.completed/);
    });

    test("replays buffered ordinary output when automatic choice skips search", async () => {
      let providerCalls = 0;
      const app = createTestApp({
        rounds: [
          {
            chunks: [
              new vscode.LanguageModelTextPart("No search needed."),
              usagePart(),
            ],
          },
        ],
        provider: createProvider(async () => {
          providerCalls++;
          return [];
        }),
      });
      const response = await app.request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-5.6-test",
          input: "Hello",
          stream: true,
          tools: [webSearchTool()],
        }),
      });
      const body = await response.text();

      assert.strictEqual(providerCalls, 0);
      assert.doesNotMatch(body, /response\.web_search_call/);
      assert.match(body, /No search needed/);
      assert.match(body, /response\.completed/);
    });

    test("preserves OpenAI SDK search items across provider-wait heartbeats", async () => {
      let releaseSearch!: () => void;
      const searchReleased = new Promise<void>((resolve) => {
        releaseSearch = resolve;
      });
      const app = createTestApp({
        rounds: [
          {
            chunks: [
              new vscode.LanguageModelToolCallPart(
                "search-1",
                "agent_maestro_web_search",
                { query: "latest result" },
              ),
              usagePart(),
            ],
          },
          {
            chunks: [new vscode.LanguageModelTextPart("Done."), usagePart()],
          },
        ],
        provider: createProvider(async () => {
          await searchReleased;
          return [];
        }),
      });
      const client = new OpenAI({
        apiKey: "test",
        baseURL: "http://localhost/v1",
        maxRetries: 0,
        fetch: async (input, init) => app.request(new Request(input, init)),
      });
      const stream = client.responses.stream({
        model: "gpt-5.6-test",
        input: "Search",
        tools: [{ type: "web_search" }],
      });
      const events: Record<string, any>[] = [];
      let searchPending = false;
      stream.on("event", (event) => {
        events.push(event);
        if (event.type === "response.web_search_call.searching") {
          searchPending = true;
        }
        if (searchPending && (event as { type: string }).type === "keepalive") {
          releaseSearch();
        }
      });
      try {
        const response = await stream.finalResponse();
        assert.strictEqual(response.output_text, "Done.");
        assert.strictEqual(response.output.length, 2);
        assert.strictEqual(response.output[0].type, "web_search_call");
        assert.strictEqual(response.output[0].status, "completed");
      } finally {
        releaseSearch();
        stream.abort();
      }
      const searching = events.findIndex(
        ({ type }) => type === "response.web_search_call.searching",
      );
      const searchCompleted = events.findIndex(
        ({ type }) => type === "response.web_search_call.completed",
      );
      assert.ok(searching > 0);
      assert.ok(searchCompleted > searching);
      assert.ok(
        events
          .slice(searching + 1, searchCompleted)
          .some(({ type }) => type === "keepalive"),
      );
      assert.deepStrictEqual(
        events.map(({ sequence_number }) => sequence_number),
        events.map((_, index) => index),
      );
      assert.ok(
        events
          .filter(({ response }) => response)
          .every(({ response }) => response.id === events[0].response.id),
      );
      assert.strictEqual(events.at(-1)?.type, "response.completed");
      assert.ok(
        events
          .filter(({ type }) => type === "keepalive")
          .every((event) => !("response" in event)),
      );
    });

    test("echoes parallel_tool_calls false on the disabled-search fallback stream", async () => {
      const app = createTestApp({
        rounds: [
          {
            chunks: [
              new vscode.LanguageModelTextPart("Search disabled."),
              usagePart(),
            ],
          },
        ],
        provider: createProvider(async () => {
          throw new Error("must not run");
        }),
      });
      const response = await app.request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-5.6-test",
          input: "Hello",
          stream: true,
          tools: [webSearchTool()],
          tool_choice: "none",
          parallel_tool_calls: false,
        }),
      });
      const events = parseSseData(await response.text());
      const completed = events.find(
        ({ type }) => type === "response.completed",
      );

      assert.ok(completed);
      assert.strictEqual(completed.response.parallel_tool_calls, false);
      assert.ok(
        events
          .filter(({ response }) => response)
          .every(({ response }) => response.parallel_tool_calls === false),
      );
    });

    test("emits response.incomplete and never response.completed on budget exhaustion", async () => {
      const app = createTestApp({
        rounds: [
          {
            chunks: [
              new vscode.LanguageModelToolCallPart(
                "search-1",
                "agent_maestro_web_search",
                { query: "latest result" },
              ),
              usagePart({ output: 2 }),
            ],
          },
        ],
        provider: createProvider(async () => {
          throw new Error("must not run");
        }),
      });
      const response = await app.request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-5.6-test",
          input: "Search",
          stream: true,
          max_output_tokens: 2,
          tools: [webSearchTool()],
        }),
      });
      const body = await response.text();

      assert.match(body, /event: response\.incomplete/);
      assert.match(body, /"reason":"max_output_tokens"/);
      assert.doesNotMatch(body, /event: response\.completed/);
      assert.doesNotMatch(body, /response\.web_search_call\.searching/);
    });

    test("includes the next sequence_number on response.failed", async () => {
      const app = createTestApp({
        rounds: [
          {
            chunks: [
              new vscode.LanguageModelToolCallPart(
                "search-1",
                "agent_maestro_web_search",
                { query: "latest result" },
              ),
              usagePart(),
            ],
          },
          {
            chunks: [],
            error: new Error("synthesis failed"),
          },
        ],
        provider: createProvider(async () => []),
      });
      const response = await app.request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-5.6-test",
          input: "Search",
          stream: true,
          tools: [webSearchTool()],
        }),
      });
      const events = parseSseData(await response.text());
      const failed = events.find(({ type }) => type === "response.failed");
      assert.ok(failed);
      assert.strictEqual(failed.sequence_number, events.length - 1);
      assert.ok(!events.some(({ type }) => type === "response.completed"));
    });

    suite("stale model handle recovery", () => {
      test("later rounds and citation budgeting use the recovered handle", async () => {
        const prepared = prepareSearch();
        const requests: Array<{
          messages: readonly vscode.LanguageModelChatMessage[];
          options: vscode.LanguageModelChatRequestOptions;
        }> = [];
        const fresh = createRoundModel(
          [
            { chunks: [internalCall(prepared), usagePart()] },
            {
              chunks: [
                new vscode.LanguageModelTextPart("Miami International won."),
                usagePart(),
              ],
            },
          ],
          requests,
        );
        const { stale, calls } = staleHandleOf(fresh);
        const originalGetChatModels = chatModelsCache.getChatModels;
        chatModelsCache.getChatModels = async () => [fresh];
        const lifecycle = new LanguageModelRequestLifecycle(
          new AbortController().signal,
          1_000,
        );
        try {
          const result = await runOpenAIResponsesWebSearchLoop({
            client: stale,
            messages: [vscode.LanguageModelChatMessage.User("Search")],
            baseRequestOptions: {
              justification: "test",
              tools: prepared.tools,
              toolMode: prepared.toolMode,
            },
            preparedTools: prepared,
            provider: createProvider(async () => [
              { title: "Result", url: "https://example.com/latest" },
            ]),
            lifecycle,
            providerTimeoutMs: 100,
          });

          assert.deepStrictEqual(calls, { send: 1, countTokens: 0 });
          assert.strictEqual(requests.length, 2);
          assert.strictEqual(result.incomplete, false);
          const message = result.output[1];
          assert.ok(
            message.type === "message" &&
              message.content[0].type === "output_text" &&
              /Sources:\n- https:\/\/example\.com\/latest/.test(
                message.content[0].text,
              ),
          );
        } finally {
          chatModelsCache.getChatModels = originalGetChatModels;
          lifecycle.dispose();
        }
      });

      test("preserves Copilot Gemini normalized client tool schemas in hosted web search requests", async () => {
        const requests: Array<{
          messages: readonly vscode.LanguageModelChatMessage[];
          options: vscode.LanguageModelChatRequestOptions;
        }> = [];
        const geminiModel: vscode.LanguageModelChat = {
          ...createRoundModel(
            [
              {
                chunks: [new vscode.LanguageModelTextPart("Done"), usagePart()],
              },
            ],
            requests,
          ),
          id: "gemini-4-neon",
          name: "Gemini 4 Neon",
          family: "gemini-4-neon",
        };
        const app = new OpenAPIHono();
        registerOpenaiResponsesRoutes(app, {
          heartbeatIntervalMs: 5,
          providerTimeoutMs: 100,
          requestTimeoutMs: 1_000,
          resolveChatModelClient: async () => ({ client: geminiModel }),
          webSearchProvider: createProvider(async () => []),
        });

        const response = await app.request("/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "gemini-4-neon",
            input: "Check incidents",
            tools: [
              webSearchTool(),
              {
                type: "function",
                name: "search_incidents",
                description: "Search incidents",
                parameters: {
                  type: "object",
                  properties: {
                    severity: {
                      type: "array",
                      enum: [1, 2, 3],
                      items: { type: "integer" },
                    },
                    value: true,
                  },
                },
              },
            ],
          }),
        });

        assert.strictEqual(response.status, 200);
        assert.strictEqual(requests.length, 1);
        const searchIncidents = requests[0].options.tools?.find(
          (t) => t.name === "search_incidents",
        );
        assert.deepStrictEqual(searchIncidents?.inputSchema, {
          type: "object",
          properties: {
            severity: {
              type: "array",
              items: { type: "integer", enum: [1, 2, 3] },
            },
            value: {},
          },
        });
      });

      test("re-applies Copilot tool schema normalization per attempt across stale auto-handle family switches", async () => {
        const rawInputSchema = {
          type: "object",
          properties: {
            severity: {
              type: "array",
              enum: [1, 2],
              items: { type: "integer" },
            },
            value: true,
          },
        };
        const normalizedInputSchema = {
          type: "object",
          properties: {
            severity: {
              type: "array",
              items: { type: "integer", enum: [1, 2] },
            },
            value: {},
          },
        };

        const runFamilySwitch = async (
          staleFamily: string,
          freshFamily: string,
        ) => {
          const requests: Array<{
            messages: readonly vscode.LanguageModelChatMessage[];
            options: vscode.LanguageModelChatRequestOptions;
          }> = [];
          const freshModel: vscode.LanguageModelChat = {
            ...createRoundModel(
              [
                {
                  chunks: [
                    new vscode.LanguageModelTextPart("Done"),
                    usagePart(),
                  ],
                },
              ],
              requests,
            ),
            id: "auto",
            name: "Auto",
            family: freshFamily,
          };
          const staleModel: vscode.LanguageModelChat = {
            ...freshModel,
            family: staleFamily,
            sendRequest: async (messages, options) => {
              requests.push({ messages, options: options ?? {} });
              throw vscode.LanguageModelError.NotFound("auto");
            },
          };

          let resolves = 0;
          const app = new OpenAPIHono();
          registerOpenaiResponsesRoutes(app, {
            heartbeatIntervalMs: 5,
            providerTimeoutMs: 100,
            requestTimeoutMs: 1_000,
            resolveChatModelClient: async () => ({
              client: resolves++ === 0 ? staleModel : freshModel,
            }),
            webSearchProvider: createProvider(async () => []),
          });

          const response = await app.request("/v1/responses", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              model: "auto",
              input: "Check incidents",
              tools: [
                webSearchTool(),
                {
                  type: "function",
                  name: "search_incidents",
                  description: "Search incidents",
                  parameters: rawInputSchema,
                },
              ],
            }),
          });

          assert.strictEqual(response.status, 200);
          assert.strictEqual(requests.length, 2);
          return requests.map(
            (r) =>
              r.options.tools?.find((t) => t.name === "search_incidents")
                ?.inputSchema,
          );
        };

        // GPT stale -> Gemini fresh: retry must receive Gemini-normalized schema.
        const [gptAttempt, geminiRetry] = await runFamilySwitch(
          "gpt-5",
          "gemini-4-neon",
        );
        assert.deepStrictEqual(gptAttempt, rawInputSchema);
        assert.deepStrictEqual(geminiRetry, normalizedInputSchema);

        // Gemini stale -> GPT fresh: retry must receive the original raw schema.
        const [geminiAttempt, gptRetry] = await runFamilySwitch(
          "gemini-4-neon",
          "gpt-5",
        );
        assert.deepStrictEqual(geminiAttempt, normalizedInputSchema);
        assert.deepStrictEqual(gptRetry, rawInputSchema);
      });
    });
  });
});
