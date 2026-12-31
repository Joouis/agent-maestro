import Anthropic from "@anthropic-ai/sdk";
import { GoogleGenAI } from "@google/genai";
import { getRequestListener } from "@hono/node-server";
import { OpenAPIHono } from "@hono/zod-openapi";
import * as assert from "assert";
import { encode } from "jpeg-js";
import { once } from "node:events";
import { createServer } from "node:http";
import OpenAI from "openai";
import * as vscode from "vscode";

import { registerAnthropicRoutes } from "../../server/routes/anthropicRoutes";
import { registerGeminiRoutes } from "../../server/routes/geminiRoutes";
import { registerOpenaiChatRoutes } from "../../server/routes/openai/openaiChatRoutes";
import { registerOpenaiResponsesRoutes } from "../../server/routes/openai/openaiResponsesRoutes";
import {
  type MissingToolCallBoundaryDiagnostic,
  extractMissingToolCallId,
  inspectMissingToolCallAtLmBoundary,
} from "../../server/utils/errorDiagnostics";
import {
  ThinkingPart,
  getThinkingRuntime,
} from "../../server/utils/languageModelThinking";
import { CLIENT_TOOL_SEARCH_LM_NAME } from "../../server/utils/openaiResponses";
import { clearImageThumbnailCache } from "../../server/utils/responseImages";
import { logger } from "../../utils/logger";

suite("Normalized history through official SDKs", () => {
  for (const stream of [false, true] as const) {
    test(`Responses client tool search loads tools and replays its history (stream=${stream})`, async () => {
      let requestCount = 0;
      const query = { query: "list accessible projects" };
      const discovered: OpenAI.Responses.Tool = {
        type: "namespace",
        name: "ado_office",
        description: "Azure DevOps",
        tools: [
          {
            type: "function",
            name: "core_list_projects",
            description: "List projects",
            parameters: {
              type: "object",
              properties: { top: { type: "integer" } },
            },
            strict: false,
          },
        ],
      };
      const model = {
        id: "gpt-test",
        name: "Test",
        family: "gpt",
        vendor: "copilot",
        version: "test",
        maxInputTokens: 200000,
        countTokens: async () => 1,
        sendRequest: async (messages, options) => {
          requestCount++;
          const availableTools = options?.tools;
          assert.ok(availableTools);
          assert.ok(
            availableTools.some(
              (tool) => tool.name === CLIENT_TOOL_SEARCH_LM_NAME,
            ),
          );
          if (requestCount === 1) {
            assert.strictEqual(availableTools.length, 1);
          } else {
            const tool = availableTools.find(
              (tool) => tool.name === "ado_office__core_list_projects",
            );
            assert.ok(tool, "Search results must become callable tools");
            const parts = messages.flatMap((message) => message.content);
            const call = parts.find(
              (part) => part instanceof vscode.LanguageModelToolCallPart,
            );
            const result = parts.find(
              (part) => part instanceof vscode.LanguageModelToolResultPart,
            );
            assert.ok(call instanceof vscode.LanguageModelToolCallPart);
            assert.ok(result instanceof vscode.LanguageModelToolResultPart);
            assert.strictEqual(call.callId, "search-call");
            assert.strictEqual(result.callId, call.callId);
            assert.strictEqual(call.name, CLIENT_TOOL_SEARCH_LM_NAME);
            assert.deepStrictEqual(call.input, query);
          }
          return {
            stream: (async function* () {
              yield requestCount === 1
                ? new vscode.LanguageModelToolCallPart(
                    "search-call",
                    CLIENT_TOOL_SEARCH_LM_NAME,
                    query,
                  )
                : new vscode.LanguageModelToolCallPart(
                    "project-call",
                    "ado_office__core_list_projects",
                    { top: 1 },
                  );
            })(),
            text: (async function* () {})(),
          };
        },
      } as vscode.LanguageModelChat;
      const app = new OpenAPIHono();
      registerOpenaiResponsesRoutes(app, {
        requestTimeoutMs: 2000,
        resolveChatModelClient: async () => ({ client: model }),
      });
      const client = new OpenAI({
        apiKey: "test",
        baseURL: "http://localhost/v1",
        maxRetries: 0,
        fetch: async (input, init) => app.request(new Request(input, init)),
      });
      const tools: OpenAI.Responses.Tool[] = [
        {
          type: "tool_search",
          execution: "client",
          description: "Discover client tools",
          parameters: {
            type: "object",
            properties: { query: { type: "string" } },
            required: ["query"],
          },
        },
      ];
      const input: OpenAI.Responses.ResponseInput = [
        { role: "user", content: "List accessible projects" },
      ];
      for (let round = 0; round < 2; round++) {
        const response = await client.responses.create({
          model: model.id,
          tools,
          input,
          tool_choice: "required",
          stream,
        });
        let output: OpenAI.Responses.ResponseOutputItem[] = [];
        const lifecycle: string[] = [];
        if ("output" in response) {
          output = response.output;
        } else {
          for await (const event of response) {
            if (
              event.type === "response.output_item.added" ||
              event.type === "response.output_item.done"
            ) {
              lifecycle.push(event.item.type);
            }
            if (event.type === "response.completed") {
              output = event.response.output;
            }
          }
        }
        assert.strictEqual(output.length, 1);
        const call = output[0];
        if (round === 0) {
          assert.strictEqual(call.type, "tool_search_call");
          if (call.type !== "tool_search_call") {
            assert.fail("Expected native tool_search_call, not function_call");
          }
          assert.strictEqual(call.call_id, "search-call");
          assert.strictEqual(call.execution, "client");
          assert.deepStrictEqual(call.arguments, query);
          if (stream) {
            assert.deepStrictEqual(lifecycle, [
              "tool_search_call",
              "tool_search_call",
            ]);
          }
          input.push(call, {
            type: "tool_search_output",
            ...(stream ? {} : { execution: "client" as const }),
            call_id: call.call_id,
            tools: [discovered],
          });
        } else {
          assert.strictEqual(call.type, "function_call");
          if (call.type !== "function_call") {
            assert.fail("Expected discovered function call");
          }
          assert.strictEqual(call.namespace, "ado_office");
          assert.strictEqual(call.name, "core_list_projects");
          assert.strictEqual(call.arguments, '{"top":1}');
        }
      }
      assert.strictEqual(requestCount, 2);
    });
  }

  test("invalid client search history and declarations return HTTP 400", async () => {
    let requests = 0;
    const app = responsesApp({
      ...modelMetadata,
      sendRequest: async () => {
        requests++;
        throw new Error("Invalid search must fail before model dispatch");
      },
    });
    for (const payload of [
      { input: "Discover tools", tools: [{ type: "tool_search" }] },
      {
        input: [
          {
            type: "tool_search_output",
            call_id: "search-call",
            tools: "invalid",
          },
        ],
      },
    ]) {
      const response = await app.request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: modelMetadata.id, ...payload }),
      });
      assert.strictEqual(response.status, 400);
      const body = await response.json();
      assert.strictEqual(body.error.code, "invalid_tool_search");
    }
    assert.strictEqual(requests, 0);
  });

  for (const stream of [false, true]) {
    test(`Responses skips invalid, colliding and orphaned discovered tools on later turns (stream=${stream})`, async () => {
      let requests = 0;
      const app = responsesApp({
        ...modelMetadata,
        sendRequest: async (_messages, options) => {
          requests++;
          assert.deepStrictEqual(
            options?.tools?.map((tool) => tool.name),
            [CLIENT_TOOL_SEARCH_LM_NAME, "existing", "good", "mcp__valid"],
          );
          return {
            stream: (async function* () {
              yield new vscode.LanguageModelToolCallPart(
                `next-search-${requests}`,
                CLIENT_TOOL_SEARCH_LM_NAME,
                { query: "continue" },
              );
            })(),
            text: (async function* () {})(),
          };
        },
      } as vscode.LanguageModelChat);
      const input = [
        { role: "user", content: "Discover tools" },
        {
          type: "tool_search_output",
          call_id: "orphan",
          tools: [{ type: "function", name: "orphaned" }],
        },
        {
          type: "tool_search_call",
          call_id: "search-call",
          arguments: { query: "tools" },
        },
        {
          type: "tool_search_output",
          call_id: "search-call",
          tools: [
            { type: "namespace", name: "bad", tools: {} },
            { type: "namespace", name: "bad", tools: [null] },
            { type: "tool_search", execution: "server" },
            { type: "function", name: "tool_search" },
            { type: "custom", name: "tool_search" },
            { type: "function", name: "existing" },
            { type: "function", name: "bad-schema", parameters: [] },
            null,
            { type: "function", name: "good" },
            {
              type: "namespace",
              name: "mcp",
              tools: [
                null,
                { type: "tool_search", execution: "server" },
                { type: "function", name: "bad-schema", parameters: [] },
                { type: "function", name: "valid" },
              ],
            },
          ],
        },
      ];
      // Reusing the same external output must not poison future requests.
      for (let turn = 0; turn < 2; turn++) {
        const response = await app.request("/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: modelMetadata.id,
            input,
            tools: [
              { type: "tool_search", parameters: { type: "object" } },
              { type: "function", name: "existing" },
            ],
            tool_choice: "required",
            stream,
          }),
        });
        assert.strictEqual(response.status, 200);
        const body = await response.text();
        assert.ok(body.includes("tool_search_call"));
        assert.ok(!body.includes('"type":"error"'));
      }
      assert.strictEqual(requests, 2);
    });
  }

  test("Responses supports null client execution but rejects a named function choice for native search", async () => {
    let requests = 0;
    const app = responsesApp({
      ...modelMetadata,
      sendRequest: async () => {
        requests++;
        return {
          stream: (async function* () {
            yield new vscode.LanguageModelToolCallPart(
              "search-call",
              CLIENT_TOOL_SEARCH_LM_NAME,
              { query: "tools" },
            );
          })(),
          text: (async function* () {})(),
        };
      },
    } as vscode.LanguageModelChat);
    for (const tool_choice of [
      "required",
      { type: "function", name: "tool_search" },
    ]) {
      const response = await app.request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: modelMetadata.id,
          input: "Discover tools",
          tools: [
            {
              type: "tool_search",
              execution: null,
              parameters: { type: "object" },
            },
          ],
          tool_choice,
        }),
      });
      assert.strictEqual(
        response.status,
        tool_choice === "required" ? 200 : 400,
      );
    }
    assert.strictEqual(requests, 1);
  });

  const modelMetadata = {
    id: "gpt-reasoning-test",
    name: "Test",
    family: "gpt",
    vendor: "copilot",
    version: "test",
    maxInputTokens: 200000,
    countTokens: async () => 1,
  };
  const responsesApp = (model: vscode.LanguageModelChat) => {
    const app = new OpenAPIHono();
    registerOpenaiResponsesRoutes(app, {
      requestTimeoutMs: 2000,
      resolveChatModelClient: async () => ({ client: model }),
    });
    return app;
  };
  const responsesClient = (app: OpenAPIHono) =>
    new OpenAI({
      apiKey: "test",
      baseURL: "http://localhost/v1",
      maxRetries: 0,
      fetch: async (input, init) => app.request(new Request(input, init)),
    });

  for (const stream of [false, true]) {
    for (const mode of ["send", "first chunk", "after output", "persistent"]) {
      test(
        "Responses limits 413 retries, " + mode + " stream=" + stream,
        async () => {
          const data = encode(
            { width: 800, height: 600, data: Buffer.alloc(800 * 600 * 4, 127) },
            95,
          ).data;
          const sizes: number[] = [];
          const app = responsesApp({
            ...modelMetadata,
            sendRequest: async (
              messages: vscode.LanguageModelChatMessage[],
            ) => {
              const part = messages
                .flatMap((m) => m.content)
                .find(
                  (p) => p instanceof vscode.LanguageModelDataPart,
                ) as vscode.LanguageModelDataPart;
              sizes.push(part.data.byteLength);
              const fail = new Error("Request Failed: 413");
              if (
                mode === "persistent" ||
                (mode === "send" && sizes.length === 1)
              ) {
                throw fail;
              }
              return {
                stream: (async function* () {
                  if (sizes.length === 1) {
                    if (mode === "after output") {
                      yield new vscode.LanguageModelTextPart("partial");
                    }
                    throw fail;
                  }
                  yield new vscode.LanguageModelTextPart("done");
                })(),
                text: (async function* () {})(),
              };
            },
          } as vscode.LanguageModelChat);
          const image = {
            type: "input_image",
            image_url: "data:image/jpeg;base64," + data.toString("base64"),
            detail: "auto",
          };
          const res = await app.request("/v1/responses", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              model: modelMetadata.id,
              input: [{ role: "user", content: [image, image] }],
              stream,
            }),
          });
          const body = await res.text();
          assert.strictEqual(sizes.length, mode === "after output" ? 1 : 2);
          if (sizes.length === 2) {
            assert.ok(sizes[1] < sizes[0]);
          }
          if (mode === "persistent" || mode === "after output") {
            assert.match(body, /request_too_large/);
          } else {
            assert.match(body, /done/);
            assert.ok(!body.includes("request_too_large"));
          }
        },
      );
    }
    test(`Responses reports upstream 413 once (stream=${stream})`, async () => {
      let attempts = 0;
      const app = responsesApp({
        ...modelMetadata,
        sendRequest: async () => {
          attempts++;
          throw new Error(
            'Request Failed: 413 {"error":{"message":"failed to parse request"}}',
          );
        },
      } as vscode.LanguageModelChat);
      const res = await app.request("/v1/responses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: modelMetadata.id,
          input: "hello",
          stream,
        }),
      });
      const body = await res.text();
      assert.strictEqual(attempts, 1);
      assert.strictEqual(res.status, stream ? 200 : 413);
      const error = stream
        ? JSON.parse(
            body
              .split("\n")
              .filter((line) => line.startsWith("data: "))
              .at(-1)!
              .slice(6),
          ).response.error
        : JSON.parse(body).error;
      assert.strictEqual(error.code, "request_too_large");
      assert.match(error.message, /compact/i);
    });
    test(`Responses reports status-only and cause-wrapped 413 rejections cleanly (stream=${stream})`, async () => {
      for (const rejection of [
        { status: 413 },
        new Error("Request Failed: request_too_large Payload exceeds limit"),
        new Error("LanguageModelError: upstream error", {
          cause: new Error("Request Failed: 413 Payload Too Large"),
        }),
      ]) {
        const app = responsesApp({
          ...modelMetadata,
          sendRequest: async () => {
            throw rejection;
          },
        } as vscode.LanguageModelChat);
        const res = await app.request("/v1/responses", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: modelMetadata.id,
            input: "hello",
            stream,
          }),
        });
        const body = await res.text();
        assert.strictEqual(res.status, stream ? 200 : 413);
        const error = stream
          ? JSON.parse(
              body
                .split("\n")
                .filter((line) => line.startsWith("data: "))
                .at(-1)!
                .slice(6),
            ).response.error
          : JSON.parse(body).error;
        assert.strictEqual(error.code, "request_too_large");
      }
    });
    test(`Responses classifies provider reasoning conflicts correctly (stream=${stream})`, async () => {
      const runtime = getThinkingRuntime()!;
      const model = {
        ...modelMetadata,
        sendRequest: async () => ({
          stream: (async function* () {
            for (const encrypted_content of [
              "first-private-state",
              "second-private-state",
            ]) {
              yield new runtime.Thinking("", "same-provider-id", {
                encrypted_content,
                vscode_thinking_origin_api: "responses",
              });
            }
          })(),
          text: (async function* () {})(),
        }),
      } as vscode.LanguageModelChat;
      const app = responsesApp(model);
      const response = await app.request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: model.id, input: "Check", stream }),
      });
      const body = await response.text();
      assert.ok(!body.includes("second-private-state"));
      if (!stream) {
        assert.ok(!body.includes("first-private-state"));
        assert.strictEqual(response.status, 502);
        const result = JSON.parse(body);
        assert.strictEqual(result.error.type, "upstream_error");
        assert.strictEqual(result.error.param, null);
        assert.strictEqual(result.error.code, "invalid_provider_reasoning");
      } else {
        assert.strictEqual(response.status, 200);
        const events = body
          .split("\n")
          .filter((line) => line.startsWith("data: "))
          .map((line) => JSON.parse(line.slice(6)));
        assert.strictEqual(events.at(-1).type, "response.failed");
        assert.strictEqual(
          events.at(-1).response.error.code,
          "invalid_provider_reasoning",
        );
        assert.ok(
          !JSON.stringify(events.at(-1)).includes("first-private-state"),
        );
        assert.ok(!events.some((event) => event.type === "response.completed"));
        const reasoningDone = events.filter(
          (event) =>
            event.type === "response.output_item.done" &&
            event.item.type === "reasoning",
        );
        assert.strictEqual(reasoningDone.length, 1);
        assert.strictEqual(
          reasoningDone[0].item.encrypted_content,
          "am_reasoning_v1:16:same-provider-idfirst-private-state",
        );
      }
    });
  }

  test("Responses proactively shrinks older images on attempt 1 only for Copilot and does not treat pre-dispatch JSON SyntaxError as 413", async () => {
    clearImageThumbnailCache();
    const large = encode(
      { width: 1664, height: 1109, data: Buffer.alloc(1664 * 1109 * 4, 125) },
      80,
    ).data;
    const image = {
      type: "input_image",
      image_url: "data:image/jpeg;base64," + large.toString("base64"),
      detail: "auto",
    };
    const sixImages = Array.from({ length: 6 }, () => image);

    for (const vendor of ["copilot", "other"] as const) {
      let dispatchedParts: vscode.LanguageModelDataPart[] = [];
      const app = responsesApp({
        ...modelMetadata,
        vendor,
        sendRequest: async (messages: vscode.LanguageModelChatMessage[]) => {
          dispatchedParts = messages
            .flatMap((m) => m.content)
            .filter(
              (p): p is vscode.LanguageModelDataPart =>
                p instanceof vscode.LanguageModelDataPart,
            );
          return {
            stream: (async function* () {
              yield new vscode.LanguageModelTextPart("ok");
            })(),
            text: (async function* () {})(),
          };
        },
      } as vscode.LanguageModelChat);
      const res = await app.request("/v1/responses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: modelMetadata.id,
          input: [{ role: "user", content: sixImages }],
          stream: false,
        }),
      });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(dispatchedParts.length, 6);
      if (vendor === "copilot") {
        assert.ok(dispatchedParts[0].data.byteLength < large.byteLength);
        assert.strictEqual(dispatchedParts[0].mimeType, "image/jpeg");
        assert.strictEqual(
          dispatchedParts[5].data.byteLength,
          large.byteLength,
        );
      } else {
        assert.strictEqual(
          dispatchedParts[0].data.byteLength,
          large.byteLength,
        );
      }
    }

    // Malformed JSON containing "HTTP 413" must not be misclassified as upstream 413.
    const syntaxApp = responsesApp({
      ...modelMetadata,
      sendRequest: async () => {
        throw new Error("should not dispatch");
      },
    } as vscode.LanguageModelChat);
    const badJsonRes = await syntaxApp.request("/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{"bad": HTTP 413',
    });
    assert.notStrictEqual(badJsonRes.status, 413);

    // Client disconnect during initial image shrinking (triggered mid-loop on a
    // setImmediate yield) returns 499 instead of opening an SSE 200 stream.
    clearImageThumbnailCache();
    const distinctLargeImages = [60, 90, 120, 150, 180, 210].map((fill) => ({
      type: "input_image",
      image_url:
        "data:image/jpeg;base64," +
        encode(
          {
            width: 1664,
            height: 1109,
            data: Buffer.alloc(1664 * 1109 * 4, fill),
          },
          80,
        ).data.toString("base64"),
      detail: "auto",
    }));
    let sentAfterAbort = false;
    const abortController = new AbortController();
    const abortApp = responsesApp({
      ...modelMetadata,
      sendRequest: async () => {
        sentAfterAbort = true;
        throw new Error("should not dispatch after disconnect");
      },
    } as vscode.LanguageModelChat);
    const abortResPromise = abortApp.request("/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: modelMetadata.id,
        input: [{ role: "user", content: distinctLargeImages }],
        stream: true,
      }),
      signal: abortController.signal,
    });
    // Let JSON parsing and the first image resize start, then abort at the
    // event-loop yield between images.
    await new Promise<void>((resolve) => setImmediate(resolve));
    abortController.abort();
    const abortRes = await abortResPromise;
    assert.strictEqual(abortRes.status, 499);
    assert.strictEqual(sentAfterAbort, false);

    // Client disconnect during 413 retry image shrinking takes precedence over the original 413
    // even when older images are already within retry dimensions (so shrinkHistoryImages returns false).
    clearImageThumbnailCache();
    const alreadySmallForRetry = {
      type: "input_image",
      image_url:
        "data:image/jpeg;base64," +
        encode(
          {
            width: 400,
            height: 300,
            data: Buffer.alloc(400 * 300 * 4, 100),
          },
          80,
        ).data.toString("base64"),
      detail: "auto",
    };
    const retryAbortController = new AbortController();
    let retrySendCalls = 0;
    const retryAbortApp = responsesApp({
      ...modelMetadata,
      sendRequest: async () => {
        retrySendCalls++;
        setImmediate(() => retryAbortController.abort());
        throw new Error("Request Failed: 413");
      },
    } as vscode.LanguageModelChat);
    const retryAbortRes = await retryAbortApp.request("/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: modelMetadata.id,
        input: [
          {
            role: "user",
            content: [
              alreadySmallForRetry,
              alreadySmallForRetry,
              alreadySmallForRetry,
            ],
          },
        ],
        stream: false,
      }),
      signal: retryAbortController.signal,
    });
    assert.strictEqual(retrySendCalls, 1);
    assert.strictEqual(retryAbortRes.status, 499);

    // Non-Error rejection during post-stream countTokens still emits SSE response.failed
    // with a clean fallback message instead of "[object Object]".
    const countTokensFailApp = responsesApp({
      ...modelMetadata,
      countTokens: () => Promise.reject({ status: 500 }),
      sendRequest: async () => ({
        stream: (async function* () {
          yield new vscode.LanguageModelTextPart("hi");
        })(),
        text: (async function* () {})(),
      }),
    } as unknown as vscode.LanguageModelChat);
    const ctRes = await countTokensFailApp.request("/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: modelMetadata.id,
        input: "hello",
        stream: true,
      }),
    });
    assert.strictEqual(ctRes.status, 200);
    const ctBody = await ctRes.text();
    const ctLast = JSON.parse(
      ctBody
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .at(-1)!
        .slice(6),
    );
    assert.strictEqual(ctLast.type, "response.failed");
    assert.strictEqual(ctLast.response.error.code, "server_error");
    assert.strictEqual(ctLast.response.error.message, "Internal server error");
  });

  test("Responses still classifies conflicting input reasoning as a client error", async () => {
    let requests = 0;
    const model = {
      id: "gpt-input-conflict",
      sendRequest: async () => {
        requests++;
        throw new Error("Unexpected dispatch");
      },
    } as unknown as vscode.LanguageModelChat;
    const app = responsesApp(model);
    const response = await app.request("/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: model.id,
        input: [
          {
            type: "reasoning",
            id: "same-id",
            summary: [],
            encrypted_content: "first",
          },
          {
            type: "reasoning",
            id: "same-id",
            summary: [],
            encrypted_content: "second",
          },
        ],
      }),
    });
    assert.strictEqual(response.status, 400);
    const result = (await response.json()) as any;
    assert.strictEqual(result.error.code, "invalid_reasoning");
    assert.strictEqual(result.error.param, "input");
    assert.strictEqual(requests, 0);
  });
  test("Responses preserves text/tool ordering with or without reasoning in JSON and SSE", async () => {
    for (const stream of [false, true]) {
      for (const includeThinking of [false, true]) {
        const runtime = getThinkingRuntime()!;
        const thinking = new runtime.Thinking("", "rs_repeat", {
          encrypted_content: "state",
          vscode_thinking_origin_api: "responses",
        });
        const model = {
          ...modelMetadata,
          sendRequest: async () => ({
            stream: (async function* () {
              if (includeThinking) {
                yield thinking;
              }
              yield new vscode.LanguageModelTextPart("A");
              yield new vscode.LanguageModelToolCallPart("call", "lookup", {});
              if (includeThinking) {
                yield thinking;
              }
              yield new vscode.LanguageModelTextPart("B");
            })(),
            text: (async function* () {})(),
          }),
        } as vscode.LanguageModelChat;
        const app = responsesApp(model);
        const client = responsesClient(app);
        const response = await client.responses.create({
          model: model.id,
          input: "Read",
          stream,
        });
        let output: OpenAI.Responses.ResponseOutputItem[] = [];
        if ("output" in response) {
          output = response.output;
        } else {
          for await (const event of response) {
            if (event.type === "response.completed") {
              output = event.response.output;
            }
          }
        }
        assert.strictEqual(
          output.filter(({ type }) => type === "reasoning").length,
          includeThinking ? 1 : 0,
        );
        assert.deepStrictEqual(
          output
            .filter(({ type }) => type !== "reasoning")
            .map((item) =>
              item.type === "message"
                ? item.content
                    .map((part) =>
                      part.type === "output_text" ? part.text : "",
                    )
                    .join("")
                : item.type,
            ),
          ["A", "function_call", "B"],
        );
      }
    }
  });

  test("Responses splits text messages separated by non-Responses thinking in JSON and SSE", async () => {
    const runtime = getThinkingRuntime()!;
    for (const stream of [false, true]) {
      const model = {
        ...modelMetadata,
        sendRequest: async () => ({
          stream: (async function* () {
            yield new vscode.LanguageModelTextPart(
              "一切干净、完备，直接输出简洁的中文汇报。",
            );
            yield new runtime.Thinking("private thought", "gemini-thought-1");
            yield new runtime.Thinking("", "", { vscode_thinking_done: true });
            yield new vscode.LanguageModelTextPart(
              "已将这两处存量测试偏差修复并完成验证与提交。",
            );
          })(),
          text: (async function* () {})(),
        }),
      } as vscode.LanguageModelChat;
      const app = responsesApp(model);
      const client = responsesClient(app);
      const response = await client.responses.create({
        model: model.id,
        input: "Report",
        stream,
      });
      let output: OpenAI.Responses.ResponseOutputItem[] = [];
      if ("output" in response) {
        output = response.output;
      } else {
        const addedMessages: string[] = [];
        for await (const event of response) {
          if (
            event.type === "response.output_item.added" &&
            event.item.type === "message"
          ) {
            addedMessages.push(event.item.id);
          } else if (event.type === "response.completed") {
            output = event.response.output;
          }
        }
        assert.strictEqual(addedMessages.length, 2);
        assert.notStrictEqual(addedMessages[0], addedMessages[1]);
      }
      assert.ok(!JSON.stringify(output).includes("private thought"));
      assert.deepStrictEqual(
        output.map((item) =>
          item.type === "message"
            ? [
                item.type,
                item.phase,
                item.content
                  .map((part) => (part.type === "output_text" ? part.text : ""))
                  .join(""),
              ]
            : [item.type],
        ),
        [
          ["message", "commentary", "一切干净、完备，直接输出简洁的中文汇报。"],
          [
            "message",
            "final_answer",
            "已将这两处存量测试偏差修复并完成验证与提交。",
          ],
        ],
      );
    }
  });

  test("Responses preserves Gemini chatCompletions encrypted thinking, drops pre-tool space, and sets phase in JSON and SSE", async () => {
    const runtime = getThinkingRuntime()!;
    for (const stream of [false, true]) {
      const capturedMessages: vscode.LanguageModelChatMessage[][] = [];
      let callCount = 0;
      const model = {
        ...modelMetadata,
        id: "gemini-4-neon",
        family: "gemini-4-neon",
        sendRequest: async (messages: vscode.LanguageModelChatMessage[]) => {
          capturedMessages.push(messages);
          callCount++;
          if (callCount === 1) {
            return {
              stream: (async function* () {
                yield new runtime.Thinking("First check ", undefined, {
                  vscode_thinking_origin_api: "chatCompletions",
                });
                yield new runtime.Thinking("lookup status.", undefined, {
                  vscode_thinking_origin_api: "chatCompletions",
                });
                yield new runtime.Thinking("", "", {
                  vscode_reasoning_done: true,
                  vscode_thinking_origin_api: "chatCompletions",
                });
                yield new vscode.LanguageModelTextPart("Checking files first.");
                yield new runtime.Thinking("", "gem-sig-1", {
                  encrypted_content: "opaque-gemini-thought-sig",
                  vscode_thinking_origin_api: "chatCompletions",
                });
                yield new vscode.LanguageModelTextPart(" ");
                yield new vscode.LanguageModelToolCallPart("call_1", "lookup", {
                  q: "status",
                });
              })(),
              text: (async function* () {})(),
            };
          }
          return {
            stream: (async function* () {
              yield new runtime.Thinking("Status is clean.", undefined, {
                vscode_thinking_origin_api: "chatCompletions",
              });
              yield new vscode.LanguageModelTextPart("All systems healthy.");
              yield new runtime.Thinking("", "gem-sig-2", {
                encrypted_content: "opaque-gemini-final-sig",
                vscode_thinking_origin_api: "chatCompletions",
              });
            })(),
            text: (async function* () {})(),
          };
        },
      } as unknown as vscode.LanguageModelChat;

      const app = responsesApp(model);
      const client = responsesClient(app);
      const firstResponse = await client.responses.create({
        model: model.id,
        input: "Check status",
        tools: [
          {
            type: "function",
            name: "lookup",
            description: "Lookup",
            parameters: {
              type: "object",
              properties: { q: { type: "string" } },
            },
            strict: false,
          },
        ],
        stream,
      });
      let firstOutput: OpenAI.Responses.ResponseOutputItem[] = [];
      const donePhases: Array<string | null | undefined> = [];
      const streamedReasoningDeltas: string[] = [];
      const reasoningEventTypes: string[] = [];
      if ("output" in firstResponse) {
        firstOutput = firstResponse.output;
      } else {
        for await (const event of firstResponse) {
          if (
            event.type === "response.output_item.done" &&
            event.item.type === "message"
          ) {
            donePhases.push(event.item.phase);
          } else if (
            event.type === "response.content_part.added" &&
            event.part.type === "reasoning_text"
          ) {
            reasoningEventTypes.push(event.type);
          } else if (event.type === "response.reasoning_text.delta") {
            reasoningEventTypes.push(event.type);
            streamedReasoningDeltas.push(event.delta);
          } else if (event.type === "response.reasoning_text.done") {
            reasoningEventTypes.push(event.type);
          } else if (
            event.type === "response.content_part.done" &&
            event.part.type === "reasoning_text"
          ) {
            reasoningEventTypes.push(event.type);
          } else if (event.type === "response.completed") {
            firstOutput = event.response.output;
          }
        }
        assert.deepStrictEqual(donePhases, ["commentary"]);
        assert.deepStrictEqual(reasoningEventTypes, [
          "response.content_part.added",
          "response.reasoning_text.delta",
          "response.reasoning_text.done",
          "response.content_part.done",
        ]);
        assert.strictEqual(
          streamedReasoningDeltas.join(""),
          "First check lookup status.",
        );
      }
      assert.deepStrictEqual(
        firstOutput.map((item) =>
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
          ["message", "commentary", "Checking files first."],
          ["reasoning"],
          ["function_call"],
        ],
      );
      const reasoningItem = firstOutput.find(
        (item): item is OpenAI.Responses.ResponseReasoningItem =>
          item.type === "reasoning",
      )!;
      assert.ok(
        reasoningItem.encrypted_content?.startsWith(
          "am_reasoning_v2:chatCompletions:",
        ),
      );
      assert.deepStrictEqual(reasoningItem.content, [
        { type: "reasoning_text", text: "First check lookup status." },
      ]);

      const secondResponse = await client.responses.create({
        model: model.id,
        input: [
          { role: "user", content: "Check status" },
          ...(firstOutput as OpenAI.Responses.ResponseInputItem[]),
          {
            type: "function_call_output",
            call_id: "call_1",
            output: "ok",
          },
        ],
        stream,
      });
      let secondOutput: OpenAI.Responses.ResponseOutputItem[] = [];
      if ("output" in secondResponse) {
        secondOutput = secondResponse.output;
      } else {
        for await (const event of secondResponse) {
          if (event.type === "response.completed") {
            secondOutput = event.response.output;
          }
        }
      }
      assert.deepStrictEqual(
        secondOutput.map((item) =>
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
        [["message", "final_answer", "All systems healthy."], ["reasoning"]],
      );

      // Verify the second upstream dispatch preserved Gemini thoughtSignature on the tool-call assistant message.
      const secondAssistantMessages = capturedMessages[1].filter(
        (msg) => msg.role === vscode.LanguageModelChatMessageRole.Assistant,
      );
      assert.strictEqual(secondAssistantMessages.length, 1);
      const replayedAssistantWithTool = capturedMessages[1].find((msg) =>
        msg.content.some(
          (part) => part instanceof vscode.LanguageModelToolCallPart,
        ),
      )!;
      assert.strictEqual(
        replayedAssistantWithTool.content
          .filter((part) => part instanceof vscode.LanguageModelTextPart)
          .map((part) => (part as vscode.LanguageModelTextPart).value)
          .join(""),
        "Checking files first.",
      );
      const replayedThinking = replayedAssistantWithTool.content.find(
        (part) => part instanceof runtime.Thinking,
      ) as unknown as {
        id?: string;
        value?: string;
        metadata?: Record<string, unknown>;
      };
      assert.ok(replayedThinking);
      assert.strictEqual(replayedThinking.id, "gem-sig-1");
      assert.strictEqual(replayedThinking.value, "First check lookup status.");
      assert.strictEqual(
        replayedThinking.metadata?.encrypted_content,
        "opaque-gemini-thought-sig",
      );
      assert.strictEqual(
        replayedThinking.metadata?.vscode_thinking_origin_api,
        "chatCompletions",
      );

      const thirdResponse = await client.responses.create({
        model: model.id,
        input: [
          { role: "user", content: "Check status" },
          ...(firstOutput as OpenAI.Responses.ResponseInputItem[]),
          {
            type: "function_call_output",
            call_id: "call_1",
            output: "ok",
          },
          ...(secondOutput as OpenAI.Responses.ResponseInputItem[]),
          { role: "user", content: "Any warnings?" },
        ],
        stream,
      });
      if (!("output" in thirdResponse)) {
        for await (const _event of thirdResponse) {
          // Drain SSE stream so streamSSE dispatches the third model call.
        }
      }
      const thirdAssistantMessages = capturedMessages[2].filter(
        (msg) => msg.role === vscode.LanguageModelChatMessageRole.Assistant,
      );
      assert.strictEqual(thirdAssistantMessages.length, 2);
      assert.strictEqual(
        thirdAssistantMessages[1].content
          .filter((part) => part instanceof vscode.LanguageModelTextPart)
          .map((part) => (part as vscode.LanguageModelTextPart).value)
          .join(""),
        "All systems healthy.",
      );
      assert.ok(
        thirdAssistantMessages[1].content.some(
          (part) =>
            part instanceof runtime.Thinking &&
            (part as unknown as { id?: string; value?: string }).id ===
              "gem-sig-2" &&
            (part as unknown as { id?: string; value?: string }).value ===
              "Status is clean.",
        ),
      );
    }
  });

  test("Responses regroups post-tool-call Gemini chatCompletions reasoning with commentary on SDK replay", async () => {
    const runtime = getThinkingRuntime()!;
    for (const stream of [false, true]) {
      const capturedMessages: vscode.LanguageModelChatMessage[][] = [];
      let callCount = 0;
      const model = {
        ...modelMetadata,
        id: "gemini-4-neon",
        family: "gemini-4-neon",
        sendRequest: async (messages: vscode.LanguageModelChatMessage[]) => {
          capturedMessages.push(messages);
          callCount++;
          if (callCount === 1) {
            return {
              stream: (async function* () {
                yield new runtime.Thinking("Inspect after call.", undefined, {
                  vscode_thinking_origin_api: "chatCompletions",
                });
                yield new vscode.LanguageModelTextPart("Running lookup.");
                yield new vscode.LanguageModelToolCallPart("call_1", "lookup", {
                  q: "status",
                });
                yield new runtime.Thinking("", "gem-post-call-sig", {
                  encrypted_content: "opaque-post-call-sig",
                  vscode_thinking_origin_api: "chatCompletions",
                });
              })(),
              text: (async function* () {})(),
            };
          }
          return {
            stream: (async function* () {
              yield new vscode.LanguageModelTextPart("Done.");
            })(),
            text: (async function* () {})(),
          };
        },
      } as unknown as vscode.LanguageModelChat;

      const app = responsesApp(model);
      const client = responsesClient(app);
      const firstResponse = await client.responses.create({
        model: model.id,
        input: "Check status",
        tools: [
          {
            type: "function",
            name: "lookup",
            description: "Lookup",
            parameters: {
              type: "object",
              properties: { q: { type: "string" } },
            },
            strict: false,
          },
        ],
        stream,
      });
      let firstOutput: OpenAI.Responses.ResponseOutputItem[] = [];
      if ("output" in firstResponse) {
        firstOutput = firstResponse.output;
      } else {
        for await (const event of firstResponse) {
          if (event.type === "response.completed") {
            firstOutput = event.response.output;
          }
        }
      }
      assert.deepStrictEqual(
        firstOutput.map((item) => item.type),
        ["message", "function_call", "reasoning"],
      );

      const secondResponse = await client.responses.create({
        model: model.id,
        input: [
          { role: "user", content: "Check status" },
          ...(firstOutput as OpenAI.Responses.ResponseInputItem[]),
          {
            type: "function_call_output",
            call_id: "call_1",
            output: "ok",
          },
        ],
        stream,
      });
      if (!("output" in secondResponse)) {
        for await (const _event of secondResponse) {
          // Drain SSE stream
        }
      }

      const secondAssistantMessages = capturedMessages[1].filter(
        (msg) => msg.role === vscode.LanguageModelChatMessageRole.Assistant,
      );
      assert.strictEqual(secondAssistantMessages.length, 1);
      assert.deepStrictEqual(
        secondAssistantMessages[0].content.map((part) => {
          if (part instanceof runtime.Thinking) {
            const thinking = part as unknown as {
              id?: string;
              value?: string;
            };
            return `thinking:${thinking.id}:${thinking.value}`;
          }
          if (part instanceof vscode.LanguageModelTextPart) {
            return `text:${part.value}`;
          }
          return `call:${(part as vscode.LanguageModelToolCallPart).callId}`;
        }),
        [
          "thinking:gem-post-call-sig:Inspect after call.",
          "text:Running lookup.",
          "call:call_1",
        ],
      );
    }
  });

  test("Responses client.responses.stream().finalResponse() accumulates chatCompletions reasoning_text", async () => {
    const runtime = getThinkingRuntime()!;
    const model = {
      ...modelMetadata,
      id: "gemini-4-neon",
      family: "gemini-4-neon",
      sendRequest: async () => ({
        stream: (async function* () {
          yield new runtime.Thinking("Plan ", undefined, {
            vscode_thinking_origin_api: "chatCompletions",
          });
          yield new runtime.Thinking("response.", undefined, {
            vscode_thinking_origin_api: "chatCompletions",
          });
          yield new vscode.LanguageModelTextPart("Final answer.");
          yield new runtime.Thinking("", "gem-stream-sig", {
            encrypted_content: "opaque-stream-sig",
            vscode_thinking_origin_api: "chatCompletions",
          });
        })(),
        text: (async function* () {})(),
      }),
    } as unknown as vscode.LanguageModelChat;

    const app = responsesApp(model);
    const client = responsesClient(app);
    const stream = client.responses.stream({
      model: model.id,
      input: "Hello",
    });
    const events: OpenAI.Responses.ResponseStreamEvent[] = [];
    stream.on("event", (event) => {
      events.push(event);
    });
    const final = await stream.finalResponse();
    assert.strictEqual(final.output_text, "Final answer.");
    const reasoning = final.output.find(
      (item): item is OpenAI.Responses.ResponseReasoningItem =>
        item.type === "reasoning",
    );
    assert.ok(reasoning);
    assert.deepStrictEqual(reasoning.content, [
      { type: "reasoning_text", text: "Plan response." },
    ]);
    assert.deepStrictEqual(
      events
        .filter(
          (event) =>
            event.type === "response.reasoning_text.delta" ||
            event.type === "response.reasoning_text.done" ||
            ((event.type === "response.content_part.added" ||
              event.type === "response.content_part.done") &&
              event.part.type === "reasoning_text"),
        )
        .map((event) => event.type),
      [
        "response.content_part.added",
        "response.reasoning_text.delta",
        "response.reasoning_text.done",
        "response.content_part.done",
      ],
    );
  });

  test("Responses matches JSON and SSE whitespace handling across repeated thinking boundaries", async () => {
    const runtime = getThinkingRuntime()!;
    const scenarios: Array<{
      name: string;
      chunks: () => Array<
        vscode.LanguageModelTextPart | InstanceType<typeof runtime.Thinking>
      >;
      expected: Array<[string, string | null | undefined, string]>;
    }> = [
      {
        name: "whitespace-only followed by unencrypted thinking retains fallback message",
        chunks: () => [
          new vscode.LanguageModelTextPart("   "),
          new runtime.Thinking("private thought", "thought-1"),
        ],
        expected: [["message", "final_answer", "   "]],
      },
      {
        name: "spacer whitespace between consecutive thinking boundaries is cleared before next message",
        chunks: () => [
          new vscode.LanguageModelTextPart("A"),
          new runtime.Thinking("thought-1", "t1"),
          new vscode.LanguageModelTextPart(" "),
          new runtime.Thinking("thought-2", "t2"),
          new vscode.LanguageModelTextPart("B"),
        ],
        expected: [
          ["message", "commentary", "A"],
          ["message", "final_answer", "B"],
        ],
      },
    ];

    for (const scenario of scenarios) {
      for (const stream of [false, true]) {
        const model = {
          ...modelMetadata,
          sendRequest: async () => ({
            stream: (async function* () {
              for (const chunk of scenario.chunks()) {
                yield chunk;
              }
            })(),
            text: (async function* () {})(),
          }),
        } as vscode.LanguageModelChat;
        const app = responsesApp(model);
        const client = responsesClient(app);
        const response = await client.responses.create({
          model: model.id,
          input: scenario.name,
          stream,
        });
        let output: OpenAI.Responses.ResponseOutputItem[] = [];
        if ("output" in response) {
          output = response.output;
        } else {
          for await (const event of response) {
            if (event.type === "response.completed") {
              output = event.response.output;
            }
          }
        }
        assert.deepStrictEqual(
          output.map((item) =>
            item.type === "message"
              ? [
                  item.type,
                  item.phase,
                  item.content
                    .map((part) =>
                      part.type === "output_text" ? part.text : "",
                    )
                    .join(""),
                ]
              : [item.type, null, ""],
          ),
          scenario.expected,
          `${scenario.name} (stream=${stream})`,
        );
      }
    }
  });

  test("Responses rejects malformed encrypted reasoning before dispatch", async () => {
    let requests = 0;
    const model = {
      id: "gpt-invalid",
      sendRequest: async () => {
        requests++;
        throw new Error("unexpected");
      },
    } as unknown as vscode.LanguageModelChat;
    const app = responsesApp(model);
    for (const stream of [false, true]) {
      for (const encrypted_content of [
        42,
        "am_reasoning_v1:9007199254740992:private-state",
        "am_reasoning_v1:3:🧠private-state",
        "am_reasoning_v1:3:abc",
        "am_reasoning_v2:messages:3:abcprivate-state",
        "am_reasoning_v2:chatCompletions:3:abc",
      ]) {
        const response = await app.request("/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: model.id,
            stream,
            input: [
              { type: "reasoning", id: "rs", encrypted_content, summary: [] },
            ],
          }),
        });
        assert.strictEqual(response.status, 400);
        const result = (await response.json()) as {
          error: { code: string; param: string };
        };
        assert.strictEqual(result.error.code, "invalid_reasoning");
        assert.strictEqual(result.error.param, "input");
        assert.strictEqual(requests, 0);
      }
      for (const badContent of [
        "not-an-array",
        [{ type: "reasoning_text", text: 42 }],
        [{ type: "text", text: "bad-type" }],
      ]) {
        const badContentResponse = await app.request("/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: model.id,
            stream,
            input: [
              {
                type: "reasoning",
                id: "gem-sig",
                encrypted_content:
                  "am_reasoning_v2:chatCompletions:7:gem-sigopaque",
                summary: [],
                content: badContent,
              },
            ],
          }),
        });
        assert.strictEqual(badContentResponse.status, 400);
        const badContentResult = (await badContentResponse.json()) as {
          error: { code: string; param: string };
        };
        assert.strictEqual(badContentResult.error.code, "invalid_reasoning");
        assert.strictEqual(badContentResult.error.param, "input");
        assert.strictEqual(requests, 0);
      }
    }
  });
  test("Responses rejects metadata-discarding hosts before dispatch in JSON and SSE", async () => {
    const runtime = getThinkingRuntime()!;
    const originalThinking = runtime.Thinking;
    runtime.Thinking = class {
      readonly metadata = {};
      constructor(
        readonly value: string | string[],
        readonly id?: string,
      ) {}
    };
    let requests = 0;
    const model = {
      ...modelMetadata,
      sendRequest: async () => {
        requests++;
        throw new Error("Unexpected dispatch");
      },
    } as vscode.LanguageModelChat;
    const app = responsesApp(model);
    try {
      for (const stream of [false, true]) {
        for (const conflicting of [false, true]) {
          const response = await app.request("/v1/responses", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              model: model.id,
              stream,
              input: ["first", conflicting ? "second" : "first"].map(
                (encrypted_content) => ({
                  type: "reasoning",
                  id: "same-id",
                  summary: [],
                  encrypted_content,
                }),
              ),
            }),
          });
          assert.strictEqual(response.status, 400);
          const result = (await response.json()) as {
            error: { code: string; param: string };
          };
          assert.strictEqual(result.error.code, "reasoning_unavailable");
          assert.strictEqual(result.error.param, "input");
          assert.strictEqual(requests, 0);
        }
      }
    } finally {
      runtime.Thinking = originalThinking;
    }
  });
  for (const stream of [false, true] as const) {
    for (const custom of [false, true]) {
      test(`Responses reasoning survives SDK tool continuation (stream=${stream}, custom=${custom})`, async () => {
        const reasoningId = "rs:tool:状态:🧠";
        const encryptedState = "opaque:tool___state:".repeat(1_000);
        let requestCount = 0;
        const model = {
          ...modelMetadata,
          sendRequest: async (messages, options) => {
            assert.strictEqual(
              (options as { includeEncryptedThinking?: boolean })
                ?.includeEncryptedThinking,
              true,
            );
            requestCount++;
            if (requestCount === 2) {
              const parts = messages.flatMap(({ content }) => content);
              const thinking = parts.find(
                (part) => part instanceof getThinkingRuntime()!.Thinking,
              ) as unknown as ThinkingPart;
              assert.strictEqual(thinking.id, reasoningId);
              assert.deepStrictEqual(thinking.metadata, {
                encrypted_content: encryptedState,
                vscode_thinking_origin_api: "responses",
              });
              assert.strictEqual(thinking.value, "");
              assert.strictEqual(
                parts.filter(
                  (part) => part instanceof vscode.LanguageModelToolCallPart,
                ).length,
                1,
              );
              assert.strictEqual(
                parts.filter(
                  (part) => part instanceof vscode.LanguageModelToolResultPart,
                ).length,
                1,
              );
            }
            return {
              stream: (async function* () {
                yield new (getThinkingRuntime()!.Thinking)(
                  "private-text",
                  undefined,
                );
                yield new (getThinkingRuntime()!.Thinking)(
                  "",
                  requestCount === 1 ? reasoningId : "rs_final",
                  {
                    encrypted_content:
                      requestCount === 1
                        ? encryptedState
                        : "opaque-final-state",
                    vscode_thinking_origin_api: "responses",
                  },
                );
                if (requestCount === 1) {
                  yield new vscode.LanguageModelTextPart("Before lookup");
                  yield new vscode.LanguageModelToolCallPart(
                    "lookup-call",
                    "lookup",
                    custom ? { input: "lookup()" } : {},
                  );
                  yield new vscode.LanguageModelTextPart("After lookup");
                } else {
                  yield new vscode.LanguageModelTextPart("ready");
                }
              })(),
              text: (async function* () {})(),
            };
          },
        } as vscode.LanguageModelChat;
        const app = responsesApp(model);
        const client = responsesClient(app);
        const tools: OpenAI.Responses.Tool[] = custom
          ? [{ type: "custom", name: "lookup", format: { type: "text" } }]
          : [
              {
                type: "function",
                name: "lookup",
                strict: false,
                parameters: { type: "object", properties: {} },
              },
            ];
        const history: OpenAI.Responses.ResponseInput = [
          { role: "user", content: "Read status" },
        ];
        const collect = async () => {
          const response = await client.responses.create({
            model: model.id,
            stream,
            tools,
            input: history,
          });
          if ("output" in response) {
            return response.output;
          }
          const done: OpenAI.Responses.ResponseOutputItem[] = [];
          let terminal: OpenAI.Responses.ResponseOutputItem[] = [];
          const sequence: number[] = [];
          for await (const event of response) {
            if (event.type === "response.output_item.done") {
              done.push(event.item);
            }
            if (event.type === "response.completed") {
              terminal = event.response.output;
            }
            sequence.push(event.sequence_number);
          }
          assert.deepStrictEqual(done, terminal);
          assert.deepStrictEqual(
            sequence,
            sequence.map((_, index) => index),
          );
          return terminal;
        };
        const output = await collect();
        assert.deepStrictEqual(
          output.map(({ type }) => type),
          [
            "reasoning",
            "message",
            custom ? "custom_tool_call" : "function_call",
            "message",
          ],
        );
        const reasoning = output[0];
        if (reasoning.type !== "reasoning") {
          assert.fail("Expected reasoning before tool output");
        }
        assert.strictEqual(
          reasoning.encrypted_content,
          `am_reasoning_v1:${Buffer.byteLength(reasoningId, "utf8")}:${reasoningId}${encryptedState}`,
        );
        assert.ok(!JSON.stringify(output).includes("private-text"));
        history.push(
          ...(output.map((item) => {
            if (item.type !== "reasoning") {
              return item;
            }
            const { id: _id, ...replay } = item;
            return replay;
          }) as OpenAI.Responses.ResponseInput),
          custom
            ? {
                type: "custom_tool_call_output",
                call_id: "lookup-call",
                output: "ready",
              }
            : {
                type: "function_call_output",
                call_id: "lookup-call",
                output: "ready",
              },
        );
        const final = await collect();
        assert.deepStrictEqual(
          final.map(({ type }) => type),
          ["reasoning", "message"],
        );
        assert.strictEqual(requestCount, 2);
      });
    }
    test(`Responses custom tools retain their input contract (stream=${stream})`, async () => {
      const source = 'const message = "quoted";\ntext(message);';
      let requestCount = 0;
      const model = {
        id: "gpt-test",
        name: "Test",
        family: "gpt",
        vendor: "copilot",
        version: "test",
        maxInputTokens: 200000,
        capabilities: { supportsToolCalling: true, supportsImageToText: false },
        countTokens: async () => 1,
        sendRequest: async (messages, options) => {
          requestCount++;
          const tool = options?.tools?.[0];
          assert.strictEqual(tool?.name, "functions__exec");
          assert.strictEqual(
            tool.description,
            "Discover tools through ALL_TOOLS.\n\nRun JavaScript",
          );
          const schema = tool.inputSchema as {
            required: string[];
            properties: { input: { type: string } };
          };
          assert.deepStrictEqual(schema.required, ["input"]);
          assert.strictEqual(schema.properties.input.type, "string");
          const replay = messages
            .flatMap((message) => message.content)
            .find((part) => part instanceof vscode.LanguageModelToolCallPart);
          assert.ok(replay instanceof vscode.LanguageModelToolCallPart);
          assert.strictEqual(replay.name, tool.name);
          assert.deepStrictEqual(replay.input, { input: "text(ALL_TOOLS);" });
          return {
            stream: (async function* () {
              yield new vscode.LanguageModelToolCallPart(
                "new-exec-call",
                tool.name,
                { input: source },
              );
            })(),
            text: (async function* () {})(),
          };
        },
      } as vscode.LanguageModelChat;
      const app = new OpenAPIHono();
      registerOpenaiResponsesRoutes(app, {
        requestTimeoutMs: 2000,
        resolveChatModelClient: async () => ({ client: model }),
      });
      const client = new OpenAI({
        apiKey: "test",
        baseURL: "http://localhost/v1",
        maxRetries: 0,
        fetch: async (input, init) => app.request(new Request(input, init)),
      });
      const response = await client.responses.create({
        model: model.id,
        stream,
        tools: [
          {
            type: "namespace",
            name: "functions",
            description: "Discover tools through ALL_TOOLS.",
            tools: [
              {
                type: "custom",
                name: "exec",
                description: "Run JavaScript",
                format: { type: "text" },
              },
            ],
          },
        ],
        input: [
          { role: "user", content: "Inspect available tools." },
          {
            type: "custom_tool_call",
            call_id: "previous-exec-call",
            name: "exec",
            namespace: "functions",
            input: "text(ALL_TOOLS);",
          },
          {
            type: "custom_tool_call_output",
            call_id: "previous-exec-call",
            output: "[]",
          },
        ],
      });
      let output: OpenAI.Responses.ResponseOutputItem[] = [];
      if ("output" in response) {
        output = response.output;
      } else {
        const deltas: string[] = [];
        for await (const event of response) {
          if (event.type === "response.custom_tool_call_input.delta") {
            deltas.push(event.delta);
          }
          if (event.type === "response.completed") {
            output = event.response.output;
          }
        }
        assert.strictEqual(deltas.join(""), source);
      }
      assert.strictEqual(requestCount, 1);
      assert.strictEqual(output.length, 1);
      const call = output[0];
      if (call.type !== "custom_tool_call") {
        assert.fail("Expected a custom tool call");
      }
      assert.strictEqual(call.name, "exec");
      assert.strictEqual(call.namespace, "functions");
      assert.strictEqual(call.call_id, "new-exec-call");
      assert.strictEqual(call.input, source);
    });
  }

  test("all four routes preserve newly generated IDs while normalizing input", async () => {
    const captured: vscode.LanguageModelChatMessage[][] = [];
    const model = {
      id: "claude-test",
      name: "Test",
      family: "claude",
      vendor: "copilot",
      version: "test",
      maxInputTokens: 200000,
      capabilities: { supportsToolCalling: true, supportsImageToText: false },
      countTokens: async () => 1,
      sendRequest: async (messages: vscode.LanguageModelChatMessage[]) => {
        captured.push(messages);
        return {
          stream: (async function* () {
            yield new vscode.LanguageModelToolCallPart(
              "new-client-call",
              "lookup",
              { key: "new" },
            );
          })(),
          text: (async function* () {})(),
        };
      },
    } as unknown as vscode.LanguageModelChat;
    const app = new OpenAPIHono();
    const options = {
      requestTimeoutMs: 2000,
      resolveChatModelClient: async () => ({ client: model }),
    };
    const anthropicRoutes = new OpenAPIHono();
    registerAnthropicRoutes(anthropicRoutes, options);
    app.route("/anthropic", anthropicRoutes);
    const chatRoutes = new OpenAPIHono();
    registerOpenaiChatRoutes(chatRoutes, options);
    app.route("/openai", chatRoutes);
    const responsesRoutes = new OpenAPIHono();
    registerOpenaiResponsesRoutes(responsesRoutes, options);
    app.route("/openai", responsesRoutes);
    const geminiRoutes = new OpenAPIHono();
    registerGeminiRoutes(geminiRoutes, options);
    app.route("/gemini", geminiRoutes);
    const server = createServer(getRequestListener(app.fetch));
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const base = "http://127.0.0.1:" + address.port;
      const anthropic = new Anthropic({
        apiKey: "test",
        baseURL: base + "/anthropic",
        maxRetries: 0,
      });
      const aStream = await anthropic.messages.create({
        model: model.id,
        max_tokens: 100,
        stream: true,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "orphan",
                content: "saved context",
              },
            ],
          },
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "x", name: "lookup", input: {} }],
          },
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "x", content: "ok" }],
          },
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "x", name: "lookup", input: {} }],
          },
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "x", content: "ok" }],
          },
        ],
      });
      const aIds: string[] = [];
      for await (const event of aStream) {
        if (
          event.type === "content_block_start" &&
          event.content_block.type === "tool_use"
        ) {
          aIds.push(event.content_block.id);
        }
      }
      assert.deepStrictEqual(aIds, ["new-client-call"]);

      const openai = new OpenAI({
        apiKey: "test",
        baseURL: base + "/openai/v1",
        maxRetries: 0,
      });
      const cStream = await openai.chat.completions.create({
        model: model.id,
        stream: true,
        messages: [
          { role: "tool", tool_call_id: "orphan", content: "saved context" },
          {
            role: "assistant",
            tool_calls: [
              {
                type: "function",
                id: "x",
                function: { name: "lookup", arguments: "{}" },
              },
            ],
          },
          { role: "tool", tool_call_id: "x", content: "ok" },
          {
            role: "assistant",
            tool_calls: [
              {
                type: "function",
                id: "x",
                function: { name: "lookup", arguments: "{}" },
              },
            ],
          },
          { role: "tool", tool_call_id: "x", content: "ok" },
        ],
      });
      const cIds: string[] = [];
      for await (const chunk of cStream) {
        for (const choice of chunk.choices) {
          for (const call of choice.delta.tool_calls ?? []) {
            if (call.id) {
              cIds.push(call.id);
            }
          }
        }
      }
      assert.deepStrictEqual(cIds, ["new-client-call"]);
      const rStream = openai.responses.stream({
        model: model.id,
        input: [
          {
            type: "function_call_output",
            call_id: "orphan",
            output: "saved context",
          },
          {
            type: "function_call",
            call_id: "x",
            name: "lookup",
            arguments: "{}",
          },
          { type: "function_call_output", call_id: "x", output: "ok" },
          {
            type: "function_call",
            call_id: "x",
            name: "lookup",
            arguments: "{}",
          },
          { type: "function_call_output", call_id: "x", output: "ok" },
        ],
      });
      const response = await rStream.finalResponse();
      assert.deepStrictEqual(
        response.output
          .filter((o) => o.type === "function_call")
          .map((o) => o.call_id),
        ["new-client-call"],
      );

      const gemini = new GoogleGenAI({
        apiKey: "test",
        vertexai: false,
        httpOptions: { baseUrl: base + "/gemini", apiVersion: "v1beta" },
      });
      const gStream = await gemini.models.generateContentStream({
        model: model.id,
        contents: [
          {
            role: "user",
            parts: [
              {
                functionResponse: {
                  id: "orphan",
                  name: "lookup",
                  response: { output: "saved context" },
                },
              },
            ],
          },
          {
            role: "model",
            parts: [{ functionCall: { id: "x", name: "lookup", args: {} } }],
          },
          {
            role: "user",
            parts: [
              {
                functionResponse: {
                  id: "x",
                  name: "lookup",
                  response: { output: "ok" },
                },
              },
            ],
          },
          {
            role: "model",
            parts: [{ functionCall: { id: "x", name: "lookup", args: {} } }],
          },
          {
            role: "user",
            parts: [
              {
                functionResponse: {
                  id: "x",
                  name: "lookup",
                  response: { output: "ok" },
                },
              },
            ],
          },
        ],
      });
      const gIds: Array<string | undefined> = [];
      for await (const chunk of gStream) {
        for (const call of chunk.functionCalls ?? []) {
          gIds.push(call.id);
        }
      }
      assert.deepStrictEqual(gIds, ["new-client-call"]);
      assert.strictEqual(captured.length, 4);
      for (const messages of captured) {
        const parts = messages.flatMap((m) => m.content);
        const calls = parts.filter(
          (p): p is vscode.LanguageModelToolCallPart =>
            p instanceof vscode.LanguageModelToolCallPart,
        );
        const results = parts.filter(
          (p): p is vscode.LanguageModelToolResultPart =>
            p instanceof vscode.LanguageModelToolResultPart,
        );
        assert.strictEqual(calls.length, 2);
        assert.strictEqual(results.length, 2);
        assert.strictEqual(new Set(calls.map((c) => c.callId)).size, 2);
        assert.deepStrictEqual(
          results.map((r) => r.callId),
          calls.map((c) => c.callId),
        );
        assert.ok(
          parts.some(
            (p) =>
              p instanceof vscode.LanguageModelTextPart &&
              p.value.includes("saved context"),
          ),
        );
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  test("Gemini drops whitespace-only turns and preserves leading whitespace once real text arrives", async () => {
    const scenarios = [
      {
        name: "whitespace-only newline turn is dropped",
        chunks: () => [new vscode.LanguageModelTextPart("\n")],
        expectedTexts: [] as string[],
      },
      {
        name: "multi-chunk whitespace-only turn is dropped",
        chunks: () => [
          new vscode.LanguageModelTextPart(" "),
          new vscode.LanguageModelTextPart("\n\t"),
        ],
        expectedTexts: [] as string[],
      },
      {
        name: "leading whitespace before real text is preserved",
        chunks: () => [
          new vscode.LanguageModelTextPart("\n"),
          new vscode.LanguageModelTextPart("Hello"),
          new vscode.LanguageModelTextPart(" world"),
        ],
        expectedTexts: ["\nHello", " world"],
      },
      {
        name: "pre-tool whitespace filler is dropped",
        chunks: () => [
          new vscode.LanguageModelTextPart("\n "),
          new vscode.LanguageModelToolCallPart("call_1", "lookup", { q: "x" }),
        ],
        expectedTexts: [] as string[],
        expectedCalls: ["call_1"],
      },
    ];

    for (const scenario of scenarios) {
      const model = {
        id: "gemini-4-neon",
        name: "Gemini 4 Neon",
        vendor: "copilot",
        family: "gemini-4-neon",
        version: "1",
        maxInputTokens: 64000,
        sendRequest: async () => ({
          stream: (async function* () {
            for (const chunk of scenario.chunks()) {
              yield chunk;
            }
          })(),
          text: (async function* () {})(),
        }),
        countTokens: async () => 1,
      } as unknown as vscode.LanguageModelChat;

      const app = new OpenAPIHono();
      registerGeminiRoutes(app, {
        resolveChatModelClient: async () => ({ client: model }),
      });

      // Non-streaming
      const jsonRes = await app.request(
        "/v1beta/models/gemini-4-neon:generateContent",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: "hi" }] }],
          }),
        },
      );
      assert.strictEqual(jsonRes.status, 200, scenario.name);
      const jsonBody = (await jsonRes.json()) as {
        candidates: Array<{
          content: {
            parts: Array<{ text?: string; functionCall?: { id?: string } }>;
          };
          finishReason: string;
        }>;
      };
      const jsonParts = jsonBody.candidates[0].content.parts;
      assert.deepStrictEqual(
        jsonParts.filter((p) => p.text !== undefined).map((p) => p.text),
        scenario.expectedTexts,
        `${scenario.name} (JSON texts)`,
      );
      if (scenario.expectedCalls) {
        assert.deepStrictEqual(
          jsonParts
            .filter((p) => p.functionCall !== undefined)
            .map((p) => p.functionCall?.id),
          scenario.expectedCalls,
          `${scenario.name} (JSON calls)`,
        );
      }

      // Streaming
      const sseRes = await app.request(
        "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: "hi" }] }],
          }),
        },
      );
      assert.strictEqual(sseRes.status, 200, scenario.name);
      const sseText = await sseRes.text();
      const events = sseText
        .split("\n\n")
        .filter((block) => block.startsWith("data: "))
        .map(
          (block) =>
            JSON.parse(block.slice(6)) as {
              candidates?: Array<{
                content?: {
                  parts?: Array<{
                    text?: string;
                    functionCall?: { id?: string };
                  }>;
                };
                finishReason?: string;
              }>;
            },
        );
      const sseParts = events.flatMap(
        (ev) => ev.candidates?.[0]?.content?.parts ?? [],
      );
      assert.deepStrictEqual(
        sseParts.filter((p) => p.text !== undefined).map((p) => p.text),
        scenario.expectedTexts,
        `${scenario.name} (SSE texts)`,
      );
      if (scenario.expectedCalls) {
        assert.deepStrictEqual(
          sseParts
            .filter((p) => p.functionCall !== undefined)
            .map((p) => p.functionCall?.id),
          scenario.expectedCalls,
          `${scenario.name} (SSE calls)`,
        );
      }
      assert.strictEqual(events.at(-1)?.candidates?.[0]?.finishReason, "STOP");
    }
  });

  test("Gemini round-trips chatCompletions thoughtSignature on tool calls and text turns", async () => {
    const runtime = getThinkingRuntime();
    if (!runtime) {
      return;
    }

    const capturedMessages: vscode.LanguageModelChatMessage[][] = [];
    const capturedOptions: Array<
      vscode.LanguageModelChatRequestOptions & {
        includeEncryptedThinking?: boolean;
      }
    > = [];
    let callCount = 0;

    const model = {
      id: "gemini-4-neon",
      name: "Gemini 4 Neon",
      vendor: "copilot",
      family: "gemini-4-neon",
      version: "1",
      maxInputTokens: 64000,
      sendRequest: async (
        messages: vscode.LanguageModelChatMessage[],
        options?: vscode.LanguageModelChatRequestOptions,
      ) => {
        capturedMessages.push(messages);
        capturedOptions.push(
          (options ?? {}) as vscode.LanguageModelChatRequestOptions & {
            includeEncryptedThinking?: boolean;
          },
        );
        const turn = callCount++;
        return {
          stream: (async function* () {
            if (turn % 2 === 0) {
              // Tool call turn: reasoning_opaque arrives before tool calls
              yield new runtime.Thinking("", "c2lnLXRvb2wtMQ==", {
                encrypted_content: "c2lnLXRvb2wtMQ==",
                vscode_thinking_origin_api: "chatCompletions",
              });
              yield new vscode.LanguageModelToolCallPart("call_1", "lookup", {
                q: "a",
              });
              yield new vscode.LanguageModelToolCallPart("call_2", "lookup", {
                q: "b",
              });
            } else {
              // Text turn: reasoning_opaque arrives after text
              yield new vscode.LanguageModelTextPart("All done.");
              yield new runtime.Thinking("", "c2lnLXRleHQtMg==", {
                encrypted_content: "c2lnLXRleHQtMg==",
                vscode_thinking_origin_api: "chatCompletions",
              });
            }
          })(),
          text: (async function* () {})(),
        };
      },
      countTokens: async () => 1,
    } as unknown as vscode.LanguageModelChat;

    const app = new OpenAPIHono();
    registerGeminiRoutes(app, {
      resolveChatModelClient: async () => ({ client: model }),
    });

    for (const streaming of [false, true]) {
      const endpoint = streaming
        ? "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse"
        : "/v1beta/models/gemini-4-neon:generateContent";

      const getParts = async (res: Response) => {
        if (!streaming) {
          const body = (await res.json()) as {
            candidates: Array<{
              content: {
                parts: Array<{
                  text?: string;
                  thoughtSignature?: string;
                  functionCall?: { id?: string; name?: string; args?: object };
                }>;
              };
            }>;
          };
          return body.candidates[0].content.parts;
        }
        const raw = await res.text();
        return raw
          .split("\n\n")
          .filter((b) => b.startsWith("data: "))
          .flatMap((b) => {
            const ev = JSON.parse(b.slice(6)) as {
              candidates?: Array<{
                content?: {
                  parts?: Array<{
                    text?: string;
                    thoughtSignature?: string;
                    functionCall?: {
                      id?: string;
                      name?: string;
                      args?: object;
                    };
                  }>;
                };
              }>;
            };
            return ev.candidates?.[0]?.content?.parts ?? [];
          });
      };

      // Turn 1: tool call turn attaches thoughtSignature to the first functionCall only
      const res1 = await app.request(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "run tools" }] }],
        }),
      });
      assert.strictEqual(res1.status, 200);
      const parts1 = await getParts(res1);
      assert.strictEqual(parts1.length, 2);
      assert.strictEqual(parts1[0].functionCall?.id, "call_1");
      assert.strictEqual(parts1[0].thoughtSignature, "c2lnLXRvb2wtMQ==");
      assert.strictEqual(parts1[1].functionCall?.id, "call_2");
      assert.strictEqual(parts1[1].thoughtSignature, undefined);

      // Turn 2: replay Turn 1 parts + tool results, verify ThinkingPart reaches upstream
      const res2 = await app.request(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [
            { role: "user", parts: [{ text: "run tools" }] },
            { role: "model", parts: parts1 },
            {
              role: "user",
              parts: [
                {
                  functionResponse: {
                    id: "call_1",
                    name: "lookup",
                    response: { ok: true },
                  },
                },
                {
                  functionResponse: {
                    id: "call_2",
                    name: "lookup",
                    response: { ok: true },
                  },
                },
              ],
            },
          ],
        }),
      });
      assert.strictEqual(res2.status, 200);
      const parts2 = await getParts(res2);
      assert.deepStrictEqual(parts2, [
        { text: "All done." },
        { text: "", thoughtSignature: "c2lnLXRleHQtMg==" },
      ]);

      const replayedAssistant = capturedMessages
        .at(-1)!
        .find((msg) =>
          msg.content.some(
            (p) => p instanceof vscode.LanguageModelToolCallPart,
          ),
        )!;
      const replayedThinking = replayedAssistant.content.find(
        (p) => p instanceof runtime.Thinking,
      ) as { id?: string; metadata?: Record<string, unknown> } | undefined;
      assert.ok(replayedThinking);
      assert.strictEqual(replayedThinking.id, "c2lnLXRvb2wtMQ==");
      assert.strictEqual(
        replayedThinking.metadata?.encrypted_content,
        "c2lnLXRvb2wtMQ==",
      );
      assert.strictEqual(
        replayedThinking.metadata?.vscode_thinking_origin_api,
        "chatCompletions",
      );
      assert.strictEqual(
        capturedOptions.at(-1)?.includeEncryptedThinking,
        true,
      );
    }
  });

  test("Gemini drops trailing thoughtSignature on whitespace-only empty turns", async () => {
    const runtime = getThinkingRuntime();
    if (!runtime) {
      return;
    }

    const model = {
      id: "gemini-4-neon",
      name: "Gemini 4 Neon",
      vendor: "copilot",
      family: "gemini-4-neon",
      version: "1",
      maxInputTokens: 64000,
      sendRequest: async () => ({
        stream: (async function* () {
          yield new vscode.LanguageModelTextPart("\n");
          yield new runtime.Thinking("", "c2lnLWVtcHR5", {
            encrypted_content: "c2lnLWVtcHR5",
            vscode_thinking_origin_api: "chatCompletions",
          });
        })(),
        text: (async function* () {})(),
      }),
      countTokens: async () => 1,
    } as unknown as vscode.LanguageModelChat;

    const app = new OpenAPIHono();
    registerGeminiRoutes(app, {
      resolveChatModelClient: async () => ({ client: model }),
    });

    const sseRes = await app.request(
      "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "hi" }] }],
        }),
      },
    );
    assert.strictEqual(sseRes.status, 200);
    const events = (await sseRes.text())
      .split("\n\n")
      .filter((b) => b.startsWith("data: "))
      .map(
        (b) =>
          JSON.parse(b.slice(6)) as {
            candidates?: Array<{
              content?: { parts?: unknown[] };
              finishReason?: string;
            }>;
          },
      );
    assert.strictEqual(events.length, 1);
    assert.deepStrictEqual(events[0].candidates?.[0]?.content, {
      parts: [],
      role: "model",
    });
    assert.strictEqual(events[0].candidates?.[0]?.finishReason, "STOP");
  });

  test("Gemini attaches post-tool-call thoughtSignature to first functionCall in JSON and trailing carrier in SSE", async () => {
    const runtime = getThinkingRuntime();
    if (!runtime) {
      return;
    }

    const model = {
      id: "gemini-4-neon",
      name: "Gemini 4 Neon",
      vendor: "copilot",
      family: "gemini-4-neon",
      version: "1",
      maxInputTokens: 64000,
      sendRequest: async () => ({
        stream: (async function* () {
          yield new vscode.LanguageModelToolCallPart("call_1", "lookup", {
            q: "a",
          });
          yield new vscode.LanguageModelToolCallPart("call_2", "lookup", {
            q: "b",
          });
          yield new runtime.Thinking("", "c2lnLWFmdGVyLXRvb2xz", {
            encrypted_content: "c2lnLWFmdGVyLXRvb2xz",
            vscode_thinking_origin_api: "chatCompletions",
          });
        })(),
        text: (async function* () {})(),
      }),
      countTokens: async () => 1,
    } as unknown as vscode.LanguageModelChat;

    const app = new OpenAPIHono();
    registerGeminiRoutes(app, {
      resolveChatModelClient: async () => ({ client: model }),
    });

    const jsonRes = await app.request(
      "/v1beta/models/gemini-4-neon:generateContent",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "run tools" }] }],
        }),
      },
    );
    assert.strictEqual(jsonRes.status, 200);
    const jsonBody = (await jsonRes.json()) as {
      candidates: Array<{
        content: {
          parts: Array<{
            text?: string;
            thoughtSignature?: string;
            functionCall?: { id?: string };
          }>;
        };
      }>;
    };
    const jsonParts = jsonBody.candidates[0].content.parts;
    assert.strictEqual(jsonParts.length, 2);
    assert.strictEqual(jsonParts[0].functionCall?.id, "call_1");
    assert.strictEqual(jsonParts[0].thoughtSignature, "c2lnLWFmdGVyLXRvb2xz");
    assert.strictEqual(jsonParts[1].functionCall?.id, "call_2");
    assert.strictEqual(jsonParts[1].thoughtSignature, undefined);

    const sseRes = await app.request(
      "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "run tools" }] }],
        }),
      },
    );
    assert.strictEqual(sseRes.status, 200);
    const sseParts = (await sseRes.text())
      .split("\n\n")
      .filter((b) => b.startsWith("data: "))
      .flatMap((b) => {
        const ev = JSON.parse(b.slice(6)) as {
          candidates?: Array<{
            content?: {
              parts?: Array<{
                text?: string;
                thoughtSignature?: string;
                functionCall?: { id?: string };
              }>;
            };
          }>;
        };
        return ev.candidates?.[0]?.content?.parts ?? [];
      });
    assert.strictEqual(sseParts.length, 3);
    assert.strictEqual(sseParts[0].functionCall?.id, "call_1");
    assert.strictEqual(sseParts[1].functionCall?.id, "call_2");
    assert.deepStrictEqual(sseParts[2], {
      text: "",
      thoughtSignature: "c2lnLWFmdGVyLXRvb2xz",
    });
  });

  test("Gemini route does not enable encrypted thinking or replay thoughtSignatures for non-Gemini models", async () => {
    const runtime = getThinkingRuntime();
    if (!runtime) {
      return;
    }

    const capturedMessages: vscode.LanguageModelChatMessage[][] = [];
    const capturedOptions: Array<
      vscode.LanguageModelChatRequestOptions & {
        includeEncryptedThinking?: boolean;
      }
    > = [];

    const claudeModel = {
      id: "claude-opus-5.5",
      name: "Claude Opus 5.5",
      vendor: "copilot",
      family: "claude-opus-5.5",
      version: "1",
      maxInputTokens: 64000,
      sendRequest: async (
        messages: vscode.LanguageModelChatMessage[],
        options?: vscode.LanguageModelChatRequestOptions,
      ) => {
        capturedMessages.push(messages);
        capturedOptions.push(
          (options ?? {}) as vscode.LanguageModelChatRequestOptions & {
            includeEncryptedThinking?: boolean;
          },
        );
        return {
          stream: (async function* () {
            yield new vscode.LanguageModelTextPart("Done.");
          })(),
          text: (async function* () {})(),
        };
      },
      countTokens: async () => 1,
    } as unknown as vscode.LanguageModelChat;

    const app = new OpenAPIHono();
    registerGeminiRoutes(app, {
      resolveChatModelClient: async () => ({ client: claudeModel }),
    });

    const res = await app.request(
      "/v1beta/models/claude-opus-5.5:generateContent",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [
            { role: "user", parts: [{ text: "hi" }] },
            {
              role: "model",
              parts: [
                { text: "secret thought", thought: true },
                { text: "hello", thoughtSignature: "Z2VtaW5pLXNpZw==" },
              ],
            },
            { role: "user", parts: [{ text: "next" }] },
          ],
        }),
      },
    );
    assert.strictEqual(res.status, 200);
    assert.strictEqual(capturedOptions[0].includeEncryptedThinking, undefined);
    for (const msg of capturedMessages[0]) {
      assert.strictEqual(
        msg.content.some((p) => p instanceof runtime.Thinking),
        false,
      );
      assert.strictEqual(
        msg.content.some(
          (p) =>
            p instanceof vscode.LanguageModelTextPart &&
            p.value.includes("secret thought"),
        ),
        false,
      );
    }
  });

  test("Gemini retries once without replayed thoughtSignatures on upstream 400 rejection", async () => {
    const runtime = getThinkingRuntime();
    if (!runtime) {
      return;
    }

    const attempts: vscode.LanguageModelChatMessage[][] = [];
    const model = {
      id: "gemini-4-neon",
      name: "Gemini 4 Neon",
      vendor: "copilot",
      family: "gemini-4-neon",
      version: "1",
      maxInputTokens: 64000,
      sendRequest: async (messages: vscode.LanguageModelChatMessage[]) => {
        attempts.push(messages);
        if (attempts.length === 1) {
          throw new Error("Request failed with status 400: invalid signature");
        }
        return {
          stream: (async function* () {
            yield new vscode.LanguageModelTextPart("Recovered.");
          })(),
          text: (async function* () {})(),
        };
      },
      countTokens: async () => 1,
    } as unknown as vscode.LanguageModelChat;

    const app = new OpenAPIHono();
    registerGeminiRoutes(app, {
      resolveChatModelClient: async () => ({ client: model }),
    });

    const res = await app.request(
      "/v1beta/models/gemini-4-neon:generateContent",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [
            { role: "user", parts: [{ text: "hi" }] },
            {
              role: "model",
              parts: [{ text: "prior", thoughtSignature: "Zm9yZWlnbi1zaWc=" }],
            },
            { role: "user", parts: [{ text: "continue" }] },
          ],
        }),
      },
    );
    assert.strictEqual(res.status, 200);
    assert.strictEqual(attempts.length, 2);
    assert.strictEqual(
      attempts[0][1].content.some((p) => p instanceof runtime.Thinking),
      true,
    );
    assert.strictEqual(
      attempts[1][1].content.some((p) => p instanceof runtime.Thinking),
      false,
    );
    const body = (await res.json()) as {
      candidates: Array<{ content: { parts: Array<{ text?: string }> } }>;
    };
    assert.deepStrictEqual(body.candidates[0].content.parts, [
      { text: "Recovered." },
    ]);
  });

  test("Gemini does not retry without thoughtSignatures on context-length 400 errors", async () => {
    const runtime = getThinkingRuntime();
    if (!runtime) {
      return;
    }

    let attempts = 0;
    const model = {
      id: "gemini-4-neon",
      name: "Gemini 4 Neon",
      vendor: "copilot",
      family: "gemini-4-neon",
      version: "1",
      maxInputTokens: 64000,
      sendRequest: async () => {
        attempts++;
        throw new Error(
          "Request failed with status 400: context_length_exceeded",
        );
      },
      countTokens: async () => 1,
    } as unknown as vscode.LanguageModelChat;

    const app = new OpenAPIHono();
    registerGeminiRoutes(app, {
      resolveChatModelClient: async () => ({ client: model }),
    });

    const res = await app.request(
      "/v1beta/models/gemini-4-neon:generateContent",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [
            { role: "user", parts: [{ text: "hi" }] },
            {
              role: "model",
              parts: [{ text: "prior", thoughtSignature: "cmVhbC1zaWc=" }],
            },
            { role: "user", parts: [{ text: "continue" }] },
          ],
        }),
      },
    );
    assert.strictEqual(res.status, 500);
    assert.strictEqual(attempts, 1);
  });

  test("Gemini retries once without thoughtSignatures when 400 rejection occurs on first stream iteration in JSON and SSE", async () => {
    const runtime = getThinkingRuntime();
    if (!runtime) {
      return;
    }

    const requestBody = JSON.stringify({
      contents: [
        { role: "user", parts: [{ text: "hi" }] },
        {
          role: "model",
          parts: [{ text: "prior", thoughtSignature: "Zm9yZWlnbi1zaWc=" }],
        },
        { role: "user", parts: [{ text: "continue" }] },
      ],
    });

    for (const streaming of [false, true]) {
      const attempts: vscode.LanguageModelChatMessage[][] = [];
      const model = {
        id: "gemini-4-neon",
        name: "Gemini 4 Neon",
        vendor: "copilot",
        family: "gemini-4-neon",
        version: "1",
        maxInputTokens: 64000,
        sendRequest: async (messages: vscode.LanguageModelChatMessage[]) => {
          attempts.push(messages);
          const attemptIndex = attempts.length;
          return {
            stream: (async function* () {
              if (attemptIndex === 1) {
                throw new Error(
                  "Request failed with status 400: invalid thought_signature",
                );
              }
              yield new vscode.LanguageModelTextPart("Recovered from stream.");
            })(),
            text: (async function* () {})(),
          };
        },
        countTokens: async () => 1,
      } as unknown as vscode.LanguageModelChat;

      const app = new OpenAPIHono();
      registerGeminiRoutes(app, {
        resolveChatModelClient: async () => ({ client: model }),
      });

      const endpoint = streaming
        ? "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse"
        : "/v1beta/models/gemini-4-neon:generateContent";
      const res = await app.request(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: requestBody,
      });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(attempts.length, 2);
      assert.strictEqual(
        attempts[0][1].content.some((p) => p instanceof runtime.Thinking),
        true,
      );
      assert.strictEqual(
        attempts[1][1].content.some((p) => p instanceof runtime.Thinking),
        false,
      );

      if (!streaming) {
        const body = (await res.json()) as {
          candidates: Array<{
            content: { parts: Array<{ text?: string }> };
            finishReason: string;
          }>;
        };
        assert.deepStrictEqual(body.candidates[0].content.parts, [
          { text: "Recovered from stream." },
        ]);
        assert.strictEqual(body.candidates[0].finishReason, "STOP");
      } else {
        const events = (await res.text())
          .split("\n\n")
          .filter((b) => b.startsWith("data: "))
          .map(
            (b) =>
              JSON.parse(b.slice(6)) as {
                candidates?: Array<{
                  content?: { parts?: Array<{ text?: string }> };
                  finishReason?: string;
                }>;
              },
          );
        const texts = events.flatMap(
          (ev) =>
            ev.candidates?.[0]?.content?.parts
              ?.map((p) => p.text)
              .filter((t): t is string => t !== undefined) ?? [],
        );
        assert.deepStrictEqual(texts, ["Recovered from stream."]);
        assert.strictEqual(
          events.at(-1)?.candidates?.[0]?.finishReason,
          "STOP",
        );
      }
    }
  });

  test("Gemini does not retry without thoughtSignatures if stream fails after yielding a chunk", async () => {
    const runtime = getThinkingRuntime();
    if (!runtime) {
      return;
    }

    const requestBody = JSON.stringify({
      contents: [
        { role: "user", parts: [{ text: "hi" }] },
        {
          role: "model",
          parts: [{ text: "prior", thoughtSignature: "Zm9yZWlnbi1zaWc=" }],
        },
        { role: "user", parts: [{ text: "continue" }] },
      ],
    });

    for (const streaming of [false, true]) {
      let attempts = 0;
      const model = {
        id: "gemini-4-neon",
        name: "Gemini 4 Neon",
        vendor: "copilot",
        family: "gemini-4-neon",
        version: "1",
        maxInputTokens: 64000,
        sendRequest: async () => {
          attempts++;
          return {
            stream: (async function* () {
              yield new vscode.LanguageModelTextPart("partial");
              throw new Error(
                "Request failed with status 400: invalid thought_signature",
              );
            })(),
            text: (async function* () {})(),
          };
        },
        countTokens: async () => 1,
      } as unknown as vscode.LanguageModelChat;

      const app = new OpenAPIHono();
      registerGeminiRoutes(app, {
        resolveChatModelClient: async () => ({ client: model }),
      });

      const endpoint = streaming
        ? "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse"
        : "/v1beta/models/gemini-4-neon:generateContent";
      const res = await app.request(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: requestBody,
      });

      if (!streaming) {
        assert.strictEqual(res.status, 500);
      } else {
        assert.strictEqual(res.status, 200);
        const events = (await res.text())
          .split("\n\n")
          .filter((b) => b.startsWith("data: "))
          .map(
            (b) =>
              JSON.parse(b.slice(6)) as {
                candidates?: Array<{ finishReason?: string }>;
              },
          );
        assert.strictEqual(
          events.at(-1)?.candidates?.[0]?.finishReason,
          "OTHER",
        );
      }
      assert.strictEqual(attempts, 1);
    }
  });

  test("Gemini does not attach mid-stream thoughtSignature to a subsequent parallel functionCall", async () => {
    const runtime = getThinkingRuntime();
    if (!runtime) {
      return;
    }

    const model = {
      id: "gemini-4-neon",
      name: "Gemini 4 Neon",
      vendor: "copilot",
      family: "gemini-4-neon",
      version: "1",
      maxInputTokens: 64000,
      sendRequest: async () => ({
        stream: (async function* () {
          yield new vscode.LanguageModelToolCallPart("call_1", "lookup", {
            q: "a",
          });
          yield new runtime.Thinking("", "bWlkLXN0cmVhbS1zaWc=", {
            encrypted_content: "bWlkLXN0cmVhbS1zaWc=",
            vscode_thinking_origin_api: "chatCompletions",
          });
          yield new vscode.LanguageModelToolCallPart("call_2", "lookup", {
            q: "b",
          });
        })(),
        text: (async function* () {})(),
      }),
      countTokens: async () => 1,
    } as unknown as vscode.LanguageModelChat;

    const app = new OpenAPIHono();
    registerGeminiRoutes(app, {
      resolveChatModelClient: async () => ({ client: model }),
    });

    // Non-streaming: backfills onto the first functionCall rather than call_2.
    const jsonRes = await app.request(
      "/v1beta/models/gemini-4-neon:generateContent",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "run tools" }] }],
        }),
      },
    );
    assert.strictEqual(jsonRes.status, 200);
    const jsonBody = (await jsonRes.json()) as {
      candidates: Array<{
        content: {
          parts: Array<{
            functionCall?: { id?: string };
            thoughtSignature?: string;
          }>;
        };
      }>;
    };
    assert.strictEqual(jsonBody.candidates[0].content.parts.length, 2);
    assert.strictEqual(
      jsonBody.candidates[0].content.parts[0].functionCall?.id,
      "call_1",
    );
    assert.strictEqual(
      jsonBody.candidates[0].content.parts[0].thoughtSignature,
      "bWlkLXN0cmVhbS1zaWc=",
    );
    assert.strictEqual(
      jsonBody.candidates[0].content.parts[1].functionCall?.id,
      "call_2",
    );
    assert.strictEqual(
      jsonBody.candidates[0].content.parts[1].thoughtSignature,
      undefined,
    );

    // Streaming: leaves call_2 unsigned and emits trailing carrier on final chunk.
    const sseRes = await app.request(
      "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "run tools" }] }],
        }),
      },
    );
    assert.strictEqual(sseRes.status, 200);
    const sseParts = (await sseRes.text())
      .split("\n\n")
      .filter((b) => b.startsWith("data: "))
      .flatMap((b) => {
        const ev = JSON.parse(b.slice(6)) as {
          candidates?: Array<{
            content?: {
              parts?: Array<{
                text?: string;
                thoughtSignature?: string;
                functionCall?: { id?: string };
              }>;
            };
          }>;
        };
        return ev.candidates?.[0]?.content?.parts ?? [];
      });
    assert.strictEqual(sseParts.length, 3);
    assert.strictEqual(sseParts[0].functionCall?.id, "call_1");
    assert.strictEqual(sseParts[0].thoughtSignature, undefined);
    assert.strictEqual(sseParts[1].functionCall?.id, "call_2");
    assert.strictEqual(sseParts[1].thoughtSignature, undefined);
    assert.deepStrictEqual(sseParts[2], {
      text: "",
      thoughtSignature: "bWlkLXN0cmVhbS1zaWc=",
    });
  });

  suite("Responses missing tool call LM boundary diagnostic", () => {
    const DIAGNOSTIC_PREFIX =
      "OpenAI Responses missing tool call at VS Code LM boundary: ";

    const captureBoundaryDiagnostics = async <T>(
      run: () => T | Promise<T>,
    ): Promise<{
      result: T;
      rawWarnings: string[];
      diagnostics: MissingToolCallBoundaryDiagnostic[];
    }> => {
      const originalWarn = logger.warn.bind(logger);
      const rawWarnings: string[] = [];
      const diagnostics: MissingToolCallBoundaryDiagnostic[] = [];
      logger.warn = (message: string, ...args: unknown[]) => {
        rawWarnings.push(message);
        if (message.startsWith(DIAGNOSTIC_PREFIX)) {
          diagnostics.push(
            JSON.parse(
              message.slice(DIAGNOSTIC_PREFIX.length),
            ) as MissingToolCallBoundaryDiagnostic,
          );
        }
        originalWarn(message, ...args);
      };
      try {
        const result = await run();
        return { result, rawWarnings, diagnostics };
      } finally {
        logger.warn = originalWarn;
      }
    };

    test("extracts call_id variants and inspects missing/paired/parallel boundaries without leaking content", () => {
      assert.strictEqual(
        extractMissingToolCallId(
          new Error(
            "Request Failed: 400 No tool call found for function call output with call_id call_abc123.",
          ),
        ),
        "call_abc123",
      );
      assert.strictEqual(
        extractMissingToolCallId(
          "No tool call found for function call output with call_id 'call_quoted_42'",
        ),
        "call_quoted_42",
      );
      assert.strictEqual(
        extractMissingToolCallId(
          new Error(
            'Request Failed: 400 No tool call found for function call output with call_id "mcp:tool.4".',
          ),
        ),
        "mcp:tool.4",
      );
      assert.strictEqual(
        extractMissingToolCallId(
          new Error(
            'Request Failed: 400 No tool call found for function call output with call_id "mcp:tool\'s.4".',
          ),
        ),
        "mcp:tool's.4",
      );
      assert.strictEqual(
        extractMissingToolCallId(
          new Error(
            "Request Failed: 400 No tool call found for function call output with call_id call.4.",
          ),
        ),
        "call.4",
      );
      assert.strictEqual(
        extractMissingToolCallId(
          new Error(
            "Request Failed: 400 No tool call found for function call output with call_id mcp:tool.4:.",
          ),
        ),
        "mcp:tool.4:",
      );
      assert.strictEqual(
        extractMissingToolCallId(
          new Error(
            'Request Failed: 400 {"error":{"message":"No tool call found for function call output with call_id mcp:tool\'s.4.","type":"invalid_request_error"}}',
          ),
        ),
        "mcp:tool's.4",
      );
      assert.strictEqual(
        extractMissingToolCallId(
          new Error(
            'Request Failed: 400 {"error":{"message":"No tool call found for function call output with call_id mcp:tool\\\\4.","type":"invalid_request_error"}}',
          ),
        ),
        "mcp:tool\\4",
      );
      // Wrapped provider error (e.g. VS Code LanguageModelError with `cause`)
      const wrappedError = new Error("Provider request failed", {
        cause: new Error(
          "Request Failed: 400 No tool call found for function call output with call_id call_wrapped_7.",
        ),
      });
      assert.strictEqual(
        extractMissingToolCallId(wrappedError),
        "call_wrapped_7",
      );
      // Self-referential cause must terminate cleanly
      const cyclicError: { message: string; cause?: unknown } = {
        message: "outer failure",
      };
      cyclicError.cause = cyclicError;
      assert.strictEqual(extractMissingToolCallId(cyclicError), undefined);
      // Structured JSON provider error with unrelated error.message must not
      // fall back to matching echoed text in other JSON fields.
      assert.strictEqual(
        extractMissingToolCallId(
          new Error(
            'Request Failed: 400 {"error":{"message":"Invalid request body","detail":"No tool call found for function call output with call_id call_echoed_99."}}',
          ),
        ),
        undefined,
      );
      // Error with a throwing `cause` getter must not throw from extractor.
      const throwingCauseError = new Error("outer failure");
      Object.defineProperty(throwingCauseError, "cause", {
        get() {
          throw new Error("cause getter failed");
        },
      });
      assert.strictEqual(
        extractMissingToolCallId(throwingCauseError),
        undefined,
      );
      assert.strictEqual(
        extractMissingToolCallId(new Error("Request Failed: 400 bad request")),
        undefined,
      );

      // Punctuated ID (`mcp:tool.4:`) must match `mcp:tool.4:`, not `mcp:tool.4`
      // and bare IDs with apostrophes/backslashes (`mcp:tool's.4`, `mcp:tool\4`)
      // must not fall back to prefix `mcp:tool`.
      const punctuatedMessages = [
        vscode.LanguageModelChatMessage.User("prompt"),
        vscode.LanguageModelChatMessage.Assistant([
          new vscode.LanguageModelToolCallPart("mcp:tool", "tool_prefix", {}),
        ]),
        vscode.LanguageModelChatMessage.User([
          new vscode.LanguageModelToolResultPart("mcp:tool", [
            new vscode.LanguageModelTextPart("out_prefix"),
          ]),
        ]),
        vscode.LanguageModelChatMessage.Assistant([
          new vscode.LanguageModelToolCallPart("mcp:tool.4", "tool_a", {}),
        ]),
        vscode.LanguageModelChatMessage.User([
          new vscode.LanguageModelToolResultPart("mcp:tool.4", [
            new vscode.LanguageModelTextPart("out_a"),
          ]),
        ]),
        vscode.LanguageModelChatMessage.Assistant([
          new vscode.LanguageModelToolCallPart("mcp:tool.4:", "tool_b", {}),
        ]),
        vscode.LanguageModelChatMessage.User([
          new vscode.LanguageModelToolResultPart("mcp:tool.4:", [
            new vscode.LanguageModelTextPart("out_b"),
          ]),
        ]),
        vscode.LanguageModelChatMessage.Assistant([
          new vscode.LanguageModelToolCallPart("mcp:tool's.4", "tool_c", {}),
        ]),
        vscode.LanguageModelChatMessage.User([
          new vscode.LanguageModelToolResultPart("mcp:tool's.4", [
            new vscode.LanguageModelTextPart("out_c"),
          ]),
        ]),
        vscode.LanguageModelChatMessage.Assistant([
          new vscode.LanguageModelToolCallPart("mcp:tool\\4", "tool_d", {}),
        ]),
        vscode.LanguageModelChatMessage.User([
          new vscode.LanguageModelToolResultPart("mcp:tool\\4", [
            new vscode.LanguageModelTextPart("out_d"),
          ]),
        ]),
      ];
      const extractedPunctuated = extractMissingToolCallId(
        new Error(
          "Request Failed: 400 No tool call found for function call output with call_id mcp:tool.4:.",
        ),
      );
      assert.strictEqual(extractedPunctuated, "mcp:tool.4:");
      const punctuatedDiag = inspectMissingToolCallAtLmBoundary(
        punctuatedMessages,
        extractedPunctuated,
        false,
      );
      assert.strictEqual(punctuatedDiag.pairedAtLmBoundary, true);
      assert.strictEqual(punctuatedDiag.callOrdinal, 3);
      assert.strictEqual(punctuatedDiag.callMessageIndex, 5);
      assert.strictEqual(punctuatedDiag.resultMessageIndex, 6);

      const extractedApostrophe = extractMissingToolCallId(
        new Error(
          'Request Failed: 400 {"error":{"message":"No tool call found for function call output with call_id mcp:tool\'s.4."}}',
        ),
      );
      assert.strictEqual(extractedApostrophe, "mcp:tool's.4");
      const apostropheDiag = inspectMissingToolCallAtLmBoundary(
        punctuatedMessages,
        extractedApostrophe,
        false,
      );
      assert.strictEqual(apostropheDiag.pairedAtLmBoundary, true);
      assert.strictEqual(apostropheDiag.callOrdinal, 4);
      assert.strictEqual(apostropheDiag.callMessageIndex, 7);
      assert.strictEqual(apostropheDiag.resultMessageIndex, 8);

      const extractedBackslash = extractMissingToolCallId(
        new Error(
          'Request Failed: 400 {"error":{"message":"No tool call found for function call output with call_id mcp:tool\\\\4."}}',
        ),
      );
      assert.strictEqual(extractedBackslash, "mcp:tool\\4");
      const backslashDiag = inspectMissingToolCallAtLmBoundary(
        punctuatedMessages,
        extractedBackslash,
        false,
      );
      assert.strictEqual(backslashDiag.pairedAtLmBoundary, true);
      assert.strictEqual(backslashDiag.callOrdinal, 5);
      assert.strictEqual(backslashDiag.callMessageIndex, 9);
      assert.strictEqual(backslashDiag.resultMessageIndex, 10);

      // Wrong role (call in User message) must not report pairedAtLmBoundary: true
      // or count toward totalPairedCalls
      const wrongRoleMessages = [
        new vscode.LanguageModelChatMessage(
          vscode.LanguageModelChatMessageRole.User,
          [
            new vscode.LanguageModelToolCallPart(
              "call_bad_role",
              "tool_x",
              {},
            ) as unknown as vscode.LanguageModelTextPart,
          ],
        ),
        vscode.LanguageModelChatMessage.User([
          new vscode.LanguageModelToolResultPart("call_bad_role", [
            new vscode.LanguageModelTextPart("out_x"),
          ]),
        ]),
      ];
      const wrongRoleDiag = inspectMissingToolCallAtLmBoundary(
        wrongRoleMessages,
        "call_bad_role",
        false,
      );
      assert.strictEqual(wrongRoleDiag.callPresent, true);
      assert.strictEqual(wrongRoleDiag.resultPresent, true);
      assert.strictEqual(wrongRoleDiag.pairedAtLmBoundary, false);
      assert.strictEqual(wrongRoleDiag.totalPairedCalls, 0);

      // Reversed order (result before call) and duplicated calls must not count as paired
      const invalidPairMessages = [
        vscode.LanguageModelChatMessage.User([
          new vscode.LanguageModelToolResultPart("call_reversed", [
            new vscode.LanguageModelTextPart("out_rev"),
          ]),
        ]),
        vscode.LanguageModelChatMessage.Assistant([
          new vscode.LanguageModelToolCallPart("call_reversed", "tool_rev", {}),
        ]),
        vscode.LanguageModelChatMessage.Assistant([
          new vscode.LanguageModelToolCallPart("call_dup", "tool_dup", {}),
          new vscode.LanguageModelToolCallPart("call_dup", "tool_dup", {}),
        ]),
        vscode.LanguageModelChatMessage.User([
          new vscode.LanguageModelToolResultPart("call_dup", [
            new vscode.LanguageModelTextPart("out_dup"),
          ]),
        ]),
      ];
      const reversedDiag = inspectMissingToolCallAtLmBoundary(
        invalidPairMessages,
        "call_reversed",
        false,
      );
      assert.strictEqual(reversedDiag.pairedAtLmBoundary, false);
      assert.strictEqual(reversedDiag.totalPairedCalls, 0);

      // Missing call (result-only) at LM boundary
      const missingCallMessages = [
        vscode.LanguageModelChatMessage.User("secret user prompt"),
        vscode.LanguageModelChatMessage.User([
          new vscode.LanguageModelToolResultPart("call_missing_secret_id", [
            new vscode.LanguageModelTextPart("secret output payload"),
          ]),
        ]),
      ];
      const missingDiag = inspectMissingToolCallAtLmBoundary(
        missingCallMessages,
        "call_missing_secret_id",
        false,
      );
      assert.deepStrictEqual(missingDiag, {
        callPresent: false,
        resultPresent: true,
        pairedAtLmBoundary: false,
        callCount: 0,
        resultCount: 1,
        callOrdinal: null,
        callMessageIndex: null,
        callPartIndex: null,
        callGroupSize: null,
        resultMessageIndex: 1,
        resultPartIndex: 0,
        resultGroupSize: 1,
        messageDelta: null,
        resultInAdjacentMessage: null,
        totalCalls: 0,
        totalResults: 1,
        totalPairedCalls: 0,
        totalMessages: 2,
        streamPartArrived: false,
      });
      const serialized = JSON.stringify(missingDiag);
      assert.ok(!serialized.includes("call_missing_secret_id"));
      assert.ok(!serialized.includes("secret"));
    });

    test("reports content-free diagnostic for 998 alternating custom tool turns across rejection points and preserves original error", async () => {
      const turnCount = 998;
      const rejectedId = "call_turn_004_secret_id";
      const secretToolName = "secret_patch_tool";
      const secretArg = "SENSITIVE_ARGUMENT_CONTENT";
      const secretOutput = "SENSITIVE_OUTPUT_CONTENT";
      const input: Array<Record<string, unknown>> = [
        { role: "user", content: "SENSITIVE_USER_PROMPT" },
      ];
      for (let i = 1; i <= turnCount; i++) {
        const callId = i === 4 ? rejectedId : `call_turn_${i}`;
        input.push(
          {
            type: "custom_tool_call",
            call_id: callId,
            name: secretToolName,
            input: i === 4 ? secretArg : `arg-${i}`,
          },
          {
            type: "custom_tool_call_output",
            call_id: callId,
            output: i === 4 ? secretOutput : `out-${i}`,
          },
        );
      }
      input.push({ role: "user", content: "Please summarize." });

      const rejectionMessage = `Request Failed: 400 {"error":{"message":"No tool call found for function call output with call_id ${rejectedId}."}}`;

      const modes = [
        { stream: false, phase: "sendRequest" as const },
        { stream: false, phase: "beforeFirstPart" as const },
        { stream: false, phase: "afterFirstPart" as const },
        { stream: true, phase: "sendRequest" as const },
        { stream: true, phase: "beforeFirstPart" as const },
        { stream: true, phase: "afterFirstPart" as const },
      ];

      for (const { stream, phase } of modes) {
        const model = {
          id: "gpt-test",
          name: "Test",
          family: "gpt",
          vendor: "copilot",
          version: "test",
          maxInputTokens: 200000,
          countTokens: async () => 1,
          sendRequest: async () => {
            if (phase === "sendRequest") {
              throw new Error(rejectionMessage);
            }
            return {
              stream: (async function* () {
                if (phase === "afterFirstPart") {
                  yield new vscode.LanguageModelTextPart("partial");
                }
                throw new Error(rejectionMessage);
              })(),
              text: (async function* () {})(),
            };
          },
        } as unknown as vscode.LanguageModelChat;

        const app = new OpenAPIHono();
        registerOpenaiResponsesRoutes(app, {
          requestTimeoutMs: 5000,
          resolveChatModelClient: async () => ({ client: model }),
        });

        const {
          result: { status, bodyText },
          rawWarnings,
          diagnostics,
        } = await captureBoundaryDiagnostics(async () => {
          const response = await app.request("/v1/responses", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              model: "gpt-test",
              stream,
              input,
            }),
          });
          return { status: response.status, bodyText: await response.text() };
        });

        assert.strictEqual(
          diagnostics.length,
          1,
          `expected 1 boundary diagnostic for stream=${stream} phase=${phase}`,
        );
        assert.deepStrictEqual(diagnostics[0], {
          callPresent: true,
          resultPresent: true,
          pairedAtLmBoundary: true,
          callCount: 1,
          resultCount: 1,
          callOrdinal: 4,
          callMessageIndex: 7,
          callPartIndex: 0,
          callGroupSize: 1,
          resultMessageIndex: 8,
          resultPartIndex: 0,
          resultGroupSize: 1,
          messageDelta: 1,
          resultInAdjacentMessage: true,
          totalCalls: turnCount,
          totalResults: turnCount,
          totalPairedCalls: turnCount,
          totalMessages: 1 + turnCount * 2 + 1,
          streamPartArrived: phase === "afterFirstPart",
        });

        const diagnosticLines = rawWarnings.filter((w) =>
          w.startsWith(DIAGNOSTIC_PREFIX),
        );
        assert.strictEqual(diagnosticLines.length, 1);
        for (const forbidden of [
          rejectedId,
          secretToolName,
          secretArg,
          secretOutput,
          "SENSITIVE_USER_PROMPT",
        ]) {
          assert.ok(
            !diagnosticLines[0].includes(forbidden),
            `diagnostic must not leak ${forbidden}`,
          );
        }

        // Preserve original error surface in both JSON and SSE responses.
        if (!stream) {
          assert.strictEqual(status, 500);
          const body = JSON.parse(bodyText) as {
            error: { message: string };
          };
          assert.strictEqual(body.error.message, rejectionMessage);
        } else {
          assert.strictEqual(status, 200);
          const events = bodyText
            .split("\n")
            .filter((line) => line.startsWith("data: "))
            .map((line) => JSON.parse(line.slice(6)) as Record<string, any>);
          const terminalEvent = events.at(-1);
          assert.strictEqual(terminalEvent?.type, "response.failed");
          assert.strictEqual(
            terminalEvent?.response?.error?.code,
            "server_error",
          );
          assert.strictEqual(
            terminalEvent?.response?.error?.message,
            rejectionMessage,
          );
        }
      }
    });

    test("contrasts missing call and parallel tool group in Responses route diagnostic", async () => {
      // 1. Missing call: an orphaned output is converted to context text by
      // normalization, so neither formal call nor formal result exists at LM boundary.
      {
        const orphanId = "call_orphan_only_99";
        const rejectionMessage = `Request Failed: 400 No tool call found for function call output with call_id ${orphanId}`;
        const model = {
          id: "gpt-test",
          name: "Test",
          family: "gpt",
          vendor: "copilot",
          version: "test",
          maxInputTokens: 200000,
          countTokens: async () => 1,
          sendRequest: async () => {
            throw new Error(rejectionMessage);
          },
        } as unknown as vscode.LanguageModelChat;
        const app = new OpenAPIHono();
        registerOpenaiResponsesRoutes(app, {
          requestTimeoutMs: 5000,
          resolveChatModelClient: async () => ({ client: model }),
        });

        const { result: response, diagnostics } =
          await captureBoundaryDiagnostics(() =>
            app.request("/v1/responses", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                model: "gpt-test",
                stream: false,
                input: [
                  { role: "user", content: "hello" },
                  {
                    type: "custom_tool_call_output",
                    call_id: orphanId,
                    output: "orphan output",
                  },
                ],
              }),
            }),
          );
        assert.strictEqual(response.status, 500);
        assert.strictEqual(diagnostics.length, 1);
        assert.strictEqual(diagnostics[0].callPresent, false);
        assert.strictEqual(diagnostics[0].resultPresent, false);
        assert.strictEqual(diagnostics[0].pairedAtLmBoundary, false);
        assert.strictEqual(diagnostics[0].totalPairedCalls, 0);
        assert.strictEqual(diagnostics[0].streamPartArrived, false);
      }

      // 2. Parallel tool group: 3 parallel calls in one assistant message,
      // 3 matching results in the adjacent user message, second call rejected.
      {
        const rejectedId = "call_par_2";
        const rejectionMessage = `Request Failed: 400 No tool call found for function call output with call_id ${rejectedId}`;
        const model = {
          id: "gpt-test",
          name: "Test",
          family: "gpt",
          vendor: "copilot",
          version: "test",
          maxInputTokens: 200000,
          countTokens: async () => 1,
          sendRequest: async () => ({
            stream: (async function* () {
              throw new Error(rejectionMessage);
            })(),
            text: (async function* () {})(),
          }),
        } as unknown as vscode.LanguageModelChat;
        const app = new OpenAPIHono();
        registerOpenaiResponsesRoutes(app, {
          requestTimeoutMs: 5000,
          resolveChatModelClient: async () => ({ client: model }),
        });

        const {
          result: { status, sseText },
          diagnostics,
        } = await captureBoundaryDiagnostics(async () => {
          const response = await app.request("/v1/responses", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              model: "gpt-test",
              stream: true,
              input: [
                { role: "user", content: "run parallel tools" },
                {
                  type: "custom_tool_call",
                  call_id: "call_par_1",
                  name: "read_file",
                  input: "a.ts",
                },
                {
                  type: "custom_tool_call",
                  call_id: rejectedId,
                  name: "read_file",
                  input: "b.ts",
                },
                {
                  type: "custom_tool_call",
                  call_id: "call_par_3",
                  name: "read_file",
                  input: "c.ts",
                },
                {
                  type: "custom_tool_call_output",
                  call_id: "call_par_1",
                  output: "A",
                },
                {
                  type: "custom_tool_call_output",
                  call_id: rejectedId,
                  output: "B",
                },
                {
                  type: "custom_tool_call_output",
                  call_id: "call_par_3",
                  output: "C",
                },
                { role: "user", content: "done?" },
              ],
            }),
          });
          return { status: response.status, sseText: await response.text() };
        });
        assert.strictEqual(status, 200);
        assert.ok(sseText.includes("event: response.failed"));
        assert.strictEqual(diagnostics.length, 1);
        assert.deepStrictEqual(diagnostics[0], {
          callPresent: true,
          resultPresent: true,
          pairedAtLmBoundary: true,
          callCount: 1,
          resultCount: 1,
          callOrdinal: 2,
          callMessageIndex: 1,
          callPartIndex: 1,
          callGroupSize: 3,
          resultMessageIndex: 2,
          resultPartIndex: 1,
          resultGroupSize: 3,
          messageDelta: 1,
          resultInAdjacentMessage: true,
          totalCalls: 3,
          totalResults: 3,
          totalPairedCalls: 3,
          totalMessages: 4,
          streamPartArrived: false,
        });
      }

      // 3. Unrelated 400 error emits no boundary diagnostic.
      {
        const model = {
          id: "gpt-test",
          name: "Test",
          family: "gpt",
          vendor: "copilot",
          version: "test",
          maxInputTokens: 200000,
          countTokens: async () => 1,
          sendRequest: async () => {
            throw new Error("Request Failed: 400 invalid_request_body");
          },
        } as unknown as vscode.LanguageModelChat;
        const app = new OpenAPIHono();
        registerOpenaiResponsesRoutes(app, {
          requestTimeoutMs: 5000,
          resolveChatModelClient: async () => ({ client: model }),
        });

        const { result: response, diagnostics } =
          await captureBoundaryDiagnostics(() =>
            app.request("/v1/responses", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                model: "gpt-test",
                stream: false,
                input: [{ role: "user", content: "hello" }],
              }),
            }),
          );
        assert.strictEqual(response.status, 500);
        assert.strictEqual(diagnostics.length, 0);
      }

      // 4. Wrapped provider error (error.cause) still emits boundary diagnostic
      // and preserves the outer error response.
      {
        const rejectedId = "call_cause_1";
        const outerMessage = "LanguageModelError: provider rejected request";
        const wrappedError = new Error(outerMessage, {
          cause: new Error(
            `Request Failed: 400 No tool call found for function call output with call_id ${rejectedId}.`,
          ),
        });
        const model = {
          id: "gpt-test",
          name: "Test",
          family: "gpt",
          vendor: "copilot",
          version: "test",
          maxInputTokens: 200000,
          countTokens: async () => 1,
          sendRequest: async () => {
            throw wrappedError;
          },
        } as unknown as vscode.LanguageModelChat;
        const app = new OpenAPIHono();
        registerOpenaiResponsesRoutes(app, {
          requestTimeoutMs: 5000,
          resolveChatModelClient: async () => ({ client: model }),
        });

        const { result, diagnostics } = await captureBoundaryDiagnostics(
          async () => {
            const response = await app.request("/v1/responses", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                model: "gpt-test",
                stream: false,
                input: [
                  { role: "user", content: "check wrapped" },
                  {
                    type: "custom_tool_call",
                    call_id: rejectedId,
                    name: "read_file",
                    input: "a.ts",
                  },
                  {
                    type: "custom_tool_call_output",
                    call_id: rejectedId,
                    output: "A",
                  },
                ],
              }),
            });
            return { status: response.status, bodyText: await response.text() };
          },
        );
        assert.strictEqual(result.status, 500);
        const parsed = JSON.parse(result.bodyText) as {
          error: { message: string };
        };
        assert.strictEqual(parsed.error.message, outerMessage);
        assert.strictEqual(diagnostics.length, 1);
        assert.strictEqual(diagnostics[0].pairedAtLmBoundary, true);
        assert.strictEqual(diagnostics[0].totalPairedCalls, 1);
        assert.strictEqual(diagnostics[0].streamPartArrived, false);
      }

      // 5. Web-search loop synthesis-round rejection emits the boundary diagnostic
      // once against the round-2 dispatched messages (no duplicate).
      {
        const rejectedId = "call_ws_1";
        const rejectionMessage = `Request Failed: 400 No tool call found for function call output with call_id ${rejectedId}`;
        const requests: Array<{
          messages: readonly vscode.LanguageModelChatMessage[];
          options: vscode.LanguageModelChatRequestOptions;
        }> = [];
        let round = 0;
        const model = {
          id: "gpt-test",
          name: "Test",
          family: "gpt",
          vendor: "copilot",
          version: "test",
          maxInputTokens: 200000,
          capabilities: {
            supportsImageToText: false,
            supportsToolCalling: true,
          },
          countTokens: async () => 1,
          sendRequest: async (
            messages: readonly vscode.LanguageModelChatMessage[],
            options: vscode.LanguageModelChatRequestOptions,
          ) => {
            requests.push({ messages, options: options ?? {} });
            round++;
            if (round === 1) {
              const searchToolName = options.tools?.[0]?.name;
              assert.ok(
                searchToolName,
                "expected internal web search tool in round 1",
              );
              return {
                stream: (async function* () {
                  yield new vscode.LanguageModelToolCallPart(
                    "call_internal_ws_round1",
                    searchToolName,
                    { query: "agent maestro docs" },
                  );
                })(),
                text: (async function* () {})(),
              };
            }
            throw new Error(rejectionMessage);
          },
        } as unknown as vscode.LanguageModelChat;
        const app = new OpenAPIHono();
        registerOpenaiResponsesRoutes(app, {
          requestTimeoutMs: 5000,
          resolveChatModelClient: async () => ({ client: model }),
          webSearchProvider: {
            search: async () => [
              {
                title: "Docs",
                url: "https://example.com/docs",
                snippet: "Reference snippet",
              },
            ],
          },
        });

        const { result, diagnostics } = await captureBoundaryDiagnostics(
          async () => {
            const response = await app.request("/v1/responses", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                model: "gpt-test",
                stream: false,
                tools: [{ type: "web_search" }],
                input: [
                  { role: "user", content: "find docs" },
                  {
                    type: "custom_tool_call",
                    call_id: rejectedId,
                    name: "read_file",
                    input: "a.ts",
                  },
                  {
                    type: "custom_tool_call_output",
                    call_id: rejectedId,
                    output: "A",
                  },
                  {
                    role: "user",
                    content: "now search the web for the latest docs",
                  },
                ],
              }),
            });
            return { status: response.status, bodyText: await response.text() };
          },
        );
        assert.strictEqual(requests.length, 2);
        assert.strictEqual(result.status, 500);
        const parsed = JSON.parse(result.bodyText) as {
          error: { message: string };
        };
        assert.strictEqual(parsed.error.message, rejectionMessage);
        assert.strictEqual(diagnostics.length, 1);
        // Round 2 includes the original pair plus the internal web-search call/result pair.
        assert.strictEqual(diagnostics[0].pairedAtLmBoundary, true);
        assert.strictEqual(diagnostics[0].callOrdinal, 1);
        assert.strictEqual(diagnostics[0].totalCalls, 2);
        assert.strictEqual(diagnostics[0].totalResults, 2);
        assert.strictEqual(diagnostics[0].totalPairedCalls, 2);
        assert.strictEqual(
          diagnostics[0].totalMessages,
          requests[1].messages.length,
        );
        assert.strictEqual(diagnostics[0].streamPartArrived, false);
      }

      // 6. Stale model handle retry switching model family prepares messages per attempt
      // and inspects the exact retried payload in the diagnostic.
      {
        const sentBatches: Array<readonly vscode.LanguageModelChatMessage[]> =
          [];
        const rejectionMessage =
          "Request Failed: 400 No tool call found for function call output with call_id call_second.";
        const staleGeminiHandle = {
          id: "auto",
          name: "Auto",
          family: "gemini-2.5",
          vendor: "copilot",
          version: "test",
          maxInputTokens: 200000,
          countTokens: async () => 1,
          sendRequest: async (
            messages: readonly vscode.LanguageModelChatMessage[],
          ) => {
            sentBatches.push(messages);
            throw vscode.LanguageModelError.NotFound("auto");
          },
        } as unknown as vscode.LanguageModelChat;
        const freshNonGeminiHandle = {
          id: "auto",
          name: "Auto",
          family: "gpt-5",
          vendor: "copilot",
          version: "test",
          maxInputTokens: 200000,
          countTokens: async () => 1,
          sendRequest: async (
            messages: readonly vscode.LanguageModelChatMessage[],
          ) => {
            sentBatches.push(messages);
            throw new Error(rejectionMessage);
          },
        } as unknown as vscode.LanguageModelChat;

        let resolveCalls = 0;
        const app = new OpenAPIHono();
        registerOpenaiResponsesRoutes(app, {
          requestTimeoutMs: 5000,
          resolveChatModelClient: async () => ({
            client:
              resolveCalls++ === 0 ? staleGeminiHandle : freshNonGeminiHandle,
          }),
        });

        const { result, diagnostics } = await captureBoundaryDiagnostics(
          async () => {
            const response = await app.request("/v1/responses", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                model: "auto",
                stream: false,
                input: [
                  { role: "user", content: "run two tools" },
                  {
                    type: "custom_tool_call",
                    call_id: "call_first",
                    name: "read_file",
                    input: "a.ts",
                  },
                  {
                    type: "custom_tool_call",
                    call_id: "call_second",
                    name: "read_file",
                    input: "b.ts",
                  },
                  {
                    type: "custom_tool_call_output",
                    call_id: "call_second",
                    output: "B",
                  },
                  {
                    type: "custom_tool_call_output",
                    call_id: "call_first",
                    output: "A",
                  },
                  { role: "user", content: "summarize" },
                ],
              }),
            });
            return { status: response.status, bodyText: await response.text() };
          },
        );
        assert.strictEqual(result.status, 500);
        assert.strictEqual(sentBatches.length, 2);
        // Attempt 1 (Gemini) reordered results to [call_first, call_second] (resultPartIndex 1).
        const geminiResultParts = sentBatches[0][2].content.filter(
          (part): part is vscode.LanguageModelToolResultPart =>
            part instanceof vscode.LanguageModelToolResultPart,
        );
        assert.deepStrictEqual(
          geminiResultParts.map((part) => part.callId),
          ["call_first", "call_second"],
        );
        // Attempt 2 (non-Gemini) preserved original order [call_second, call_first] (resultPartIndex 0).
        const retryResultParts = sentBatches[1][2].content.filter(
          (part): part is vscode.LanguageModelToolResultPart =>
            part instanceof vscode.LanguageModelToolResultPart,
        );
        assert.deepStrictEqual(
          retryResultParts.map((part) => part.callId),
          ["call_second", "call_first"],
        );
        assert.strictEqual(diagnostics.length, 1);
        assert.strictEqual(diagnostics[0].pairedAtLmBoundary, true);
        assert.strictEqual(diagnostics[0].callPartIndex, 1);
        assert.strictEqual(diagnostics[0].resultPartIndex, 0);
      }

      // 7. A throwing `cause` getter on an upstream error must not break SSE
      // `response.failed` delivery.
      {
        const outerMessage = "Upstream failure with throwing cause";
        const throwingCauseError = new Error(outerMessage);
        Object.defineProperty(throwingCauseError, "cause", {
          get() {
            throw new Error("cause getter exploded");
          },
        });
        const model = {
          id: "gpt-test",
          name: "Test",
          family: "gpt",
          vendor: "copilot",
          version: "test",
          maxInputTokens: 200000,
          countTokens: async () => 1,
          sendRequest: async () => {
            throw throwingCauseError;
          },
        } as unknown as vscode.LanguageModelChat;
        const app = new OpenAPIHono();
        registerOpenaiResponsesRoutes(app, {
          requestTimeoutMs: 5000,
          resolveChatModelClient: async () => ({ client: model }),
        });

        const { result, diagnostics } = await captureBoundaryDiagnostics(
          async () => {
            const response = await app.request("/v1/responses", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                model: "gpt-test",
                stream: true,
                input: [{ role: "user", content: "hello" }],
              }),
            });
            return { status: response.status, sseText: await response.text() };
          },
        );
        assert.strictEqual(result.status, 200);
        const events = result.sseText
          .split("\n")
          .filter((line) => line.startsWith("data: "))
          .map((line) => JSON.parse(line.slice(6)) as Record<string, any>);
        assert.strictEqual(events.at(-1)?.type, "response.failed");
        assert.strictEqual(
          events.at(-1)?.response?.error?.message,
          outerMessage,
        );
        assert.strictEqual(diagnostics.length, 0);
      }
    });
  });
});
