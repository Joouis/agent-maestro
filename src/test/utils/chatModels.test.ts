import * as assert from "assert";
import * as vscode from "vscode";

import {
  chatModelsCache,
  getChatModelsQuickPickItems,
  normalizeCopilotToolSchema,
  withCopilotConfiguration,
} from "../../utils/chatModels";
import { logger } from "../../utils/logger";

function createMockModel(
  id: string,
  name: string,
  family: string,
): vscode.LanguageModelChat {
  return {
    id,
    name,
    family,
    vendor: "copilot",
    version: "1.0",
    maxInputTokens: 400000,
    countTokens: async () => 1,
    sendRequest: async () => {
      throw new Error("not implemented");
    },
  };
}

suite("Chat Models QuickPick Test Suite", () => {
  const originalGetChatModels = chatModelsCache.getChatModels;

  teardown(() => {
    chatModelsCache.getChatModels = originalGetChatModels;
  });

  test("groups Claude, OpenAI, Gemini, Grok, MAI, and Other in default order", async () => {
    chatModelsCache.getChatModels = async () => [
      createMockModel("copilot-utility", "Utility", "copilot-utility"),
      createMockModel("domain-router", "Domain Router", "domain-router"),
      createMockModel("main-helper", "Main Helper", "main"),
      createMockModel(
        "mai-code-1.1-flash",
        "MAI-Code-1.1-Flash",
        "oswe-vscode-modelD",
      ),
      createMockModel("mai-code-2", "MAI-Code-2.x1 (Preview)", "vscModelF"),
      createMockModel("mai-code-3", "MAI-Code-3", "mai-code-3"),
      createMockModel("grok-4.6", "Grok 4.6", "grok-4.6"),
      createMockModel("grok-4.7", "Grok 4.7", "grok-4.7"),
      createMockModel("gemini-4-carbon", "Gemini 4 Carbon", "gemini-4-carbon"),
      createMockModel("gpt-6.1-sol", "GPT-6.1 Sol", "gpt-6.1-sol"),
      createMockModel(
        "claude-sonnet-4.6",
        "Claude Sonnet 4.6",
        "claude-sonnet-4.6",
      ),
    ];

    const items = await getChatModelsQuickPickItems();
    const separators = items
      .filter(
        (item) =>
          "kind" in item && item.kind === vscode.QuickPickItemKind.Separator,
      )
      .map((item) => item.label);

    assert.deepStrictEqual(separators, [
      "Claude",
      "OpenAI",
      "Gemini",
      "Grok",
      "MAI",
      "Other",
    ]);

    const grokIndex = items.findIndex((item) => item.label === "Grok");
    assert.deepStrictEqual(
      items.slice(grokIndex + 1, grokIndex + 3).map((item) => item.modelId),
      ["grok-4.7", "grok-4.6"],
    );

    const maiIndex = items.findIndex((item) => item.label === "MAI");
    const otherIndex = items.findIndex((item) => item.label === "Other");
    assert.deepStrictEqual(
      items.slice(maiIndex + 1, otherIndex).map((item) => item.modelId),
      ["mai-code-3", "mai-code-2", "mai-code-1.1-flash"],
    );
    assert.deepStrictEqual(
      items.slice(otherIndex + 1).map((item) => item.modelId),
      ["copilot-utility", "main-helper", "domain-router"],
    );
  });

  test("supports prioritizing Grok or MAI while keeping Other last and deduplicating recommended", async () => {
    chatModelsCache.getChatModels = async () => [
      createMockModel("copilot-utility", "Utility", "copilot-utility"),
      createMockModel("gpt-6.1-sol", "GPT-6.1 Sol", "gpt-6.1-sol"),
      createMockModel("grok-4.6", "Grok 4.6", "grok-4.6"),
      createMockModel("grok-4.7", "Grok 4.7", "grok-4.7"),
      createMockModel("mai-code-2", "MAI-Code-2.x1 (Preview)", "vscModelF"),
    ];

    const grokFirst = await getChatModelsQuickPickItems({
      priorityFamily: "grok",
    });
    assert.deepStrictEqual(
      grokFirst
        .filter(
          (item) =>
            "kind" in item && item.kind === vscode.QuickPickItemKind.Separator,
        )
        .map((item) => item.label),
      ["Grok", "OpenAI", "MAI", "Other"],
    );

    const maiFirstWithRecommended = await getChatModelsQuickPickItems({
      priorityFamily: "mai",
      recommendedModelId: "grok-4.7",
    });
    assert.deepStrictEqual(
      maiFirstWithRecommended
        .filter(
          (item) =>
            "kind" in item && item.kind === vscode.QuickPickItemKind.Separator,
        )
        .map((item) => item.label),
      ["Recommended", "MAI", "OpenAI", "Grok", "Other"],
    );
    assert.strictEqual(
      maiFirstWithRecommended.filter((item) => item.modelId === "grok-4.7")
        .length,
      1,
    );
  });

  test("places the auto model in Other regardless of its routed family", async () => {
    chatModelsCache.getChatModels = async () => [
      createMockModel("auto", "Auto", "claude-sonnet-4.6"),
      createMockModel(
        "claude-sonnet-4.6",
        "Claude Sonnet 4.6",
        "claude-sonnet-4.6",
      ),
    ];

    const items = await getChatModelsQuickPickItems();
    const otherIndex = items.findIndex((item) => item.label === "Other");
    assert.deepStrictEqual(
      items.slice(1, otherIndex).map((item) => item.modelId),
      ["claude-sonnet-4.6"],
    );
    assert.deepStrictEqual(
      items.slice(otherIndex + 1).map((item) => item.modelId),
      ["auto"],
    );
  });

  test("rewrites only 400-inducing tool schemas for Copilot Gemini models and logs debug diagnostics", () => {
    const geminiModel = createMockModel(
      "gemini-4-argon",
      "Gemini 4 Argon",
      "gemini-4-argon",
    );
    const gptModel = createMockModel(
      "gpt-6.1-sol",
      "GPT-6.1 Sol",
      "gpt-6.1-sol",
    );

    const cleanSchema = {
      type: "object",
      $defs: {
        Tag: { type: "string" },
      },
      properties: {
        tag: { $ref: "#/$defs/Tag" },
        nullableText: { type: ["string", "null"] },
      },
      additionalProperties: false,
    };

    const rawTools: vscode.LanguageModelChatTool[] = [
      {
        name: "clean_tool",
        description: "Already accepted by Gemini",
        inputSchema: cleanSchema,
      },
      {
        name: "mcp__workiq__retrieve",
        description: "Retrieve M365 grounding",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string" },
            capabilities: {
              type: ["array", "null"],
              items: {
                type: ["object", "null"],
                properties: {},
                required: ["name"],
                anyOf: [
                  {
                    type: "object",
                    properties: {
                      include_related_content: { type: ["boolean", "null"] },
                      name: { type: "string", enum: ["People"] },
                    },
                  },
                  {
                    type: "object",
                    properties: {
                      name: { type: "string", enum: ["Meetings"] },
                    },
                  },
                ],
              },
            },
          },
          required: ["query"],
        },
      },
      {
        name: "mcp__icm__search_incidents",
        description: "Search IcM incidents",
        inputSchema: {
          type: "object",
          properties: {
            severity: {
              type: ["array", "null"],
              enum: [0, 1, 2, 3, 4, 25],
              items: { type: "integer" },
            },
            matrix: {
              type: "array",
              enum: [[1], [2]],
              items: { type: "integer" },
            },
          },
        },
      },
      {
        name: "mcp__etw__add_condition",
        description: "Add ETW condition",
        inputSchema: {
          type: "object",
          properties: {
            value: true,
          },
        },
      },
    ];

    const gptOptions = withCopilotConfiguration(gptModel, { tools: rawTools });
    assert.strictEqual(gptOptions.tools, rawTools);

    const debugLogs: string[] = [];
    const origDebug = logger.debug;
    logger.debug = (...args: unknown[]) => {
      debugLogs.push(args.map(String).join(" "));
    };

    let options: vscode.LanguageModelChatRequestOptions;
    try {
      options = withCopilotConfiguration(geminiModel, { tools: rawTools });
    } finally {
      logger.debug = origDebug;
    }

    assert.strictEqual(options.tools?.[0], rawTools[0]);
    assert.ok(
      debugLogs.some(
        (msg) =>
          msg.includes(
            "Normalized Copilot Gemini tool schema(s) for gemini-4-argon",
          ) &&
          msg.includes("mcp__workiq__retrieve") &&
          msg.includes("mcp__icm__search_incidents") &&
          msg.includes("mcp__etw__add_condition") &&
          !msg.includes("clean_tool"),
      ),
    );

    const retrieveSchema = options.tools?.[1].inputSchema as Record<
      string,
      unknown
    >;
    const capabilities = (
      retrieveSchema.properties as Record<string, Record<string, unknown>>
    ).capabilities;
    assert.deepStrictEqual(capabilities, {
      type: ["array", "null"],
      items: {
        anyOf: [
          {
            type: "object",
            properties: {
              include_related_content: { type: ["boolean", "null"] },
              name: { type: "string", enum: ["People"] },
            },
            required: ["name"],
          },
          {
            type: "object",
            properties: {
              name: { type: "string", enum: ["Meetings"] },
            },
            required: ["name"],
          },
        ],
      },
    });

    const icmSchema = options.tools?.[2].inputSchema as Record<string, unknown>;
    const icmProps = icmSchema.properties as Record<
      string,
      Record<string, unknown>
    >;
    assert.deepStrictEqual(icmProps.severity, {
      type: ["array", "null"],
      items: {
        type: "integer",
        enum: [0, 1, 2, 3, 4, 25],
      },
    });
    assert.deepStrictEqual(icmProps.matrix, {
      type: "array",
      items: { type: "integer" },
    });

    const etwSchema = options.tools?.[3].inputSchema as Record<string, unknown>;
    assert.deepStrictEqual(etwSchema, {
      type: "object",
      properties: {
        value: {},
      },
    });
    assert.strictEqual(normalizeCopilotToolSchema(cleanSchema), cleanSchema);
  });

  test("preserves non-empty parent properties in place via allOf and handles union/array edge cases", () => {
    // Non-empty parent `properties` stays in place while `anyOf` and undeclared
    // `required` keys move into `allOf`, and nested `type: [...]` arrays inside
    // `allOf` are rewritten because Gemini rejects array `type` inside `allOf`.
    const withParentProps = {
      type: "object",
      properties: {
        shared: { type: "string" },
      },
      required: ["shared", "mode"],
      additionalProperties: false,
      anyOf: [
        {
          type: "object",
          properties: {
            mode: { type: "string", enum: ["fast"] },
            flag: { type: ["boolean", "null"] },
          },
        },
        {
          type: "object",
          properties: {
            mode: { type: "string", enum: ["thorough"] },
            multi: { type: ["string", "integer"] },
          },
        },
      ],
    };
    assert.deepStrictEqual(normalizeCopilotToolSchema(withParentProps), {
      type: "object",
      properties: {
        shared: { type: "string" },
      },
      required: ["shared"],
      additionalProperties: false,
      allOf: [
        { required: ["mode"] },
        {
          anyOf: [
            {
              type: "object",
              properties: {
                mode: { type: "string", enum: ["fast"] },
                flag: { type: "boolean", nullable: true },
              },
            },
            {
              type: "object",
              properties: {
                mode: { type: "string", enum: ["thorough"] },
                multi: { anyOf: [{ type: "string" }, { type: "integer" }] },
              },
            },
          ],
        },
      ],
    });

    // Untyped union branches inherit the parent type constraint, nullable
    // null-only arrays drop `items` (Gemini rejects `{ type: "null", items }`),
    // and array-level enums on non-array schemas remain untouched.
    const untypedBranchesAndObjectEnum = {
      type: "object",
      properties: {
        unionProp: {
          type: "object",
          anyOf: [
            { properties: { a: { type: "string" } } },
            { properties: { b: { type: "number" } } },
          ],
        },
        objectEnum: {
          type: "object",
          enum: [{ mode: "read" }],
        },
        nullableNullOnlyArray: {
          type: ["array", "null"],
          enum: [null],
          items: { type: "integer" },
        },
        itemsAbsentArrayEnum: {
          type: "array",
          enum: ["a", "b"],
        },
        integerParentNumberBranch: {
          type: "integer",
          anyOf: [{ type: "number", minimum: 0 }],
        },
      },
    };
    assert.deepStrictEqual(
      normalizeCopilotToolSchema(untypedBranchesAndObjectEnum),
      {
        type: "object",
        properties: {
          unionProp: {
            anyOf: [
              { type: "object", properties: { a: { type: "string" } } },
              { type: "object", properties: { b: { type: "number" } } },
            ],
          },
          objectEnum: {
            type: "object",
            enum: [{ mode: "read" }],
          },
          nullableNullOnlyArray: {
            type: "null",
          },
          itemsAbsentArrayEnum: {
            type: "array",
            items: {
              enum: ["a", "b"],
            },
          },
          integerParentNumberBranch: {
            anyOf: [{ type: "integer", minimum: 0 }],
          },
        },
      },
    );
  });

  test("handles root unions, boolean false schemas, $ref branches, and leaves additionalProperties booleans untouched", () => {
    // Top-level unions without `properties` stay wrapped as an object schema
    // with `properties: {}` + `allOf`, because Gemini rejects top-level
    // `{ anyOf: [...] }` and `{ type: "object", allOf: [...] }` without `properties`.
    const rootUnion = {
      type: "object",
      required: ["a"],
      anyOf: [
        { type: "object", properties: { a: { type: "string" } } },
        { type: "object", properties: { a: { type: "integer" } } },
      ],
    };
    assert.deepStrictEqual(normalizeCopilotToolSchema(rootUnion), {
      type: "object",
      properties: {},
      allOf: [
        { required: ["a"] },
        {
          anyOf: [
            { type: "object", properties: { a: { type: "string" } } },
            { type: "object", properties: { a: { type: "integer" } } },
          ],
        },
      ],
    });

    // Untyped top-level union also gets `type: "object"` + `properties: {}`.
    const untypedRootUnion = {
      anyOf: [
        { type: "object", properties: { a: { type: "string" } } },
        { type: "object", properties: { b: { type: "string" } } },
      ],
    };
    assert.deepStrictEqual(normalizeCopilotToolSchema(untypedRootUnion), {
      type: "object",
      properties: {},
      allOf: [
        {
          anyOf: [
            { type: "object", properties: { a: { type: "string" } } },
            { type: "object", properties: { b: { type: "string" } } },
          ],
        },
      ],
    });

    // `additionalProperties: true` / `false` are valid on Gemini and stay untouched,
    // while boolean `true` / `false` in `properties`, `items`, `anyOf`, and `allOf`
    // are rewritten to `{}` / `{ not: {} }`.
    const withAdditionalPropsTrue = {
      type: "object",
      properties: { name: { type: "string" } },
      additionalProperties: true,
    };
    assert.strictEqual(
      normalizeCopilotToolSchema(withAdditionalPropsTrue),
      withAdditionalPropsTrue,
    );

    const booleanPositions = {
      type: "object",
      properties: {
        allowAny: true,
        forbid: false,
        anyItems: { type: "array", items: true },
        noItems: { type: "array", items: false },
        unionBool: { anyOf: [{ type: "string" }, true, false] },
      },
      additionalProperties: true,
    };
    assert.deepStrictEqual(normalizeCopilotToolSchema(booleanPositions), {
      type: "object",
      properties: {
        allowAny: {},
        forbid: { not: {} },
        anyItems: { type: "array", items: {} },
        noItems: { type: "array", items: { not: {} } },
        unionBool: { anyOf: [{ type: "string" }, {}, { not: {} }] },
      },
      additionalProperties: true,
    });

    // Union with `$ref` branches uses Path A (`allOf`) instead of bailing out,
    // provided no `$ref` targets the moved `anyOf` path itself.
    const refBranchUnion = {
      type: "object",
      $defs: {
        People: {
          type: "object",
          properties: {
            name: { type: "string", enum: ["People"] },
          },
        },
        Meetings: {
          type: "object",
          properties: {
            name: { type: "string", enum: ["Meetings"] },
          },
        },
      },
      properties: {
        cap: {
          type: ["object", "null"],
          properties: {},
          required: ["name"],
          anyOf: [{ $ref: "#/$defs/People" }, { $ref: "#/$defs/Meetings" }],
        },
      },
    };
    assert.deepStrictEqual(normalizeCopilotToolSchema(refBranchUnion), {
      type: "object",
      $defs: refBranchUnion.$defs,
      properties: {
        cap: {
          type: ["object", "null"],
          properties: {},
          allOf: [
            { required: ["name"] },
            {
              anyOf: [{ $ref: "#/$defs/People" }, { $ref: "#/$defs/Meetings" }],
            },
          ],
        },
      },
    });

    // A `$ref` targeting the `anyOf` path itself suppresses moving `anyOf`.
    const selfTargetedRef = {
      type: "object",
      properties: {
        first: {
          type: "object",
          properties: { shared: { type: "string" } },
          anyOf: [{ type: "object", properties: { a: { type: "string" } } }],
        },
        alias: { $ref: "#/properties/first/anyOf/0" },
      },
    };
    assert.strictEqual(
      normalizeCopilotToolSchema(selfTargetedRef),
      selfTargetedRef,
    );

    // Circular schemas terminate safely instead of overflowing the stack.
    const cyclic: Record<string, unknown> = {
      type: "object",
      properties: {},
    };
    (cyclic.properties as Record<string, unknown>).self = cyclic;
    assert.strictEqual(normalizeCopilotToolSchema(cyclic), cyclic);

    // Top-level `allOf` schemas without `properties` (typed or untyped) gain
    // `type: "object"` + `properties: {}` and normalize nested `type: [...]`
    // inside `allOf`.
    const rootAllOfTyped = {
      type: "object",
      allOf: [
        {
          type: "object",
          properties: { a: { type: ["string", "null"] } },
          required: ["a"],
        },
      ],
    };
    assert.deepStrictEqual(normalizeCopilotToolSchema(rootAllOfTyped), {
      type: "object",
      properties: {},
      allOf: [
        {
          type: "object",
          properties: { a: { type: "string", nullable: true } },
          required: ["a"],
        },
      ],
    });

    const rootAllOfUntyped = {
      allOf: [{ type: "object", properties: { b: { type: "integer" } } }],
    };
    assert.deepStrictEqual(normalizeCopilotToolSchema(rootAllOfUntyped), {
      type: "object",
      properties: {},
      allOf: [{ type: "object", properties: { b: { type: "integer" } } }],
    });

    // Root `allOf` with top-level `required` (with or without sibling
    // `properties`) splits undeclared keys into an appended `allOf` entry so
    // existing `#/allOf/N` pointers stay valid and Gemini accepts the schema.
    const rootAllOfWithUndeclaredReq = {
      type: "object",
      required: ["id"],
      allOf: [{ type: "object", properties: { id: { type: "string" } } }],
    };
    assert.deepStrictEqual(
      normalizeCopilotToolSchema(rootAllOfWithUndeclaredReq),
      {
        type: "object",
        properties: {},
        allOf: [
          { type: "object", properties: { id: { type: "string" } } },
          { required: ["id"] },
        ],
      },
    );

    const rootAllOfWithMixedPropsReq = {
      type: "object",
      properties: { a: { type: "string" } },
      required: ["a", "b"],
      allOf: [{ type: "object", properties: { b: { type: "string" } } }],
    };
    assert.deepStrictEqual(
      normalizeCopilotToolSchema(rootAllOfWithMixedPropsReq),
      {
        type: "object",
        properties: { a: { type: "string" } },
        required: ["a"],
        allOf: [
          { type: "object", properties: { b: { type: "string" } } },
          { required: ["b"] },
        ],
      },
    );

    // Nested `allOf` nodes with undeclared `required` (with or without
    // sibling `properties`) and multi-type nodes inside `allOf` normalize
    // idempotently in a single pass.
    const nestedAllOfAndIdempotency = {
      type: "object",
      properties: {
        mixed: {
          type: "object",
          properties: { a: { type: "string" } },
          required: ["a", "b"],
          allOf: [{ type: "object", properties: { b: { type: "string" } } }],
        },
        noProps: {
          type: "object",
          required: ["id"],
          allOf: [{ type: "object", properties: { id: { type: "string" } } }],
        },
        multiTypeInAllOf: {
          type: "object",
          properties: {},
          allOf: [
            {
              type: ["object", "string"],
              properties: {},
              required: ["id"],
            },
          ],
        },
      },
    };
    const normalizedNestedAllOf = normalizeCopilotToolSchema(
      nestedAllOfAndIdempotency,
    );
    assert.deepStrictEqual(normalizedNestedAllOf, {
      type: "object",
      properties: {
        mixed: {
          type: "object",
          properties: { a: { type: "string" } },
          required: ["a"],
          allOf: [
            { type: "object", properties: { b: { type: "string" } } },
            { required: ["b"] },
          ],
        },
        noProps: {
          type: "object",
          allOf: [
            { type: "object", properties: { id: { type: "string" } } },
            { required: ["id"] },
          ],
        },
        multiTypeInAllOf: {
          type: "object",
          properties: {},
          allOf: [
            {
              properties: {},
              allOf: [
                { anyOf: [{ type: "object" }, { type: "string" }] },
                { required: ["id"] },
              ],
            },
          ],
        },
      },
    });
    assert.strictEqual(
      normalizeCopilotToolSchema(normalizedNestedAllOf),
      normalizedNestedAllOf,
    );

    // Array parents with `items` + `anyOf` use Path A so `type: "array"` and
    // `items` stay together on the parent while branch constraints (such as
    // tuple-value `enum` or `minItems`) remain intact inside `allOf`.
    // Multi-type `["string", "array"]` inside `allOf` (such as a root `anyOf`
    // branch) also moves `items` onto the generated `{ type: "array" }` branch
    // unless a `$ref` targets that `items` path.
    const arrayAnyOfWithItems = {
      type: "object",
      properties: {
        arr: {
          type: "array",
          items: { type: "integer" },
          anyOf: [{ enum: [[1]] }, { enum: [[2]] }],
        },
        bounded: {
          type: ["array", "null"],
          items: { type: "integer" },
          anyOf: [{ minItems: 1 }, { maxItems: 5 }],
        },
      },
    };
    assert.deepStrictEqual(normalizeCopilotToolSchema(arrayAnyOfWithItems), {
      type: "object",
      properties: {
        arr: {
          type: "array",
          items: { type: "integer" },
          allOf: [{ anyOf: [{ enum: [[1]] }, { enum: [[2]] }] }],
        },
        bounded: {
          type: ["array", "null"],
          items: { type: "integer" },
          allOf: [{ anyOf: [{ minItems: 1 }, { maxItems: 5 }] }],
        },
      },
    });

    const rootAnyOfWithStringOrArrayParam = {
      anyOf: [
        {
          type: "object",
          properties: {
            tags: {
              type: ["string", "array"],
              items: { type: ["string", "null"] },
            },
          },
          required: ["tags"],
        },
        {
          type: "object",
          properties: {
            id: { type: "integer" },
          },
          required: ["id"],
        },
      ],
    };
    const normalizedRootStrOrArr = normalizeCopilotToolSchema(
      rootAnyOfWithStringOrArrayParam,
    );
    assert.deepStrictEqual(normalizedRootStrOrArr, {
      type: "object",
      properties: {},
      allOf: [
        {
          anyOf: [
            {
              type: "object",
              properties: {
                tags: {
                  anyOf: [
                    { type: "string" },
                    {
                      type: "array",
                      items: { type: "string", nullable: true },
                    },
                  ],
                },
              },
              required: ["tags"],
            },
            {
              type: "object",
              properties: {
                id: { type: "integer" },
              },
              required: ["id"],
            },
          ],
        },
      ],
    });
    assert.strictEqual(
      normalizeCopilotToolSchema(normalizedRootStrOrArr),
      normalizedRootStrOrArr,
    );

    const allOfItemsRefBailout = {
      type: "object",
      properties: {},
      allOf: [
        {
          type: "object",
          properties: {
            tags: {
              type: ["string", "array"],
              items: { type: "string" },
            },
            tagItem: { $ref: "#/allOf/0/properties/tags/items" },
          },
        },
      ],
    };
    assert.strictEqual(
      normalizeCopilotToolSchema(allOfItemsRefBailout),
      allOfItemsRefBailout,
    );

    // Moving `items` onto the generated array branch keeps sibling
    // `prefixItems` together on that branch (and bails out if `$ref`-targeted).
    const allOfTupleWithItems = {
      type: "object",
      properties: {},
      allOf: [
        {
          type: "object",
          properties: {
            tuple: {
              type: ["string", "array"],
              prefixItems: [{ type: "integer" }],
              items: { type: "string" },
            },
          },
        },
      ],
    };
    const normalizedTuple = normalizeCopilotToolSchema(allOfTupleWithItems);
    assert.deepStrictEqual(normalizedTuple, {
      type: "object",
      properties: {},
      allOf: [
        {
          type: "object",
          properties: {
            tuple: {
              anyOf: [
                { type: "string" },
                {
                  type: "array",
                  prefixItems: [{ type: "integer" }],
                  items: { type: "string" },
                },
              ],
            },
          },
        },
      ],
    });
    assert.strictEqual(
      normalizeCopilotToolSchema(normalizedTuple),
      normalizedTuple,
    );

    const allOfPrefixItemsRefBailout = {
      type: "object",
      properties: {},
      allOf: [
        {
          type: "object",
          properties: {
            tuple: {
              type: ["string", "array"],
              prefixItems: [{ type: "integer" }],
              items: { type: "string" },
            },
            firstItem: { $ref: "#/allOf/0/properties/tuple/prefixItems/0" },
          },
        },
      ],
    };
    assert.strictEqual(
      normalizeCopilotToolSchema(allOfPrefixItemsRefBailout),
      allOfPrefixItemsRefBailout,
    );

    // Nested `oneOf` + sibling `type` alone is accepted by Gemini and stays
    // untouched (avoiding semantic corruption on e.g. array enum `oneOf`),
    // while `oneOf` + `properties` / `required` is normalized.
    const oneOfTypeOnly = {
      type: "object",
      properties: {
        arr: {
          type: "array",
          items: { type: "integer" },
          oneOf: [{ enum: [[1]] }, { enum: [[2]] }],
        },
        str: {
          type: "string",
          oneOf: [{ enum: ["a"] }, { enum: ["b"] }],
        },
      },
    };
    assert.strictEqual(
      normalizeCopilotToolSchema(oneOfTypeOnly),
      oneOfTypeOnly,
    );

    const requiredOnlyBranches = {
      type: "object",
      properties: {
        a: { type: "string" },
        b: { type: "string" },
      },
      oneOf: [{ required: ["a"] }, { required: ["b"] }],
    };
    assert.deepStrictEqual(normalizeCopilotToolSchema(requiredOnlyBranches), {
      type: "object",
      properties: {
        a: { type: "string" },
        b: { type: "string" },
      },
      allOf: [{ oneOf: [{ required: ["a"] }, { required: ["b"] }] }],
    });

    // Path B bails out cleanly when a local `$ref` targets a union branch so
    // aliases do not inherit the parent's `type` / `required`.
    const pathBRefTargeted = {
      type: "object",
      properties: {
        first: {
          type: "object",
          required: ["id"],
          anyOf: [
            { properties: { id: { type: "string" }, a: { type: "string" } } },
            { properties: { id: { type: "string" }, b: { type: "string" } } },
          ],
        },
        alias: { $ref: "#/properties/first/anyOf/0" },
      },
    };
    assert.strictEqual(
      normalizeCopilotToolSchema(pathBRefTargeted),
      pathBRefTargeted,
    );

    // Path B skips attaching object `required` onto non-object branches,
    // routes branches omitting a parent `required` key through Path A, and
    // preserves `nullable: true` on untyped parents.
    const polymorphicUnion = {
      type: "object",
      properties: {
        objOrString: {
          type: ["object", "string"],
          required: ["id"],
          anyOf: [
            { type: "object", properties: { id: { type: "string" } } },
            { type: "string" },
          ],
        },
        missingRequiredBranch: {
          type: "object",
          required: ["id"],
          anyOf: [
            { type: "object", properties: { a: { type: "string" } } },
            { type: "object", properties: { id: { type: "string" } } },
          ],
        },
        objectBranchWithoutProps: {
          type: "object",
          required: ["id"],
          anyOf: [
            { type: "object" },
            { type: "object", properties: { id: { type: "string" } } },
          ],
        },
        untypedNullableParent: {
          nullable: true,
          required: ["id"],
          anyOf: [{ type: "object", properties: { id: { type: "string" } } }],
        },
        untypedNullableBranch: {
          type: "object",
          anyOf: [{ nullable: true }],
        },
      },
    };
    assert.deepStrictEqual(normalizeCopilotToolSchema(polymorphicUnion), {
      type: "object",
      properties: {
        objOrString: {
          anyOf: [
            {
              type: "object",
              properties: { id: { type: "string" } },
              required: ["id"],
            },
            { type: "string" },
          ],
        },
        missingRequiredBranch: {
          type: "object",
          allOf: [
            { required: ["id"] },
            {
              anyOf: [
                { type: "object", properties: { a: { type: "string" } } },
                { type: "object", properties: { id: { type: "string" } } },
              ],
            },
          ],
        },
        objectBranchWithoutProps: {
          type: "object",
          allOf: [
            { required: ["id"] },
            {
              anyOf: [
                { type: "object" },
                { type: "object", properties: { id: { type: "string" } } },
              ],
            },
          ],
        },
        untypedNullableParent: {
          nullable: true,
          anyOf: [
            {
              type: "object",
              properties: { id: { type: "string" } },
              required: ["id"],
            },
          ],
        },
        untypedNullableBranch: {
          anyOf: [{ type: "object" }],
        },
      },
    });

    // Array-level `enum` does not inject sibling `enum` into `$ref`/union/
    // object `items` or `$ref`-targeted `items`, and OpenAPI `nullable: true`
    // with `enum: [null]` narrows cleanly to `{ type: "null" }` unless another
    // schema references `items`.
    const arrayEnumGuards = {
      type: "object",
      $defs: {
        Severity: { type: "string", enum: ["low", "high"] },
      },
      properties: {
        refItems: {
          type: "array",
          enum: ["low", "high"],
          items: { $ref: "#/$defs/Severity" },
        },
        propsItems: {
          type: "array",
          enum: ["a"],
          items: { properties: { x: { type: "string" } } },
        },
        openApiNullableNullOnly: {
          type: "array",
          nullable: true,
          enum: [null],
          items: { type: "integer" },
        },
        referencedNullOnly: {
          type: ["array", "null"],
          enum: [null],
          items: { type: "integer" },
        },
        referencedNullOnlyAlias: {
          $ref: "#/properties/referencedNullOnly/items",
        },
        referencedScalarEnum: {
          type: "array",
          enum: [1, 2],
          items: { type: "integer" },
        },
        referencedScalarEnumAlias: {
          $ref: "#/properties/referencedScalarEnum/items",
        },
      },
    };
    const normalizedGuards = normalizeCopilotToolSchema(arrayEnumGuards);
    assert.deepStrictEqual(normalizedGuards, {
      type: "object",
      $defs: arrayEnumGuards.$defs,
      properties: {
        refItems: {
          type: "array",
          items: { $ref: "#/$defs/Severity" },
        },
        propsItems: {
          type: "array",
          items: { properties: { x: { type: "string" } } },
        },
        openApiNullableNullOnly: {
          type: "null",
        },
        referencedNullOnly: {
          type: ["array", "null"],
          items: { type: "integer" },
        },
        referencedNullOnlyAlias: {
          $ref: "#/properties/referencedNullOnly/items",
        },
        referencedScalarEnum: {
          type: "array",
          items: { type: "integer" },
        },
        referencedScalarEnumAlias: {
          $ref: "#/properties/referencedScalarEnum/items",
        },
      },
    });

    // Normalization is idempotent and preserves own `__proto__` property keys.
    assert.strictEqual(
      normalizeCopilotToolSchema(normalizedGuards),
      normalizedGuards,
    );
    const protoSchema = JSON.parse(
      '{"type":"object","properties":{"__proto__":{"type":"string"},"flag":true}}',
    ) as Record<string, unknown>;
    const normalizedProto = normalizeCopilotToolSchema(protoSchema) as {
      properties: Record<string, unknown>;
    };
    assert.ok(Object.hasOwn(normalizedProto.properties, "__proto__"));
    assert.deepStrictEqual(normalizedProto.properties.flag, {});
    assert.strictEqual(
      Object.getPrototypeOf(normalizedProto.properties),
      Object.prototype,
    );
  });

  test("normalizes Copilot Gemini tools even when maxInputTokens is 0", () => {
    const zeroBudgetGemini: vscode.LanguageModelChat = {
      ...createMockModel("gemini-4-neon", "Gemini 4 Neon", "gemini-4-neon"),
      maxInputTokens: 0,
    };

    const rawTools: vscode.LanguageModelChatTool[] = [
      {
        name: "etw_add",
        description: "ETW",
        inputSchema: { type: "object", properties: { value: true } },
      },
    ];
    const configured = withCopilotConfiguration(zeroBudgetGemini, {
      tools: rawTools,
    }) as vscode.LanguageModelChatRequestOptions & {
      configuration?: unknown;
    };
    assert.strictEqual(configured.configuration, undefined);
    assert.deepStrictEqual(configured.tools?.[0].inputSchema, {
      type: "object",
      properties: { value: {} },
    });

    // Clean schemas still return the exact options reference when budget <= 0.
    const cleanOptions: vscode.LanguageModelChatRequestOptions = {
      tools: [
        {
          name: "clean",
          description: "Clean",
          inputSchema: {
            type: "object",
            properties: { x: { type: "string" } },
          },
        },
      ],
    };
    assert.strictEqual(
      withCopilotConfiguration(zeroBudgetGemini, cleanOptions),
      cleanOptions,
    );
  });
});
