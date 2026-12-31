import * as vscode from "vscode";

import { readConfiguration } from "./config";
import {
  normalizeCopilotToolSchema,
  normalizeToolsForCopilotModel,
} from "./copilotToolSchema";
import { logger } from "./logger";

export { normalizeCopilotToolSchema };

const SUPPORTED_VENDOR = "copilot";
const warnedUnavailableFallbackModelIds = new Set<string>();

async function selectSupportedModels(): Promise<vscode.LanguageModelChat[]> {
  const allModels = await vscode.lm.selectChatModels();
  const supported = allModels.filter((m) => m.vendor === SUPPORTED_VENDOR);

  const col = (s: string, w: number) =>
    s.length > w ? s.slice(0, w - 3) + "..." : s.padEnd(w);
  const colW = { proxy: 6, name: 36, id: 28, vendor: 15, tokens: 15 };
  const header = `  ${col("Proxy", colW.proxy)} ${col("Name", colW.name)} ${col("ID", colW.id)} ${col("Vendor", colW.vendor)} ${col("MaxInputTokens", colW.tokens)}`;
  const divider = `  ${"-".repeat(colW.proxy)} ${"-".repeat(colW.name)} ${"-".repeat(colW.id)} ${"-".repeat(colW.vendor)} ${"-".repeat(colW.tokens)}`;
  const rows = allModels.map((m) => {
    const eligible = m.vendor === SUPPORTED_VENDOR;
    return `  ${col(`[${eligible ? "x" : " "}]`, colW.proxy)} ${col(m.name, colW.name)} ${col(m.id, colW.id)} ${col(m.vendor, colW.vendor)} ${m.maxInputTokens}`;
  });
  logger.info(
    `Available models (${allModels.length} total, ${supported.length} proxy-eligible):\n` +
      [header, divider, ...rows].join("\n"),
  );

  return supported;
}

interface ChatModelsInitializationResult {
  models: vscode.LanguageModelChat[];
  error?: Error;
}

class ChatModelsCache {
  private static instance: ChatModelsCache;
  private cachedModels: vscode.LanguageModelChat[] = [];
  private initializationPromise: Promise<ChatModelsInitializationResult> | null =
    null;
  private initializationRunId = 0;

  private constructor() {}

  static getInstance(): ChatModelsCache {
    if (!ChatModelsCache.instance) {
      ChatModelsCache.instance = new ChatModelsCache();
    }
    return ChatModelsCache.instance;
  }

  private startInitialization(): Promise<ChatModelsInitializationResult> {
    if (this.cachedModels.length > 0) {
      return Promise.resolve({ models: this.cachedModels });
    }

    if (this.initializationPromise) {
      return this.initializationPromise;
    }

    const runId = ++this.initializationRunId;
    const runPromise = (async (): Promise<ChatModelsInitializationResult> => {
      try {
        logger.info("Initializing chat models cache...");
        const models = await selectSupportedModels();
        if (this.initializationRunId === runId) {
          this.cachedModels = models;
        }
        return { models };
      } catch (error) {
        const initError =
          error instanceof Error
            ? error
            : new Error("Failed to discover Copilot models", { cause: error });
        logger.error("Failed to initialize chat models cache:", error);
        if (this.initializationRunId === runId) {
          this.cachedModels = [];
        }
        return { models: [], error: initError };
      } finally {
        if (this.initializationRunId === runId) {
          this.initializationPromise = null;
        }
      }
    })();

    this.initializationPromise = runPromise;
    return runPromise;
  }

  async initialize(): Promise<void> {
    await this.startInitialization();
  }

  async getChatModels(
    options: { throwOnError?: boolean } = {},
  ): Promise<vscode.LanguageModelChat[]> {
    const { models, error } = await this.startInitialization();
    if (options.throwOnError && error) {
      throw error;
    }
    return models;
  }

  async refresh(): Promise<void> {
    this.invalidate();
    await this.initialize();
  }

  /**
   * Drops cached model handles so the next lookup re-queries VS Code. Each
   * handle captures the internal model ID that existed at discovery time; if
   * VS Code later re-registers the model under another ID, the old handle
   * fails with "Chat provider ... is not registered".
   */
  invalidate(): void {
    this.initializationRunId++;
    this.cachedModels = [];
    this.initializationPromise = null;
  }

  /**
   * Per the `selectChatModels` contract, handles must be re-queried after
   * `onDidChangeChatModels`. Only invalidate here: enumerating inside the
   * listener could feed back into further change events.
   */
  watchModelChanges(): vscode.Disposable {
    return vscode.lm.onDidChangeChatModels(() => {
      logger.info("VS Code chat models changed; dropping cached model handles");
      this.invalidate();
    });
  }

  getCachedModels(): vscode.LanguageModelChat[] {
    return this.cachedModels;
  }
}

export const chatModelsCache = ChatModelsCache.getInstance();

const chatModelToQuickPickItem = (model: vscode.LanguageModelChat) => ({
  label: model.name,
  description: `${model.vendor} - ${model.id}`,
  modelId: model.id,
  maxInputTokens: model.maxInputTokens,
});

const MAI_FAMILY_OR_ID_PATTERN = /^(?:.*[-_/])?mai(?:$|[-_/])/i;

const MODEL_FAMILIES = [
  {
    id: "claude",
    label: "Claude",
    matches: (model: vscode.LanguageModelChat) =>
      model.family.toLowerCase().includes("claude"),
  },
  {
    id: "openai",
    label: "OpenAI",
    matches: (model: vscode.LanguageModelChat) =>
      model.family.toLowerCase().includes("gpt"),
  },
  {
    id: "gemini",
    label: "Gemini",
    matches: (model: vscode.LanguageModelChat) =>
      model.family.toLowerCase().includes("gemini"),
  },
  {
    id: "grok",
    label: "Grok",
    matches: (model: vscode.LanguageModelChat) =>
      model.family.toLowerCase().includes("grok"),
  },
  {
    id: "mai",
    label: "MAI",
    // Copilot currently reports prompt-slot family names (e.g. vscModelF) on mai-* IDs.
    matches: (model: vscode.LanguageModelChat) =>
      MAI_FAMILY_OR_ID_PATTERN.test(model.family) ||
      MAI_FAMILY_OR_ID_PATTERN.test(model.id),
  },
  {
    id: "other",
    label: "Other",
    matches: () => true,
  },
] as const;

export type ModelFamily = (typeof MODEL_FAMILIES)[number]["id"];
type PriorityModelFamily = Exclude<ModelFamily, "other">;

export interface GetChatModelsOptions {
  recommendedModelId?: string;
  priorityFamily?: PriorityModelFamily;
}

function getFamilyOrder(
  priorityFamily?: PriorityModelFamily,
): (typeof MODEL_FAMILIES)[number][] {
  if (!priorityFamily) {
    return [...MODEL_FAMILIES];
  }

  const prioritized = MODEL_FAMILIES.find(
    (entry) => entry.id === priorityFamily,
  );
  if (!prioritized) {
    return [...MODEL_FAMILIES];
  }

  // Move priority family to front, but keep "other" always at the end
  return [
    prioritized,
    ...MODEL_FAMILIES.filter(
      (entry) => entry.id !== priorityFamily && entry.id !== "other",
    ),
    MODEL_FAMILIES[MODEL_FAMILIES.length - 1],
  ];
}

export const getChatModelsQuickPickItems = async (
  options?: GetChatModelsOptions,
) => {
  // Get available models from cache first, fallback to direct API call
  const allModels = await chatModelsCache.getChatModels();
  if (allModels.length === 0) {
    return [];
  }

  const modelGroups = Object.fromEntries(
    MODEL_FAMILIES.map((entry) => [entry.id, [] as vscode.LanguageModelChat[]]),
  ) as Record<ModelFamily, vscode.LanguageModelChat[]>;
  let recommendedModel: vscode.LanguageModelChat | null = null;

  // Categorize models into families
  for (const m of allModels) {
    if (options?.recommendedModelId && m.id === options.recommendedModelId) {
      recommendedModel = m;
      continue;
    }

    // Copilot reports the routed model's family on "auto", so match by ID instead.
    const matchedFamily =
      (m.id !== "auto" && MODEL_FAMILIES.find((entry) => entry.matches(m))) ||
      MODEL_FAMILIES[MODEL_FAMILIES.length - 1];
    modelGroups[matchedFamily.id].push(m);
  }

  const modelOptions = [];

  // Add recommended model at the top if found
  if (recommendedModel) {
    modelOptions.push(
      {
        kind: vscode.QuickPickItemKind.Separator,
        label: "Recommended",
        modelId: "",
        maxInputTokens: 0,
      },
      {
        ...chatModelToQuickPickItem(recommendedModel),
        label: `${recommendedModel.name}`,
      },
    );
  }

  // Add model families in order based on priority
  const familyOrder = getFamilyOrder(options?.priorityFamily);

  for (const family of familyOrder) {
    const models = modelGroups[family.id];
    if (models.length > 0) {
      models.sort((a, b) =>
        b.name.localeCompare(a.name, undefined, { numeric: true }),
      );
      modelOptions.push(
        {
          kind: vscode.QuickPickItemKind.Separator,
          label: family.label,
          modelId: "",
          maxInputTokens: 0,
        },
        ...models.map(chatModelToQuickPickItem),
      );
    }
  }

  return modelOptions;
};

export type CopilotReasoningEffort =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | (string & {});

export interface CopilotModelConfiguration {
  /** Prompt/input token budget used by Copilot for this request. */
  contextSize?: number;
  /** Thinking/reasoning effort level, validated by Copilot against the selected model. */
  reasoningEffort?: CopilotReasoningEffort;
  [key: string]: unknown;
}

interface ChatRequestOptionsWithConfig
  extends vscode.LanguageModelChatRequestOptions {
  configuration?: CopilotModelConfiguration;
}

export function getCopilotModelConfiguration({
  reasoningEffort,
}: {
  reasoningEffort?: unknown;
}): CopilotModelConfiguration {
  const configuration: CopilotModelConfiguration = {};
  if (typeof reasoningEffort === "string" && reasoningEffort.trim()) {
    configuration.reasoningEffort = reasoningEffort.trim();
  }
  return configuration;
}

/**
 * Copilot derives the upstream `prompt_cache_key` from
 * `modelOptions._conversationId`; without it, requests from the same client
 * session are not routed to a shared prompt cache.
 */
export function withCopilotConversationId(
  modelOptions: Record<string, unknown>,
  promptCacheKey: unknown,
): Record<string, unknown> {
  // The key is an opaque client identifier, so forward it verbatim.
  if (typeof promptCacheKey === "string" && promptCacheKey.trim()) {
    modelOptions._conversationId = promptCacheKey;
  }
  return modelOptions;
}

/**
 * VS Code stores provider-specific model configuration separately from public
 * `modelOptions`. Copilot reads this bag for settings like context size and
 * reasoning effort.
 */
export function withCopilotConfiguration(
  client: vscode.LanguageModelChat,
  options: vscode.LanguageModelChatRequestOptions,
  configuration: CopilotModelConfiguration = {},
): vscode.LanguageModelChatRequestOptions {
  if (client.vendor !== SUPPORTED_VENDOR) {
    return options;
  }

  const normalizedTools = normalizeToolsForCopilotModel(
    client,
    options.tools,
    SUPPORTED_VENDOR,
  );

  if (client.maxInputTokens <= 0) {
    return normalizedTools !== options.tools
      ? { ...options, tools: normalizedTools }
      : options;
  }

  // Copilot treats contextSize as the prompt/input budget; response tokens stay
  // controlled separately by max_tokens/max_output_tokens in modelOptions.
  const contextSize = client.maxInputTokens;
  const normalizedEffort = normalizeCopilotReasoningEffort(
    client,
    configuration.reasoningEffort,
  );
  const copilotConfiguration: CopilotModelConfiguration = {
    ...configuration,
    ...(normalizedEffort !== undefined
      ? { reasoningEffort: normalizedEffort }
      : {}),
    contextSize,
  };

  logger.debug(
    `Setting Copilot configuration for ${client.id}: contextSize=${copilotConfiguration.contextSize}, reasoningEffort=${copilotConfiguration.reasoningEffort ?? "default"}`,
  );

  return {
    ...options,
    ...(normalizedTools !== options.tools ? { tools: normalizedTools } : {}),
    configuration: copilotConfiguration,
  } as ChatRequestOptionsWithConfig;
}

const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * Reasoning effort levels Copilot accepts per Gemini model family, matching
 * Google's thinking-level table. Copilot drops an unsupported level instead
 * of clamping it, which falls back to the model default (often below what was
 * asked), and the VS Code LM API does not expose the declared levels. Checked
 * order matters: the first matching prefix wins.
 */
const GEMINI_EFFORT_LEVELS: [prefix: string, levels: string[]][] = [
  ["gemini-4-neon", ["low", "medium", "high", "xhigh"]],
  ["gemini-4-hydrogen", ["low", "medium", "high", "xhigh"]],
  ["gemini-4", ["low", "medium", "high"]],
  ["gemini-3.8-flash", ["low", "medium", "high"]],
  ["gemini-3.6-flash", ["minimal", "low", "medium", "high"]],
  ["gemini-3.1-pro", ["low", "medium", "high"]],
  ["gemini", ["low", "medium", "high"]],
];

/**
 * Moves a Gemini effort to the nearest level the model supports: down first,
 * so `xhigh` on a high-only model becomes `high`, then up for `minimal`.
 * Non-Gemini models are left for Copilot to validate.
 */
function normalizeCopilotReasoningEffort(
  client: vscode.LanguageModelChat,
  effort: CopilotReasoningEffort | undefined,
): CopilotReasoningEffort | undefined {
  if (!effort) {
    return effort;
  }
  const family = client.family.toLowerCase();
  const id = client.id.toLowerCase();
  const levels = GEMINI_EFFORT_LEVELS.find(
    ([prefix]) => family.startsWith(prefix) || id.startsWith(prefix),
  )?.[1];
  const requested = EFFORT_ORDER.indexOf(effort);
  if (!levels || requested < 0 || levels.includes(effort)) {
    return effort;
  }
  const below = EFFORT_ORDER.slice(0, requested)
    .reverse()
    .find((level) => levels.includes(level));
  return (
    below ??
    EFFORT_ORDER.slice(requested + 1).find((level) => levels.includes(level))
  );
}

/**
 * Calculate Jaccard similarity between two strings based on character bigrams
 */
export function jaccardSimilarity(str1: string, str2: string): number {
  const getBigrams = (str: string): Set<string> => {
    const bigrams = new Set<string>();
    const normalized = str.toLowerCase().replace(/[^a-z0-9]/g, "");
    for (let i = 0; i < normalized.length - 1; i++) {
      bigrams.add(normalized.substring(i, i + 2));
    }
    return bigrams;
  };

  const bigrams1 = getBigrams(str1);
  const bigrams2 = getBigrams(str2);

  if (bigrams1.size === 0 && bigrams2.size === 0) {
    return 1;
  }

  let intersection = 0;
  for (const bigram of bigrams1) {
    if (bigrams2.has(bigram)) {
      intersection++;
    }
  }

  const union = bigrams1.size + bigrams2.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Find the best matching model using Jaccard similarity
 */
function findBestMatch(
  modelId: string,
  models: vscode.LanguageModelChat[],
): vscode.LanguageModelChat | null {
  if (models.length === 0) {
    return null;
  }

  let bestMatch: vscode.LanguageModelChat | null = null;
  let bestScore = 0;

  for (const model of models) {
    const score = jaccardSimilarity(modelId, model.id);
    if (score > bestScore) {
      bestScore = score;
      bestMatch = model;
    }
  }

  // Only accept matches with a reasonable similarity threshold
  if (bestScore >= 0.3 && bestMatch) {
    logger.info(
      `Fuzzy matched model "${modelId}" to "${bestMatch.id}" (similarity: ${bestScore.toFixed(2)})`,
    );
    return bestMatch;
  }

  return null;
}

/**
 * Get chat model client with integrated model mapping logic
 *
 * This function handles:
 * 1. Exact match lookup
 * 2. Fuzzy matching using Jaccard similarity
 * 3. Configured fallback model
 * 4. Fallback to "auto" or first available model
 *
 * Note: We don't refresh the cache if a model isn't found because vscode.lm.selectChatModels()
 * doesn't update dynamically when network state changes - the VS Code API returns the same
 * cached results regardless of VPN/network changes during the session.
 */
/**
 * Whether `sendRequest` failed because the handle points at a model ID VS Code
 * no longer knows, rather than because of auth, quota, or the network.
 *
 * Both checks mirror upstream VS Code: the extension host throws
 * `LanguageModelError.NotFound` when its own entry is gone, while the main
 * thread throws a plain `Error` when only its model cache dropped the ID
 * (`languageModels.ts` `sendChatRequest`). The second case is what stale
 * handles hit after Copilot re-registers models during startup.
 */
export function isStaleModelHandleError(error: unknown): boolean {
  if (error instanceof vscode.LanguageModelError) {
    return error.code === vscode.LanguageModelError.NotFound.name;
  }
  return (
    error instanceof Error &&
    /^Chat provider for model .+ is not registered\.?$/.test(error.message)
  );
}

export const getChatModelClient = async (modelId: string) => {
  const models = await chatModelsCache.getChatModels();

  let client = models.find((model) => model.id === modelId);
  if (client) {
    return { client };
  }

  const fuzzyMatch = findBestMatch(modelId, models);
  if (fuzzyMatch) {
    return { client: fuzzyMatch };
  }

  const fallbackModelId = readConfiguration().fallbackModelId.trim();
  if (fallbackModelId) {
    client = models.find((model) => model.id === fallbackModelId);
    if (client) {
      warnedUnavailableFallbackModelIds.delete(fallbackModelId);
      logger.info(
        `Model "${modelId}" not found, using configured fallback model: ${client.id}`,
      );
      return { client };
    }
    if (!warnedUnavailableFallbackModelIds.has(fallbackModelId)) {
      warnedUnavailableFallbackModelIds.add(fallbackModelId);
      logger.warn(
        `Configured fallback model "${fallbackModelId}" is unavailable; continuing with automatic fallback`,
      );
    }
  }

  const autoModel = models.find((model) => model.id === "auto");
  if (autoModel) {
    logger.info(`Model "${modelId}" not found, using auto model`);
    return { client: autoModel };
  }

  if (models.length > 0) {
    const fallback = models[0];
    logger.info(
      `Model "${modelId}" not found, using first available model: ${fallback.id}`,
    );
    return { client: fallback };
  }

  // No models available at all
  logger.error(`No VS Code LM model available for model ID: ${modelId}`);
  return {
    error: {
      error: {
        message: `Model '${modelId}' not found and no fallback models available. Use /api/v1/lm/chatModels to list available models.`,
        type: "invalid_request_error",
      },
    },
  };
};
