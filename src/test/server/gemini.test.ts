import {
  type Content,
  FunctionCallingConfigMode,
  type Part,
} from "@google/genai";
import * as assert from "assert";
import * as vscode from "vscode";

import {
  convertGeminiContentToVSCode,
  convertGeminiContentsToVSCode,
  convertGeminiSystemInstructionToVSCode,
  convertGeminiToolConfigToVSCode,
  convertGeminiToolsToVSCode,
  extractGeminiUsage,
  isBadRequestLikeError,
  normalizeSchemaTypes,
  stripThinkingPartsFromMessages,
  thinkingToGeminiThoughtSignature,
} from "../../server/utils/gemini";
import { getThinkingRuntime } from "../../server/utils/languageModelThinking";
import { orderGeminiToolResults } from "../../server/utils/toolResultPairing";

suite("Gemini Conversion Utils Test Suite", () => {
  suite("extractGeminiUsage", () => {
    const usagePart = (usage: unknown) =>
      new vscode.LanguageModelDataPart(
        Buffer.from(JSON.stringify(usage)),
        "usage",
      );

    test("should parse uncached Copilot usage", () => {
      const result = extractGeminiUsage(
        usagePart({
          completion_tokens: 406,
          prompt_tokens: 16748,
          prompt_tokens_details: { cached_tokens: 0 },
          total_tokens: 17154,
          reasoning_tokens: 0,
        }),
      );

      assert.deepStrictEqual(result, {
        cachedContentTokenCount: 0,
        candidatesTokenCount: 406,
        promptTokenCount: 16748,
        thoughtsTokenCount: 0,
        totalTokenCount: 17154,
      });
    });

    test("should keep promptTokenCount inclusive of cached tokens per Gemini spec", () => {
      const result = extractGeminiUsage(
        usagePart({
          completion_tokens: 15,
          prompt_tokens: 14127,
          prompt_tokens_details: { cached_tokens: 13429 },
          total_tokens: 14142,
          reasoning_tokens: 0,
        }),
      );

      assert.deepStrictEqual(result, {
        cachedContentTokenCount: 13429,
        candidatesTokenCount: 15,
        promptTokenCount: 14127,
        thoughtsTokenCount: 0,
        totalTokenCount: 14142,
      });
    });

    test("should exclude reasoning tokens from candidatesTokenCount when included in completion_tokens", () => {
      const result = extractGeminiUsage(
        usagePart({
          completion_tokens: 2199,
          prompt_tokens: 391980,
          prompt_tokens_details: { cached_tokens: 388980 },
          total_tokens: 394179,
          reasoning_tokens: 2181,
        }),
      );

      assert.deepStrictEqual(result, {
        cachedContentTokenCount: 388980,
        candidatesTokenCount: 18,
        promptTokenCount: 391980,
        thoughtsTokenCount: 2181,
        totalTokenCount: 394179,
      });
    });

    test("should subtract nested completion_tokens_details.reasoning_tokens when total_tokens is omitted", () => {
      const result = extractGeminiUsage(
        usagePart({
          completion_tokens: 38,
          completion_tokens_details: { reasoning_tokens: 31 },
          prompt_tokens: 231,
        }),
      );

      assert.deepStrictEqual(result, {
        cachedContentTokenCount: 0,
        candidatesTokenCount: 7,
        promptTokenCount: 231,
        thoughtsTokenCount: 31,
        totalTokenCount: 269,
      });
    });

    test("should preserve candidatesTokenCount when legacy payload excludes reasoning from completion_tokens", () => {
      const result = extractGeminiUsage(
        usagePart({
          completion_tokens: 36,
          prompt_tokens: 14055,
          prompt_tokens_details: { cached_tokens: 0 },
          total_tokens: 14188,
          reasoning_tokens: 97,
        }),
      );

      assert.deepStrictEqual(result, {
        cachedContentTokenCount: 0,
        candidatesTokenCount: 36,
        promptTokenCount: 14055,
        thoughtsTokenCount: 97,
        totalTokenCount: 14188,
      });
    });

    test("should ignore invalid nested usage values", () => {
      const result = extractGeminiUsage(
        usagePart({
          completion_tokens: 20,
          completion_tokens_details: { reasoning_tokens: -7 },
          prompt_tokens: 100,
          prompt_tokens_details: { cached_tokens: -10 },
          reasoning_tokens: Number.NaN,
          total_tokens: -1,
        }),
      );

      assert.deepStrictEqual(result, {
        cachedContentTokenCount: 0,
        candidatesTokenCount: 20,
        promptTokenCount: 100,
        thoughtsTokenCount: 0,
        totalTokenCount: 120,
      });
    });
  });

  suite("convertGeminiContentToVSCode", () => {
    test("should convert user role with text part", () => {
      const content = {
        role: "user",
        parts: [{ text: "Hello, how are you?" }],
      };

      const result = convertGeminiContentToVSCode(content);

      assert.strictEqual(result.role, vscode.LanguageModelChatMessageRole.User);
    });

    test("should convert model role to Assistant", () => {
      const content = {
        role: "model",
        parts: [{ text: "I am doing well!" }],
      };

      const result = convertGeminiContentToVSCode(content);

      assert.strictEqual(
        result.role,
        vscode.LanguageModelChatMessageRole.Assistant,
      );
    });

    test("should handle function call part", () => {
      const content = {
        role: "model",
        parts: [
          {
            functionCall: {
              name: "get_weather",
              args: { city: "New York" },
            },
          },
        ],
      };

      const result = convertGeminiContentToVSCode(content);

      assert.strictEqual(
        result.role,
        vscode.LanguageModelChatMessageRole.Assistant,
      );
    });

    test("should handle function response part", () => {
      const content = {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "call_123",
              name: "get_weather",
              response: { temperature: 72 },
            },
          },
        ],
      };

      const result = convertGeminiContentToVSCode(content);

      assert.strictEqual(result.role, vscode.LanguageModelChatMessageRole.User);
    });

    test("should handle multiple parts", () => {
      const content = {
        role: "user",
        parts: [
          { text: "First part" },
          { text: "Second part" },
          { text: "Third part" },
        ],
      };

      const result = convertGeminiContentToVSCode(content);

      assert.strictEqual(result.role, vscode.LanguageModelChatMessageRole.User);
    });

    test("should handle empty parts array", () => {
      const content = {
        role: "user",
        parts: [],
      };

      const result = convertGeminiContentToVSCode(content);

      assert.ok(result); // Should not throw
    });

    test("should handle undefined parts", () => {
      const content = {
        role: "user",
      };

      const result = convertGeminiContentToVSCode(content as any);

      assert.ok(result); // Should not throw
    });

    test("should default to user role when role is undefined", () => {
      const content = {
        parts: [{ text: "No role specified" }],
      };

      const result = convertGeminiContentToVSCode(content as any);

      assert.strictEqual(result.role, vscode.LanguageModelChatMessageRole.User);
    });
  });

  suite("convertGeminiContentsToVSCode", () => {
    test("should convert array of contents", () => {
      const contents = [
        { role: "user", parts: [{ text: "Hello" }] },
        { role: "model", parts: [{ text: "Hi there!" }] },
        { role: "user", parts: [{ text: "How are you?" }] },
      ];

      const result = convertGeminiContentsToVSCode(contents);

      assert.strictEqual(result.length, 3);
      assert.strictEqual(
        result[0].role,
        vscode.LanguageModelChatMessageRole.User,
      );
      assert.strictEqual(
        result[1].role,
        vscode.LanguageModelChatMessageRole.Assistant,
      );
      assert.strictEqual(
        result[2].role,
        vscode.LanguageModelChatMessageRole.User,
      );
    });

    test("should handle empty contents array", () => {
      const result = convertGeminiContentsToVSCode([]);
      assert.strictEqual(result.length, 0);
    });

    test("should pair functionResponse without id via FIFO queue", () => {
      // langchain-google-genai 4.x emits functionResponse with only `name`
      // (no `id`). The pre-walk must assign a callId to the functionCall and
      // the second pass must drain the per-name FIFO queue to recover it.
      const contents = [
        {
          role: "model",
          parts: [
            { functionCall: { name: "fund_search", args: { q: "tech" } } },
          ],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                name: "fund_search",
                response: { result: "Found 026211" },
              },
            },
          ],
        },
      ];

      const result = convertGeminiContentsToVSCode(contents);

      assert.strictEqual(result.length, 2);
      const callPart = result[0].content[0] as vscode.LanguageModelToolCallPart;
      const resultPart = result[1]
        .content[0] as vscode.LanguageModelToolResultPart;
      assert.ok(callPart instanceof vscode.LanguageModelToolCallPart);
      assert.ok(resultPart instanceof vscode.LanguageModelToolResultPart);
      assert.strictEqual(
        resultPart.callId,
        callPart.callId,
        "functionResponse should inherit the callId of its paired functionCall",
      );
    });

    test("should not reuse an id-matched callId for a later id-less response", () => {
      // Two functionCalls for the same name. First response matches by id,
      // second response omits id. The second one must pair with the SECOND
      // call, not the first — i.e. the id-matched callId must be removed
      // from the FIFO queue when the explicit id consumes it.
      const contents = [
        {
          role: "model",
          parts: [
            { functionCall: { id: "call_A", name: "f", args: {} } },
            { functionCall: { id: "call_B", name: "f", args: {} } },
          ],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                id: "call_A",
                name: "f",
                response: { ok: 1 },
              },
            },
            {
              functionResponse: { name: "f", response: { ok: 2 } },
            },
          ],
        },
      ];

      const result = convertGeminiContentsToVSCode(contents);

      const responses = result[1]
        .content as vscode.LanguageModelToolResultPart[];
      assert.strictEqual(responses.length, 2);
      assert.strictEqual(responses[0].callId, "call_A");
      assert.strictEqual(
        responses[1].callId,
        "call_B",
        "id-less response must drain to call_B, not stale call_A",
      );
    });

    suite("functionResponse in model-role contents (Antigravity CLI)", () => {
      const calls = {
        role: "model",
        parts: [
          {
            functionCall: {
              id: "call_1",
              name: "run_command",
              args: { c: "a" },
            },
          },
          {
            functionCall: {
              id: "call_2",
              name: "run_command",
              args: { c: "b" },
            },
          },
        ],
      };
      const modelRoleResults = {
        role: "model",
        parts: [
          {
            functionResponse: {
              id: "call_1",
              name: "run_command",
              response: { output: "A" },
            },
          },
          {
            functionResponse: {
              id: "call_2",
              name: "run_command",
              response: { output: "B" },
            },
          },
        ],
      };
      const isUser = (m: vscode.LanguageModelChatMessage) =>
        m.role === vscode.LanguageModelChatMessageRole.User;

      test("pairs the results and ends on a user message", () => {
        const result = convertGeminiContentsToVSCode([
          { role: "user", parts: [{ text: "review PR" }] },
          calls,
          modelRoleResults,
        ]);

        assert.strictEqual(result.length, 3);
        assert.ok(isUser(result.at(-1)!));
        const ids = (
          result[2].content as vscode.LanguageModelToolResultPart[]
        ).map(
          (p) => (
            assert.ok(p instanceof vscode.LanguageModelToolResultPart), p.callId
          ),
        );
        assert.deepStrictEqual(ids, ["call_1", "call_2"]);
      });

      test("keeps a later turn after model-role results", () => {
        const result = convertGeminiContentsToVSCode([
          { role: "user", parts: [{ text: "review PR" }] },
          calls,
          modelRoleResults,
          { role: "model", parts: [{ text: "Done." }] },
          { role: "user", parts: [{ text: "thanks" }] },
        ]);

        assert.ok(isUser(result.at(-1)!));
        assert.ok(
          result.some((m) =>
            m.content.some(
              (p) => p instanceof vscode.LanguageModelToolResultPart,
            ),
          ),
        );
        const text = (m: vscode.LanguageModelChatMessage) =>
          m.content
            .filter((p) => p instanceof vscode.LanguageModelTextPart)
            .map((p) => (p as vscode.LanguageModelTextPart).value)
            .join("");
        assert.ok(result.some((m) => !isUser(m) && text(m) === "Done."));
      });

      test("pairs a call and its result sent in one model content", () => {
        const result = convertGeminiContentsToVSCode([
          { role: "user", parts: [{ text: "go" }] },
          {
            role: "model",
            parts: [
              { functionCall: { id: "call_A", name: "f", args: {} } },
              { functionResponse: { id: "call_A", name: "f", response: {} } },
            ],
          },
        ]);

        const call = result[1].content[0];
        const response = result[2].content[0];
        assert.ok(!isUser(result[1]));
        assert.ok(isUser(result[2]));
        assert.ok(call instanceof vscode.LanguageModelToolCallPart);
        assert.ok(response instanceof vscode.LanguageModelToolResultPart);
        assert.strictEqual(response.callId, call.callId);
      });

      test("pairs results followed by text in the middle of a conversation", () => {
        const result = convertGeminiContentsToVSCode([
          { role: "user", parts: [{ text: "go" }] },
          calls,
          {
            role: "model",
            parts: [
              ...modelRoleResults.parts,
              { text: "Both commands finished." },
            ],
          },
          { role: "user", parts: [{ text: "next" }] },
        ]);

        const results = result.flatMap((m) =>
          m.content.filter(
            (p): p is vscode.LanguageModelToolResultPart =>
              p instanceof vscode.LanguageModelToolResultPart,
          ),
        );
        assert.deepStrictEqual(
          results.map((p) => p.callId),
          ["call_1", "call_2"],
        );
        assert.ok(isUser(result.at(-1)!));
      });
    });
  });

  suite("Gemini resume result deduplication", () => {
    const call = (id: string, name = "lookup"): Part => ({
      functionCall: { id, name, args: {} },
    });
    const response = (id: string, output = "first", name = "lookup"): Part => ({
      functionResponse: { id, name, response: { output } },
    });
    const toolResults = (messages: vscode.LanguageModelChatMessage[]) =>
      messages
        .flatMap((message) => message.content)
        .filter((part) => part instanceof vscode.LanguageModelToolResultPart);
    const toolCalls = (messages: vscode.LanguageModelChatMessage[]) =>
      messages
        .flatMap((message) => message.content)
        .filter((part) => part instanceof vscode.LanguageModelToolCallPart);

    for (const separateMessages of [false, true]) {
      test(`drops repeated results within a call turn in ${separateMessages ? "separate user messages" : "one user message"}`, () => {
        const contents: Content[] = [
          { role: "model", parts: [call("x")] },
          ...(separateMessages
            ? [
                { role: "user", parts: [response("x")] },
                { role: "user", parts: [response("x")] },
              ]
            : [
                {
                  role: "user",
                  parts: [response("x"), response("x")],
                },
              ]),
          { role: "model", parts: [{ text: "Done" }] },
        ];
        const original = structuredClone(contents);
        const converted = convertGeminiContentsToVSCode(contents);
        const results = toolResults(converted);

        assert.strictEqual(converted.length, 3);
        assert.strictEqual(toolCalls(converted).length, 1);
        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0].callId, "x");
        assert.strictEqual(
          (results[0].content[0] as vscode.LanguageModelTextPart).value,
          JSON.stringify({ output: "first" }),
        );
        assert.deepStrictEqual(contents, original);
        assert.deepStrictEqual(
          convertGeminiContentsToVSCode(contents),
          converted,
        );
      });
    }

    for (const laterOutput of ["first", "later"]) {
      test(`preserves a complete later call/result pair with the same ID and ${laterOutput} output`, () => {
        const converted = convertGeminiContentsToVSCode([
          { role: "model", parts: [call("x")] },
          { role: "user", parts: [response("x"), response("x")] },
          { role: "model", parts: [call("x")] },
          {
            role: "user",
            parts: [response("x", laterOutput), response("x", laterOutput)],
          },
        ]);

        assert.strictEqual(converted.length, 4);
        const ids = toolCalls(converted).map((part) => part.callId);
        assert.strictEqual(ids[0], "x");
        assert.strictEqual(new Set(ids).size, 2);
        const results = toolResults(converted);
        assert.deepStrictEqual(
          results.map((part) => part.callId),
          ids,
        );
        assert.deepStrictEqual(
          results.map(
            (part) => (part.content[0] as vscode.LanguageModelTextPart).value,
          ),
          [
            JSON.stringify({ output: "first" }),
            JSON.stringify({ output: laterOutput }),
          ],
        );
      });
    }

    test("preserves parallel same-name calls across consecutive model messages", () => {
      const converted = convertGeminiContentsToVSCode([
        { role: "model", parts: [call("a")] },
        { role: "model", parts: [call("b")] },
        {
          role: "user",
          parts: [
            response("b", "B"),
            response("a", "A"),
            response("b", "B"),
            response("a", "A"),
          ],
        },
      ]);
      assert.deepStrictEqual(
        toolCalls(converted).map((part) => part.callId),
        ["a", "b"],
      );
      assert.deepStrictEqual(
        toolResults(converted).map((part) => part.callId),
        ["b", "a"],
      );
    });

    test("preserves text and images next to repeated results", () => {
      const image = {
        mimeType: "image/png",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aFE8AAAAASUVORK5CYII=",
      };
      const converted = convertGeminiContentsToVSCode([
        { role: "model", parts: [call("x")] },
        { role: "user", parts: [response("x")] },
        {
          role: "user",
          parts: [
            { text: "Keep context" },
            response("x"),
            { inlineData: image },
          ],
        },
      ]);
      assert.strictEqual(converted.length, 2);
      assert.strictEqual(toolResults(converted).length, 1);
      assert.strictEqual(converted[1].content.length, 3);
      assert.deepStrictEqual(
        converted[1].content[1],
        new vscode.LanguageModelTextPart("Keep context"),
      );
      const data = converted[1].content[2];
      assert.ok(data instanceof vscode.LanguageModelDataPart);
      assert.strictEqual(data.mimeType, image.mimeType);
      assert.deepStrictEqual(
        Buffer.from(data.data),
        Buffer.from(image.data, "base64"),
      );
    });

    test("does not consume another FIFO match when dropping an explicit duplicate", () => {
      const converted = convertGeminiContentsToVSCode([
        { role: "model", parts: [call("a"), call("b")] },
        {
          role: "user",
          parts: [
            response("a"),
            response("a"),
            { functionResponse: { name: "lookup", response: { output: "B" } } },
          ],
        },
      ]);
      assert.deepStrictEqual(
        toolResults(converted).map((part) => part.callId),
        ["a", "b"],
      );
    });

    test("does not infer duplicates for id-less results", () => {
      const converted = convertGeminiContentsToVSCode([
        {
          role: "model",
          parts: [
            { functionCall: { name: "lookup", args: {} } },
            { functionCall: { name: "lookup", args: {} } },
          ],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                name: "lookup",
                response: { output: "same" },
              },
            },
            {
              functionResponse: {
                name: "lookup",
                response: { output: "same" },
              },
            },
          ],
        },
      ]);
      const ids = toolCalls(converted).map((part) => part.callId);
      assert.strictEqual(new Set(ids).size, 2);
      assert.deepStrictEqual(
        toolResults(converted).map((part) => part.callId),
        ids,
      );
    });

    test("preserves unmatched results as context without poisoning a later pair", () => {
      const converted = convertGeminiContentsToVSCode([
        {
          role: "user",
          parts: [response("x", "orphan"), response("x", "orphan")],
        },
        { role: "model", parts: [call("x")] },
        {
          role: "user",
          parts: [response("x", "valid"), response("x", "valid")],
        },
      ]);
      assert.strictEqual(converted[0].content.length, 2);
      assert.ok(
        converted[0].content.every(
          (part) => part instanceof vscode.LanguageModelTextPart,
        ),
      );
      assert.strictEqual(converted[2].content.length, 1);
      const result = converted[2].content[0];
      assert.ok(result instanceof vscode.LanguageModelToolResultPart);
      assert.strictEqual(
        (result.content[0] as vscode.LanguageModelTextPart).value,
        JSON.stringify({ output: "valid" }),
      );
    });

    test("does not match results against an earlier model turn", () => {
      const converted = convertGeminiContentsToVSCode([
        { role: "model", parts: [call("x")] },
        { role: "user", parts: [response("x")] },
        { role: "model", parts: [{ text: "Done" }] },
        { role: "user", parts: [response("x"), response("x")] },
      ]);
      assert.strictEqual(converted[3].content.length, 2);
      assert.strictEqual(toolResults(converted).length, 1);
    });

    test("deduplicates identical complete pairs within one turn", () => {
      const converted = convertGeminiContentsToVSCode([
        { role: "model", parts: [call("x"), call("x")] },
        { role: "user", parts: [response("x"), response("x")] },
      ]);
      assert.strictEqual(toolCalls(converted).length, 1);
      assert.strictEqual(toolResults(converted).length, 1);
    });
  });

  suite("convertGeminiSystemInstructionToVSCode", () => {
    test("should convert system instruction with text", () => {
      const instruction = {
        parts: [{ text: "You are a helpful assistant" }],
      };

      const result = convertGeminiSystemInstructionToVSCode(instruction);

      assert.strictEqual(result.length, 1);
      assert.strictEqual(
        result[0].role,
        vscode.LanguageModelChatMessageRole.User,
      );
    });

    test("should convert system instruction with multiple parts", () => {
      const instruction = {
        parts: [
          { text: "You are helpful" },
          { text: "Be concise" },
          { text: "Be accurate" },
        ],
      };

      const result = convertGeminiSystemInstructionToVSCode(instruction);

      // All parts combined into a single User message
      assert.strictEqual(result.length, 1);
    });

    test("should return empty array for undefined instruction", () => {
      const result = convertGeminiSystemInstructionToVSCode(undefined);
      assert.strictEqual(result.length, 0);
    });

    test("should return empty array for instruction with empty parts", () => {
      const instruction = { parts: [] };

      const result = convertGeminiSystemInstructionToVSCode(instruction);

      assert.strictEqual(result.length, 0);
    });
  });

  suite("convertGeminiToolsToVSCode", () => {
    test("should convert tools with function declarations", () => {
      const tools = [
        {
          functionDeclarations: [
            {
              name: "get_weather",
              description: "Get weather for a city",
              parameters: {
                type: "object",
                properties: {
                  city: { type: "string" },
                },
              },
            },
          ],
        },
      ];

      const result = convertGeminiToolsToVSCode(tools as any);

      assert.ok(result);
      assert.strictEqual(result.length, 1);
      assert.strictEqual(result[0].name, "get_weather");
      assert.strictEqual(result[0].description, "Get weather for a city");
    });

    test("should handle multiple function declarations", () => {
      const tools = [
        {
          functionDeclarations: [
            {
              name: "func1",
              description: "First function",
              parameters: { type: "object" },
            },
            {
              name: "func2",
              description: "Second function",
              parameters: { type: "object" },
            },
          ],
        },
      ];

      const result = convertGeminiToolsToVSCode(tools as any);

      assert.ok(result);
      assert.strictEqual(result.length, 2);
    });

    test("should handle multiple tools objects", () => {
      const tools = [
        {
          functionDeclarations: [
            {
              name: "func1",
              description: "First",
              parameters: { type: "object" },
            },
          ],
        },
        {
          functionDeclarations: [
            {
              name: "func2",
              description: "Second",
              parameters: { type: "object" },
            },
          ],
        },
      ];

      const result = convertGeminiToolsToVSCode(tools as any);

      assert.ok(result);
      assert.strictEqual(result.length, 2);
    });

    test("should skip function declarations without name", () => {
      const tools = [
        {
          functionDeclarations: [
            {
              name: "valid_func",
              description: "Valid",
              parameters: { type: "object" },
            },
            { description: "No name", parameters: { type: "object" } }, // Should be skipped
          ],
        },
      ];

      const result = convertGeminiToolsToVSCode(tools as any);

      assert.ok(result);
      assert.strictEqual(result.length, 1);
      assert.strictEqual(result[0].name, "valid_func");
    });

    test("should return undefined for undefined tools", () => {
      const result = convertGeminiToolsToVSCode(undefined);
      assert.strictEqual(result, undefined);
    });

    test("should return undefined for empty tools array", () => {
      const result = convertGeminiToolsToVSCode([]);
      assert.strictEqual(result, undefined);
    });

    test("should handle function without description", () => {
      const tools = [
        {
          functionDeclarations: [
            { name: "no_desc_func", parameters: { type: "object" } },
          ],
        },
      ];

      const result = convertGeminiToolsToVSCode(tools as any);

      assert.ok(result);
      assert.strictEqual(result[0].name, "no_desc_func");
      assert.strictEqual(result[0].description, "");
    });
  });

  suite("convertGeminiToolConfigToVSCode", () => {
    test("should convert AUTO mode", () => {
      const config = { mode: FunctionCallingConfigMode.AUTO };

      const result = convertGeminiToolConfigToVSCode(config);

      assert.strictEqual(result, vscode.LanguageModelChatToolMode.Auto);
    });

    test("should convert VALIDATED mode to Auto", () => {
      const config = { mode: FunctionCallingConfigMode.VALIDATED };

      const result = convertGeminiToolConfigToVSCode(config);

      assert.strictEqual(result, vscode.LanguageModelChatToolMode.Auto);
    });

    test("should convert ANY mode to Required", () => {
      const config = { mode: FunctionCallingConfigMode.ANY };

      const result = convertGeminiToolConfigToVSCode(config);

      assert.strictEqual(result, vscode.LanguageModelChatToolMode.Required);
    });

    test("should return undefined for NONE mode", () => {
      const config = { mode: FunctionCallingConfigMode.NONE };

      const result = convertGeminiToolConfigToVSCode(config);

      assert.strictEqual(result, undefined);
    });

    test("should return undefined for undefined config", () => {
      const result = convertGeminiToolConfigToVSCode(undefined);
      assert.strictEqual(result, undefined);
    });

    test("should return undefined for config without mode", () => {
      const config = {};

      const result = convertGeminiToolConfigToVSCode(config as any);

      assert.strictEqual(result, undefined);
    });
  });

  suite("normalizeSchemaTypes", () => {
    suite("basic type normalization", () => {
      test("should convert uppercase types to lowercase", () => {
        const input = {
          type: "OBJECT",
          properties: {
            location: { type: "STRING" },
            count: { type: "NUMBER" },
            enabled: { type: "BOOLEAN" },
            index: { type: "INTEGER" },
          },
        };

        const result = normalizeSchemaTypes(input) as any;

        assert.strictEqual(result.type, "object");
        assert.strictEqual(result.properties.location.type, "string");
        assert.strictEqual(result.properties.count.type, "number");
        assert.strictEqual(result.properties.enabled.type, "boolean");
        assert.strictEqual(result.properties.index.type, "integer");
      });

      test("should preserve already lowercase types", () => {
        const input = {
          type: "object",
          properties: {
            name: { type: "string" },
          },
        };

        const result = normalizeSchemaTypes(input) as any;

        assert.strictEqual(result.type, "object");
        assert.strictEqual(result.properties.name.type, "string");
      });

      test("should handle mixed case types", () => {
        const input = {
          type: "Object",
          properties: {
            value: { type: "String" },
          },
        };

        const result = normalizeSchemaTypes(input) as any;

        assert.strictEqual(result.type, "object");
        assert.strictEqual(result.properties.value.type, "string");
      });

      test("should handle ARRAY and NULL types", () => {
        const input = {
          type: "ARRAY",
          items: { type: "NULL" },
        };

        const result = normalizeSchemaTypes(input) as any;

        assert.strictEqual(result.type, "array");
        assert.strictEqual(result.items.type, "null");
      });

      test("should remove TYPE_UNSPECIFIED", () => {
        const input = {
          type: "TYPE_UNSPECIFIED",
          description: "test",
        };

        const result = normalizeSchemaTypes(input) as any;

        assert.strictEqual(result.type, undefined);
        assert.strictEqual(result.description, "test");
      });
    });

    suite("nested schema handling", () => {
      test("should normalize nested properties", () => {
        const input = {
          type: "OBJECT",
          properties: {
            user: {
              type: "OBJECT",
              properties: {
                name: { type: "STRING" },
                age: { type: "INTEGER" },
              },
            },
          },
        };

        const result = normalizeSchemaTypes(input) as any;

        assert.strictEqual(result.type, "object");
        assert.strictEqual(result.properties.user.type, "object");
        assert.strictEqual(
          result.properties.user.properties.name.type,
          "string",
        );
        assert.strictEqual(
          result.properties.user.properties.age.type,
          "integer",
        );
      });

      test("should normalize items in array schema", () => {
        const input = {
          type: "ARRAY",
          items: {
            type: "OBJECT",
            properties: {
              id: { type: "INTEGER" },
            },
          },
        };

        const result = normalizeSchemaTypes(input) as any;

        assert.strictEqual(result.type, "array");
        assert.strictEqual(result.items.type, "object");
        assert.strictEqual(result.items.properties.id.type, "integer");
      });

      test("should normalize anyOf/oneOf/allOf arrays", () => {
        const input = {
          anyOf: [{ type: "STRING" }, { type: "NUMBER" }],
          oneOf: [{ type: "BOOLEAN" }],
          allOf: [{ type: "OBJECT" }],
        };

        const result = normalizeSchemaTypes(input) as any;

        assert.strictEqual(result.anyOf[0].type, "string");
        assert.strictEqual(result.anyOf[1].type, "number");
        assert.strictEqual(result.oneOf[0].type, "boolean");
        assert.strictEqual(result.allOf[0].type, "object");
      });
    });

    suite("non-schema fields", () => {
      test("should NOT normalize type in default field", () => {
        const input = {
          type: "OBJECT",
          default: {
            type: "PRODUCTION",
            value: 123,
          },
        };

        const result = normalizeSchemaTypes(input) as any;

        assert.strictEqual(result.type, "object");
        assert.strictEqual(result.default.type, "PRODUCTION"); // Should NOT be lowercased
      });

      test("should NOT normalize type in example field", () => {
        const input = {
          type: "STRING",
          example: {
            type: "STAGING",
          },
        };

        const result = normalizeSchemaTypes(input) as any;

        assert.strictEqual(result.type, "string");
        assert.strictEqual(result.example.type, "STAGING"); // Should NOT be lowercased
      });

      test("should NOT normalize type in const field", () => {
        const input = {
          type: "OBJECT",
          const: {
            type: "FIXED_VALUE",
          },
        };

        const result = normalizeSchemaTypes(input) as any;

        assert.strictEqual(result.type, "object");
        assert.strictEqual(result.const.type, "FIXED_VALUE"); // Should NOT be lowercased
      });

      test("should preserve enum values unchanged", () => {
        const input = {
          type: "STRING",
          enum: ["EAST", "WEST", "NORTH", "SOUTH"],
        };

        const result = normalizeSchemaTypes(input) as any;

        assert.strictEqual(result.type, "string");
        assert.deepStrictEqual(result.enum, ["EAST", "WEST", "NORTH", "SOUTH"]);
      });
    });

    suite("edge cases", () => {
      test("should handle null input", () => {
        const result = normalizeSchemaTypes(null);
        assert.strictEqual(result, null);
      });

      test("should handle undefined input", () => {
        const result = normalizeSchemaTypes(undefined);
        assert.strictEqual(result, undefined);
      });

      test("should handle primitive inputs", () => {
        assert.strictEqual(normalizeSchemaTypes("string"), "string");
        assert.strictEqual(normalizeSchemaTypes(123), 123);
        assert.strictEqual(normalizeSchemaTypes(true), true);
      });

      test("should handle empty object", () => {
        const result = normalizeSchemaTypes({});
        assert.deepStrictEqual(result, {});
      });

      test("should handle circular references without infinite loop", () => {
        const input: any = {
          type: "OBJECT",
          properties: {},
        };
        input.properties.self = input; // Circular reference

        // Should not throw or hang
        const result = normalizeSchemaTypes(input) as any;

        assert.strictEqual(result.type, "object");
        // Note: normalizeSchemaTypes returns the original object when a circular
        // reference is detected. This means result.properties.self === input
        // (the original, un-normalized object), not result. This creates a mixed
        // structure, but circular references in JSON Schema are rare in practice.
        assert.strictEqual(result.properties.self, input);
      });

      test("should handle unknown type values by lowercasing", () => {
        const input = {
          type: "CUSTOM_TYPE",
        };

        const result = normalizeSchemaTypes(input) as any;

        assert.strictEqual(result.type, "custom_type");
      });

      test("should handle deeply nested schemas up to max depth", () => {
        // Create a deeply nested schema (50 levels - within limit)
        let nested: any = { type: "STRING" };
        for (let i = 0; i < 50; i++) {
          nested = { type: "OBJECT", properties: { child: nested } };
        }

        const result = normalizeSchemaTypes(nested) as any;

        // Should normalize the outer type
        assert.strictEqual(result.type, "object");
      });

      test("should not crash when exceeding max depth", () => {
        // Create a schema that exceeds max depth (105 levels > 100 limit)
        let nested: any = { type: "STRING" };
        for (let i = 0; i < 105; i++) {
          nested = { type: "OBJECT", properties: { child: nested } };
        }

        // Should not throw - just returns value as-is after max depth
        const result = normalizeSchemaTypes(nested) as any;

        // Outer levels should still be normalized
        assert.strictEqual(result.type, "object");
        assert.ok(result.properties.child);
      });
    });

    suite("real-world LangChain-style schema", () => {
      test("should normalize LangChain uppercase schema", () => {
        // This is the exact format from the GitHub issue
        const input = {
          type: "OBJECT",
          properties: {
            location: {
              type: "STRING",
              description: "City name",
            },
          },
          required: ["location"],
        };

        const result = normalizeSchemaTypes(input) as any;

        assert.strictEqual(result.type, "object");
        assert.strictEqual(result.properties.location.type, "string");
        assert.strictEqual(result.properties.location.description, "City name");
        assert.deepStrictEqual(result.required, ["location"]);
      });
    });
  });

  suite("thoughtSignature conversion", () => {
    test("extracts only chatCompletions encrypted thinking signatures", () => {
      assert.strictEqual(
        thinkingToGeminiThoughtSignature({
          value: "",
          id: "c2lnMQ==",
          metadata: {
            encrypted_content: "c2lnMQ==",
            vscode_thinking_origin_api: "chatCompletions",
          },
        }),
        "c2lnMQ==",
      );
      assert.strictEqual(
        thinkingToGeminiThoughtSignature({
          value: "",
          id: "rs_123",
          metadata: {
            encrypted_content: "gAAAAAB...",
            vscode_thinking_origin_api: "responses",
          },
        }),
        undefined,
      );
      assert.strictEqual(
        thinkingToGeminiThoughtSignature({
          value: "plain thought",
          id: "t1",
          metadata: {
            vscode_thinking_origin_api: "chatCompletions",
          },
        }),
        undefined,
      );
    });

    test("replays model thoughtSignature as ThinkingPart when enabled and drops synthetic sentinels", () => {
      const runtime = getThinkingRuntime();
      const syntheticBase64 = Buffer.from(
        "skip_thought_signature_validator",
        "utf8",
      ).toString("base64");
      const contents: Content[] = [
        { role: "user", parts: [{ text: "check weather" }] },
        {
          role: "model",
          parts: [
            { text: "internal reasoning", thought: true },
            {
              functionCall: {
                id: "call_1",
                name: "get_weather",
                args: { city: "Tokyo" },
              },
              thoughtSignature: "cmVhbC1zaWctMQ==",
            },
          ],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                id: "call_1",
                name: "get_weather",
                response: { temp: 18 },
              },
            },
          ],
        },
        {
          role: "model",
          parts: [
            { text: "Sunny 18C." },
            { text: "", thoughtSignature: "cmVhbC1zaWctMg==" },
          ],
        },
        { role: "user", parts: [{ text: "again" }] },
        {
          role: "model",
          parts: [
            {
              functionCall: {
                id: "call_2",
                name: "get_weather",
                args: { city: "Osaka" },
              },
              thoughtSignature: syntheticBase64,
            },
          ],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                id: "call_2",
                name: "get_weather",
                response: { temp: 20 },
              },
            },
          ],
        },
      ];

      const preserved = convertGeminiContentsToVSCode(contents, {
        preserveThoughtSignatures: true,
      });

      const firstModelParts = preserved[1].content;
      // Thought text must never leak as visible LanguageModelTextPart.
      assert.strictEqual(
        firstModelParts.some(
          (p) =>
            p instanceof vscode.LanguageModelTextPart &&
            p.value.includes("internal reasoning"),
        ),
        false,
      );
      if (runtime) {
        const thinking1 = firstModelParts.find(
          (p) => p instanceof runtime.Thinking,
        ) as
          | { value: string; id?: string; metadata?: Record<string, unknown> }
          | undefined;
        assert.ok(thinking1);
        assert.strictEqual(thinking1.value, "internal reasoning");
        assert.strictEqual(thinking1.id, "cmVhbC1zaWctMQ==");
        assert.strictEqual(
          thinking1.metadata?.encrypted_content,
          "cmVhbC1zaWctMQ==",
        );
        assert.strictEqual(
          thinking1.metadata?.vscode_thinking_origin_api,
          "chatCompletions",
        );

        // Text-only turn with signature-only carrier drops empty text and keeps signature.
        const secondModelParts = preserved[3].content;
        const thinking2 = secondModelParts.find(
          (p) => p instanceof runtime.Thinking,
        ) as { id?: string } | undefined;
        assert.ok(thinking2);
        assert.strictEqual(thinking2.id, "cmVhbC1zaWctMg==");
        const text2 = secondModelParts.filter(
          (p): p is vscode.LanguageModelTextPart =>
            p instanceof vscode.LanguageModelTextPart,
        );
        assert.deepStrictEqual(
          text2.map((t) => t.value),
          ["Sunny 18C."],
        );

        // Synthetic sentinel is ignored.
        const thirdModelParts = preserved[5].content;
        assert.strictEqual(
          thirdModelParts.some((p) => p instanceof runtime.Thinking),
          false,
        );
      }

      // When preserveThoughtSignatures is false (non-Gemini target), neither
      // ThinkingPart nor thought: true text leaks into the converted messages.
      const nonGemini = convertGeminiContentsToVSCode(contents, {
        preserveThoughtSignatures: false,
      });
      for (const msg of nonGemini) {
        assert.strictEqual(
          msg.content.some(
            (p) =>
              p instanceof vscode.LanguageModelTextPart &&
              p.value.includes("internal reasoning"),
          ),
          false,
        );
        if (runtime) {
          assert.strictEqual(
            msg.content.some((p) => p instanceof runtime.Thinking),
            false,
          );
        }
      }
    });

    test("does not merge standalone signature-only model content into a preceding tool-call turn", () => {
      const runtime = getThinkingRuntime();
      const contents: Content[] = [
        { role: "user", parts: [{ text: "step 1" }] },
        {
          role: "model",
          parts: [
            {
              functionCall: { id: "call_1", name: "lookup", args: { q: "a" } },
            },
          ],
        },
        {
          role: "model",
          parts: [{ text: "", thoughtSignature: "b3JwaGFuLXNpZw==" }],
        },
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
          ],
        },
      ];

      const converted = convertGeminiContentsToVSCode(contents, {
        preserveThoughtSignatures: true,
      });
      const callMsg = converted.find((m) =>
        m.content.some((p) => p instanceof vscode.LanguageModelToolCallPart),
      )!;
      assert.ok(callMsg);
      if (runtime) {
        assert.strictEqual(
          callMsg.content.some((p) => p instanceof runtime.Thinking),
          false,
        );
      }
    });

    test("preserves restored ThinkingPart when orderGeminiToolResults reorders out-of-order parallel tool results", () => {
      const runtime = getThinkingRuntime();
      const contents: Content[] = [
        { role: "user", parts: [{ text: "run both" }] },
        {
          role: "model",
          parts: [
            {
              functionCall: { id: "call_a", name: "lookup", args: { q: "a" } },
              thoughtSignature: "cGFyYWxsZWwtc2ln",
            },
            {
              functionCall: { id: "call_b", name: "lookup", args: { q: "b" } },
            },
          ],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                id: "call_b",
                name: "lookup",
                response: { out: "B" },
              },
            },
            {
              functionResponse: {
                id: "call_a",
                name: "lookup",
                response: { out: "A" },
              },
            },
          ],
        },
      ];

      const converted = convertGeminiContentsToVSCode(contents, {
        preserveThoughtSignatures: true,
      });
      const ordered = orderGeminiToolResults(converted);

      const assistantMsg = ordered[1];
      const userResultMsg = ordered[2];
      const resultIds = userResultMsg.content
        .filter(
          (p): p is vscode.LanguageModelToolResultPart =>
            p instanceof vscode.LanguageModelToolResultPart,
        )
        .map((p) => p.callId);
      assert.deepStrictEqual(resultIds, ["call_a", "call_b"]);
      if (runtime) {
        const thinking = assistantMsg.content.find(
          (p) => p instanceof runtime.Thinking,
        ) as { id?: string } | undefined;
        assert.ok(thinking);
        assert.strictEqual(thinking.id, "cGFyYWxsZWwtc2ln");
      }
    });

    test("stripThinkingPartsFromMessages and isBadRequestLikeError helpers behave as expected", () => {
      const runtime = getThinkingRuntime();
      assert.strictEqual(
        isBadRequestLikeError(new Error("400 Bad Request: invalid signature")),
        true,
      );
      assert.strictEqual(
        isBadRequestLikeError(new Error("invalid_request_body")),
        true,
      );
      assert.strictEqual(
        isBadRequestLikeError(
          Object.assign(new Error("Request failed"), { code: "BadRequest" }),
        ),
        true,
      );
      assert.strictEqual(
        isBadRequestLikeError(
          new Error("Request failed with status 400: context_length_exceeded"),
        ),
        false,
      );
      assert.strictEqual(
        isBadRequestLikeError(
          new Error("400 Bad Request: prompt exceeds token limit of 400"),
        ),
        false,
      );
      assert.strictEqual(
        isBadRequestLikeError(new Error("Exceeded 400 retries")),
        false,
      );
      assert.strictEqual(
        isBadRequestLikeError(new Error("429 Too Many Requests")),
        false,
      );
      assert.strictEqual(isBadRequestLikeError("400"), false);

      const plain = [vscode.LanguageModelChatMessage.User("hello")];
      assert.strictEqual(stripThinkingPartsFromMessages(plain), undefined);

      if (runtime) {
        const withThinking = convertGeminiContentsToVSCode(
          [
            { role: "user", parts: [{ text: "hi" }] },
            {
              role: "model",
              parts: [{ text: "ok", thoughtSignature: "cmVhbC1zaWc=" }],
            },
          ],
          { preserveThoughtSignatures: true },
        );
        const stripped = stripThinkingPartsFromMessages(withThinking);
        assert.ok(stripped);
        assert.strictEqual(
          stripped[1].content.some((p) => p instanceof runtime.Thinking),
          false,
        );
        assert.strictEqual(
          stripped[1].content.some(
            (p) =>
              p instanceof vscode.LanguageModelTextPart && p.value === "ok",
          ),
          true,
        );
      }
    });

    test("preserves signed structured model parts instead of treating them as signature-only carriers", () => {
      const runtime = getThinkingRuntime();
      const contents: Content[] = [
        { role: "user", parts: [{ text: "run code" }] },
        {
          role: "model",
          parts: [
            {
              executableCode: { language: "PYTHON", code: "print(1)" },
              thoughtSignature: "Y29kZS1zaWc=",
            } as unknown as Content["parts"] extends Array<infer P> ? P : never,
            {
              codeExecutionResult: { outcome: "OUTCOME_OK", output: "1\n" },
              thoughtSignature: "Y29kZS1zaWc=",
            } as unknown as Content["parts"] extends Array<infer P> ? P : never,
          ],
        },
        { role: "user", parts: [{ text: "thanks" }] },
      ];

      const converted = convertGeminiContentsToVSCode(contents, {
        preserveThoughtSignatures: true,
      });

      assert.strictEqual(converted.length, 3);
      assert.strictEqual(
        converted[1].role,
        vscode.LanguageModelChatMessageRole.Assistant,
      );
      const texts = converted[1].content
        .filter(
          (p): p is vscode.LanguageModelTextPart =>
            p instanceof vscode.LanguageModelTextPart,
        )
        .map((p) => p.value);
      assert.strictEqual(texts.length, 2);
      assert.ok(texts[0].includes("print(1)"));
      assert.ok(texts[1].includes("OUTCOME_OK"));
      if (runtime) {
        const thinking = converted[1].content.find(
          (p) => p instanceof runtime.Thinking,
        ) as { id?: string } | undefined;
        assert.ok(thinking);
        assert.strictEqual(thinking.id, "Y29kZS1zaWc=");
      }
    });
  });
});
