import {
  ModelCapabilities,
  ModelInfo,
} from "@anthropic-ai/sdk/resources/models";
import * as vscode from "vscode";

export interface AnthropicModelsResponse {
  data: ModelInfo[];
  first_id: string | null;
  has_more: boolean;
  last_id: string | null;
}

const UNKNOWN_MODEL_CREATED_AT = "1970-01-01T00:00:00Z";
const supported = { supported: true };
const unsupported = { supported: false };

interface VSCodeModelCapabilities {
  supportsImageToText?: boolean;
  supportsToolCalling?: boolean;
}

function getCapabilities(
  model: vscode.LanguageModelChat,
): VSCodeModelCapabilities {
  return (
    (model as { capabilities?: VSCodeModelCapabilities }).capabilities ?? {}
  );
}

function convertVSCodeCapabilitiesToAnthropic(
  model: vscode.LanguageModelChat,
): ModelCapabilities {
  const capabilities = getCapabilities(model);
  const supportsImageInput = capabilities.supportsImageToText === true;
  const supportsToolCalling = capabilities.supportsToolCalling === true;

  return {
    batch: unsupported,
    citations: unsupported,
    code_execution: unsupported,
    context_management: {
      clear_thinking_20251015: unsupported,
      clear_tool_uses_20250919: unsupported,
      compact_20260112: unsupported,
      supported: false,
    },
    effort: {
      high: unsupported,
      low: unsupported,
      max: unsupported,
      medium: unsupported,
      supported: false,
      xhigh: unsupported,
    },
    image_input: supportsImageInput ? supported : unsupported,
    pdf_input: unsupported,
    server_tools: {
      code_execution: unsupported,
      supported: false,
      web_search: unsupported,
    },
    structured_outputs: supportsToolCalling ? supported : unsupported,
    thinking: {
      supported: false,
      types: {
        adaptive: unsupported,
        between_tools: unsupported,
        disabled: supported,
        enabled: unsupported,
      },
    },
  };
}

export function convertVSCodeModelToAnthropicModel(
  model: vscode.LanguageModelChat,
): ModelInfo {
  return {
    id: model.id,
    capabilities: convertVSCodeCapabilitiesToAnthropic(model),
    created_at: UNKNOWN_MODEL_CREATED_AT,
    deprecated_at: null,
    display_name: model.name,
    lifecycle: "active",
    line: null,
    max_input_tokens: model.maxInputTokens,
    max_tokens: null,
    retires_at: null,
    type: "model",
  };
}

export function createAnthropicModelsResponse(
  models: vscode.LanguageModelChat[],
): AnthropicModelsResponse {
  const data = models.map(convertVSCodeModelToAnthropicModel);

  return {
    data,
    first_id: data[0]?.id ?? null,
    has_more: false,
    last_id: data.at(-1)?.id ?? null,
  };
}

export function findAnthropicModelById(
  models: vscode.LanguageModelChat[],
  modelId: string,
): ModelInfo | null {
  const model = models.find((m) => m.id === modelId);
  return model ? convertVSCodeModelToAnthropicModel(model) : null;
}
