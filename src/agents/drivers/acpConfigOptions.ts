import type { SessionConfig, SessionConfigOption } from "../types";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export interface ParsedAcpConfigOption {
  id: string;
  category?: string;
  currentValue?: string;
  options: SessionConfigOption[];
}

export interface ParsedAcpSessionConfigState {
  models: SessionConfigOption[];
  efforts: SessionConfigOption[];
  permissionModes: SessionConfigOption[];
  current: SessionConfig;
  /** Exact ACP `configId` names advertised for each dimension. */
  configIds: {
    model?: string;
    effort?: string;
    permissionMode?: string;
  };
}

export function formatEffortLabel(effort: string): string {
  switch (effort.toLowerCase()) {
    case "none":
      return "None";
    case "minimal":
      return "Minimal";
    case "low":
      return "Low";
    case "medium":
      return "Medium";
    case "high":
      return "High";
    case "xhigh":
      return "XHigh";
    case "max":
      return "Max";
    case "ultra":
      return "Ultra";
    default: {
      const trimmed = effort.trim();
      if (!trimmed) {
        return effort;
      }
      return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
    }
  }
}

const PRICING_SEGMENT_PATTERN =
  /(?:\$\s*\d|\bper\s+m?tok\b|\b(?:very\s+high|high|medium|low|free)\s+cost\b|^\d+(?:\.\d+)?x$|\b\d+(?:\.\d+)?x\s*(?:cost|multiplier|premium)\b)/i;

const INLINE_PRICING_PARENS_PATTERN =
  /\s*\([^)]*(?:\$\s*\d|\bper\s+m?tok\b|\b(?:very\s+high|high|medium|low|free)\s+cost\b|\b\d+(?:\.\d+)?x\s*(?:cost|multiplier|premium)?\b)[^)]*\)/gi;

/**
 * Strips pricing / cost-tier segments from CLI-supplied model descriptions
 * (e.g. Claude's `"· $4/$20 per Mtok"` or Copilot's `"· Medium cost"`) because
 * billing depends on whether the user routes through a proxy or native endpoint.
 */
export function stripModelPricingText(
  description?: string,
): string | undefined {
  if (!description) {
    return undefined;
  }
  const parts = description
    .split(/\s*[·•|]\s*/)
    .map((p) => p.replace(INLINE_PRICING_PARENS_PATTERN, "").trim())
    .filter((p) => p.length > 0 && !PRICING_SEGMENT_PATTERN.test(p));
  const cleaned = parts.join(" · ").trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function parseOptionArray(
  rawOptions: unknown,
  stripPricing = false,
): SessionConfigOption[] {
  if (!Array.isArray(rawOptions)) {
    return [];
  }
  const out: SessionConfigOption[] = [];
  const seen = new Set<string>();
  for (const entry of rawOptions) {
    const rec = asRecord(entry);
    if (!rec) {
      continue;
    }
    const value =
      asString(rec.value) ?? asString(rec.id) ?? asString(rec.modelId);
    if (!value || seen.has(value)) {
      continue;
    }
    seen.add(value);
    const label = asString(rec.name) ?? value;
    const rawDescription = asString(rec.description);
    const description = stripPricing
      ? stripModelPricingText(rawDescription)
      : rawDescription;
    out.push({
      value,
      label,
      ...(description ? { description } : {}),
    });
  }
  return out;
}

/**
 * Parses an ACP `configOptions` array (from `session/load`,
 * `session/set_config_option`, or `config_option_update` notifications) into
 * Podium's normalized model / effort / permissionMode selectors.
 */
export function parseAcpConfigOptionsList(
  rawList: unknown,
  options: {
    permissionConfigId?: string;
    markDangerousValues?: ReadonlySet<string>;
  } = {},
): ParsedAcpSessionConfigState {
  const result: ParsedAcpSessionConfigState = {
    models: [],
    efforts: [],
    permissionModes: [],
    current: {},
    configIds: {},
  };
  if (!Array.isArray(rawList)) {
    return result;
  }

  for (const item of rawList) {
    const rec = asRecord(item);
    if (!rec) {
      continue;
    }
    const id = asString(rec.id);
    if (!id) {
      continue;
    }
    const category = asString(rec.category);
    const currentValue = asString(rec.currentValue);
    const isModelOption = id === "model" || category === "model";
    const parsedOptions = parseOptionArray(rec.options, isModelOption);

    if (isModelOption) {
      result.configIds.model = id;
      result.models = parsedOptions;
      if (currentValue) {
        result.current.model = currentValue;
      }
      continue;
    }

    if (
      id === "reasoning_effort" ||
      id === "thought_level" ||
      category === "thought_level"
    ) {
      result.configIds.effort = id;
      result.efforts = parsedOptions.map((opt) => ({
        ...opt,
        label: formatEffortLabel(opt.label || opt.value),
      }));
      if (currentValue) {
        result.current.effort = currentValue;
      }
      continue;
    }

    if (
      (options.permissionConfigId && id === options.permissionConfigId) ||
      (!options.permissionConfigId &&
        (id === "allow_all" ||
          id === "mode" ||
          category === "permissions" ||
          category === "mode"))
    ) {
      result.configIds.permissionMode = id;
      result.permissionModes = parsedOptions.map((opt) => ({
        ...opt,
        ...(options.markDangerousValues?.has(opt.value)
          ? { dangerous: true }
          : {}),
      }));
      if (currentValue) {
        result.current.permissionMode = currentValue;
      }
    }
  }

  return result;
}

/**
 * Parses an ACP `session/load` result object, supporting both the modern
 * `configOptions` array and legacy `models` / `modes` fallback fields.
 */
export function parseAcpLoadConfigState(
  loadResult: Record<string, unknown>,
  options: {
    permissionConfigId?: string;
    markDangerousValues?: ReadonlySet<string>;
  } = {},
): ParsedAcpSessionConfigState {
  const state = parseAcpConfigOptionsList(loadResult.configOptions, options);

  if (state.models.length === 0) {
    const modelsObj = asRecord(loadResult.models);
    if (modelsObj) {
      state.models = parseOptionArray(modelsObj.availableModels, true);
      const currentModelId = asString(modelsObj.currentModelId);
      if (currentModelId && !state.current.model) {
        state.current.model = currentModelId;
      }
    }
  }

  if (
    state.permissionModes.length === 0 &&
    (!options.permissionConfigId || options.permissionConfigId === "mode")
  ) {
    const modesObj = asRecord(loadResult.modes);
    if (modesObj) {
      state.permissionModes = parseOptionArray(modesObj.availableModes).map(
        (opt) => ({
          ...opt,
          ...(options.markDangerousValues?.has(opt.value)
            ? { dangerous: true }
            : {}),
        }),
      );
      const currentModeId = asString(modesObj.currentModeId);
      if (currentModeId && !state.current.permissionMode) {
        state.current.permissionMode = currentModeId;
      }
    }
  }

  return state;
}

export function mergeConfigValues(
  base?: SessionConfig,
  override?: SessionConfig,
): SessionConfig | undefined {
  if (!base && !override) {
    return undefined;
  }
  const merged: SessionConfig = {
    ...(base?.model ? { model: base.model } : {}),
    ...(base?.effort ? { effort: base.effort } : {}),
    ...(base?.permissionMode ? { permissionMode: base.permissionMode } : {}),
    ...(override?.model ? { model: override.model } : {}),
    ...(override?.effort ? { effort: override.effort } : {}),
    ...(override?.permissionMode
      ? { permissionMode: override.permissionMode }
      : {}),
  };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/** Effort belongs to a model. A model-only edit lets the new model choose its default. */
export function applySessionSelection(
  base?: SessionConfig,
  ...selections: (SessionConfig | undefined)[]
): SessionConfig | undefined {
  let current = base;
  for (const selection of selections) {
    if (!selection) {
      continue;
    }
    if (selection.model && selection.model !== current?.model) {
      current = { permissionMode: current?.permissionMode };
    }
    current = mergeConfigValues(current, selection);
  }
  return current;
}

/** An idle child can forget its settings even when the transcript still shows them. */
export class IdleSessionConfigs {
  private readonly saved = new Map<
    string,
    { revision: string | number; config: SessionConfig }
  >();

  remember(
    id: string,
    revision: string | number | undefined,
    current: SessionConfig | undefined,
  ): void {
    if (!revision || !current) {
      return;
    }
    // Never infer permission to edit or bypass prompts from a previous process.
    const config = mergeConfigValues({
      model: current.model,
      effort: current.effort,
      permissionMode:
        current.permissionMode === "plan" || current.permissionMode === "off"
          ? current.permissionMode
          : undefined,
    });
    if (config) {
      this.saved.set(id, { revision, config });
    }
  }

  get(
    id: string,
    revision: string | number | undefined,
  ): SessionConfig | undefined {
    const saved = this.saved.get(id);
    if (!saved) {
      return;
    }
    if (saved.revision !== revision) {
      this.saved.delete(id);
      return;
    }
    return saved.config;
  }

  forget(id: string): void {
    this.saved.delete(id);
  }

  clear(): void {
    this.saved.clear();
  }
}
