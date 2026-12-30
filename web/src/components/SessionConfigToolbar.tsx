import {
  AlertTriangle,
  Check,
  ChevronDown,
  Cpu,
  Gauge,
  Loader2,
  Shield,
} from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import type {
  SessionConfig,
  SessionConfigOption,
  SessionConfigOptions,
  UnifiedSession,
  UpdateSessionConfigInput,
} from "../types";

export interface SessionConfigToolbarProps {
  session: UnifiedSession;
  options: SessionConfigOptions | null;
  loading?: boolean;
  disabled?: boolean;
  onUpdateConfig?: (patch: UpdateSessionConfigInput) => Promise<UnifiedSession>;
  onUpdatingChange?: (updating: boolean) => void;
  onError?: (message: string | null) => void;
}

type ConfigField = "model" | "effort" | "permissionMode";

export function formatEffortDisplay(effort: string): string {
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

export function formatPermissionModeDisplay(
  mode: string,
  options?: readonly SessionConfigOption[],
): { label: string; dangerous: boolean; description?: string } {
  const fallback = defaultPermissionModeMeta(mode);
  const matched = options?.find((o) => o.value === mode);
  if (matched) {
    return {
      label: matched.label,
      dangerous: matched.dangerous ?? fallback.dangerous,
      description: matched.description ?? fallback.description,
    };
  }
  return fallback;
}

function defaultPermissionModeMeta(mode: string): {
  label: string;
  dangerous: boolean;
  description?: string;
} {
  switch (mode) {
    case "read-only":
      return {
        label: "Read-only",
        dangerous: false,
        description:
          "Reads files only; asks before making edits or running commands.",
      };
    case "workspace-write":
      return {
        label: "Workspace Write",
        dangerous: false,
        description: "Edits files in the workspace; asks before risky actions.",
      };
    case "full-access":
      return {
        label: "Full Access",
        dangerous: true,
        description: "Skips all sandbox and approval prompts.",
      };
    case "default":
      return {
        label: "Default",
        dangerous: false,
        description: "Asks for approval before edits and commands.",
      };
    case "acceptEdits":
    case "accept-edits":
      return {
        label: "Accept Edits",
        dangerous: false,
        description: "Auto-approves file edits; asks before running commands.",
      };
    case "plan":
      return {
        label: "Plan",
        dangerous: false,
        description: "Plans changes before executing edits or commands.",
      };
    case "auto":
      return {
        label: "Auto",
        dangerous: false,
        description: "Automatically approves safe actions; asks when unsure.",
      };
    case "dontAsk":
      return {
        label: "Don't Ask",
        dangerous: false,
        description: "Denies unapproved tools instead of prompting.",
      };
    case "bypassPermissions":
      return {
        label: "Bypass Permissions",
        dangerous: true,
        description: "Skips all approval prompts.",
      };
    case "off":
      return {
        label: "Manual",
        dangerous: false,
        description: "Requires approval for tool, path, and URL requests.",
      };
    case "on":
      return {
        label: "Allow All",
        dangerous: true,
        description: "Skips all approval prompts.",
      };
    default:
      return { label: mode, dangerous: false };
  }
}

function resolveEffectiveConfig(
  session: UnifiedSession,
  options: SessionConfigOptions | null,
): SessionConfig {
  return {
    model: session.config?.model ?? options?.current?.model,
    effort: session.config?.effort ?? options?.current?.effort,
    permissionMode:
      session.config?.permissionMode ?? options?.current?.permissionMode,
  };
}

function ensureOptionPresent(
  list: readonly SessionConfigOption[],
  value: string | undefined,
  formatLabel?: (v: string) => string,
): SessionConfigOption[] {
  if (!value || list.some((opt) => opt.value === value)) {
    return list.slice();
  }
  return [
    {
      value,
      label: formatLabel ? formatLabel(value) : value,
    },
    ...list,
  ];
}

export interface ConfigMenuProps {
  fieldLabel: string;
  placeholder: string;
  value?: string;
  displayLabel?: string;
  title?: string;
  icon: ReactNode;
  options: readonly SessionConfigOption[];
  editable: boolean;
  open: boolean;
  saving: boolean;
  busyAny: boolean;
  dangerous?: boolean;
  align: "left" | "right";
  separateDangerous?: boolean;
  compactMenu?: boolean;
  onOpenChange: (nextOpen: boolean) => void;
  onSelect: (value: string) => void;
}

export function ConfigMenu({
  fieldLabel,
  placeholder,
  value,
  displayLabel,
  title,
  icon,
  options,
  editable,
  open,
  saving,
  busyAny,
  dangerous = false,
  align,
  separateDangerous = false,
  compactMenu = false,
  onOpenChange,
  onSelect,
}: ConfigMenuProps) {
  const baseId = useId();
  const listboxId = `${baseId}-listbox`;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const listboxRef = useRef<HTMLDivElement | null>(null);
  const optionRefs = useRef<Array<HTMLDivElement | null>>([]);
  const [activeIndex, setActiveIndex] = useState(0);

  const orderedOptions = useMemo(() => {
    if (!separateDangerous) {
      return options.slice();
    }
    const safe = options.filter((o) => !o.dangerous);
    const risky = options.filter((o) => o.dangerous);
    return [...safe, ...risky];
  }, [options, separateDangerous]);

  const firstDangerousIndex = useMemo(() => {
    if (!separateDangerous) {
      return -1;
    }
    const idx = orderedOptions.findIndex((o) => o.dangerous);
    return idx > 0 ? idx : -1;
  }, [orderedOptions, separateDangerous]);

  const selectedIndex = useMemo(
    () => orderedOptions.findIndex((o) => o.value === value),
    [orderedOptions, value],
  );

  // Sync active highlight to the selected option and focus listbox when opened.
  useEffect(() => {
    if (!open) {
      return;
    }
    const nextIdx = selectedIndex >= 0 ? selectedIndex : 0;
    setActiveIndex(nextIdx);
    const frame = window.requestAnimationFrame(() => {
      listboxRef.current?.focus({ preventScroll: true });
      optionRefs.current[nextIdx]?.scrollIntoView?.({ block: "nearest" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, selectedIndex]);

  useEffect(() => {
    if (!open) {
      return;
    }
    optionRefs.current[activeIndex]?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeIndex]);

  const closeAndFocusTrigger = useCallback(() => {
    onOpenChange(false);
    window.requestAnimationFrame(() => {
      triggerRef.current?.focus();
    });
  }, [onOpenChange]);

  const commitOption = useCallback(
    (opt: SessionConfigOption | undefined) => {
      if (!opt) {
        return;
      }
      onOpenChange(false);
      window.requestAnimationFrame(() => {
        triggerRef.current?.focus();
      });
      onSelect(opt.value);
    },
    [onOpenChange, onSelect],
  );

  const handleTriggerKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (saving || busyAny) {
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      onOpenChange(true);
    } else if (e.key === "Escape" && open) {
      e.preventDefault();
      onOpenChange(false);
    }
  };

  const handleListboxKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const count = orderedOptions.length;
    if (count === 0) {
      if (e.key === "Escape") {
        e.preventDefault();
        closeAndFocusTrigger();
      }
      return;
    }

    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % count);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((prev) => (prev - 1 + count) % count);
    } else if (e.key === "Home") {
      e.preventDefault();
      setActiveIndex(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setActiveIndex(count - 1);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      commitOption(orderedOptions[activeIndex]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      closeAndFocusTrigger();
    } else if (e.key === "Tab") {
      onOpenChange(false);
    } else if (
      e.key.length === 1 &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      /\S/.test(e.key)
    ) {
      const needle = e.key.toLowerCase();
      for (let offset = 1; offset <= count; offset++) {
        const idx = (activeIndex + offset) % count;
        if (orderedOptions[idx].label.toLowerCase().startsWith(needle)) {
          e.preventDefault();
          setActiveIndex(idx);
          break;
        }
      }
    }
  };

  const labelText = displayLabel || placeholder;

  if (!editable) {
    if (!displayLabel) {
      return null;
    }
    return (
      <span
        className="inline-flex h-7 min-w-0 max-w-[180px] cursor-default items-center gap-1 rounded-full px-1.5 text-xs font-normal text-slate-600 dark:text-slate-300"
        title={title ?? `${fieldLabel}: ${displayLabel}`}
      >
        <span
          className={
            dangerous
              ? "shrink-0 opacity-75"
              : "hidden shrink-0 opacity-75 @md:inline-flex"
          }
          aria-hidden="true"
        >
          {icon}
        </span>
        <span className="truncate">{displayLabel} </span>
      </span>
    );
  }

  const triggerColor =
    dangerous && !busyAny
      ? "text-amber-700 hover:text-amber-800 dark:text-amber-300 dark:hover:text-amber-200"
      : "text-slate-500 hover:text-slate-800 aria-expanded:text-slate-800 dark:text-slate-400 dark:hover:text-slate-100 dark:aria-expanded:text-slate-100";

  const alignClass = align === "right" ? "right-0" : "left-0";

  return (
    <div className="flex min-w-0 @xl:relative">
      <button
        ref={triggerRef}
        type="button"
        aria-label={fieldLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-busy={saving || undefined}
        title={title ?? fieldLabel}
        disabled={busyAny}
        onClick={() => onOpenChange(!open)}
        onKeyDown={handleTriggerKeyDown}
        className={`inline-flex h-8 max-w-[min(175px,100%)] items-center gap-1 rounded-full px-2 text-xs font-normal transition-colors hover:bg-slate-200/70 aria-expanded:bg-slate-200/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500 disabled:cursor-not-allowed disabled:opacity-60 @max-[340px]:px-1 dark:hover:bg-slate-800/80 dark:aria-expanded:bg-slate-800/80 dark:focus-visible:outline-indigo-400 ${triggerColor}`}
      >
        <span
          className={
            dangerous
              ? "inline-flex shrink-0"
              : "hidden shrink-0 opacity-70 @md:inline-flex"
          }
          aria-hidden="true"
        >
          {icon}
        </span>
        <span className="truncate">{labelText}</span>
        {saving ? (
          <Loader2
            className="h-3 w-3 shrink-0 animate-spin opacity-70"
            aria-hidden="true"
          />
        ) : (
          <ChevronDown
            className={`h-3 w-3 shrink-0 opacity-50 transition-transform duration-150 @max-[340px]:hidden ${
              open ? "rotate-180 opacity-80" : ""
            }`}
            aria-hidden="true"
          />
        )}
      </button>

      {open && (
        <div
          ref={listboxRef}
          id={listboxId}
          role="listbox"
          tabIndex={-1}
          aria-label={fieldLabel}
          aria-activedescendant={
            orderedOptions[activeIndex]
              ? `${baseId}-opt-${activeIndex}`
              : undefined
          }
          onKeyDown={handleListboxKeyDown}
          className={`podium-popover-enter absolute bottom-full ${alignClass} z-50 mb-1.5 w-max ${
            compactMenu ? "min-w-[140px]" : "min-w-[200px]"
          } max-w-[min(300px,100cqw)] max-h-[min(320px,50vh)] overflow-y-auto overscroll-contain rounded-xl border border-slate-200/85 bg-white/95 p-1 shadow-lg shadow-slate-900/10 backdrop-blur-xl outline-none dark:border-slate-700/75 dark:bg-slate-900/95 dark:shadow-black/40`}
        >
          {orderedOptions.map((opt, idx) => {
            const isSelected = opt.value === value;
            const isActive = idx === activeIndex;
            const isDangerous = Boolean(opt.dangerous);
            const description =
              opt.description ??
              (isDangerous ? "Skips all approval prompts." : undefined);

            return (
              <div key={opt.value}>
                {idx === firstDangerousIndex && (
                  <div
                    role="separator"
                    className="my-1 h-px bg-slate-200/80 dark:bg-slate-800"
                  />
                )}
                <div
                  ref={(el) => {
                    optionRefs.current[idx] = el;
                  }}
                  id={`${baseId}-opt-${idx}`}
                  role="option"
                  aria-selected={isSelected}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onMouseDown={(e) => {
                    // Keep pointerdown from blurring before click commits cleanly.
                    e.preventDefault();
                  }}
                  onClick={() => commitOption(opt)}
                  className={`flex cursor-pointer items-start gap-2 rounded-lg px-2.5 py-1.5 transition-colors [@media(pointer:coarse)]:py-2.5 ${
                    isActive
                      ? isDangerous
                        ? "bg-red-50 dark:bg-red-950/55"
                        : "bg-slate-100 dark:bg-slate-800/90"
                      : ""
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div
                      className={`flex items-center gap-1 text-[12.5px] leading-tight ${
                        compactMenu ? "font-normal" : "font-medium"
                      } ${
                        isDangerous
                          ? "text-red-700 dark:text-red-300"
                          : "text-slate-800 dark:text-slate-100"
                      }`}
                    >
                      {isDangerous && (
                        <AlertTriangle
                          className="h-3 w-3 shrink-0"
                          aria-hidden="true"
                        />
                      )}
                      <span className="truncate">{opt.label}</span>
                      {isDangerous && (
                        <span className="shrink-0 rounded bg-red-100/90 px-1 py-0.2 text-[10px] font-medium text-red-700 dark:bg-red-900/50 dark:text-red-300">
                          High risk
                        </span>
                      )}
                    </div>
                    {description && (
                      <div
                        className={`mt-0.5 text-[11px] leading-snug ${
                          isDangerous
                            ? "text-red-600/80 dark:text-red-300/75"
                            : "text-slate-500 dark:text-slate-400"
                        }`}
                      >
                        {description}
                      </div>
                    )}
                  </div>
                  <Check
                    aria-hidden="true"
                    className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${
                      isDangerous
                        ? "text-red-600 dark:text-red-400"
                        : "text-indigo-600 dark:text-indigo-400"
                    } ${isSelected ? "" : "invisible"}`}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function SessionConfigToolbar({
  session,
  options,
  loading = false,
  disabled = false,
  onUpdateConfig,
  onUpdatingChange,
  onError,
}: SessionConfigToolbarProps) {
  const [savingField, setSavingField] = useState<ConfigField | null>(null);
  const [openField, setOpenField] = useState<ConfigField | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const onUpdatingChangeRef = useRef(onUpdatingChange);
  onUpdatingChangeRef.current = onUpdatingChange;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      onUpdatingChangeRef.current?.(false);
    };
  }, []);

  const effective = resolveEffectiveConfig(session, options);
  const canEditAny =
    !disabled &&
    Boolean(onUpdateConfig) &&
    session.capabilities.configureSession;

  const modelOptions = ensureOptionPresent(
    options?.models ?? [],
    effective.model,
  );
  const selectedModelMeta = effective.model
    ? modelOptions.find((m) => m.value === effective.model)
    : undefined;

  const hasExplicitSupportedEfforts =
    selectedModelMeta?.supportedEfforts !== undefined;
  const baseEffortOptions: SessionConfigOption[] = (
    hasExplicitSupportedEfforts
      ? selectedModelMeta.supportedEfforts!.map((value) => ({
          value,
          label: formatEffortDisplay(value),
        }))
      : (options?.efforts ?? [])
  ).map((opt) => ({
    ...opt,
    label: formatEffortDisplay(opt.label || opt.value),
  }));
  const effortOptions =
    hasExplicitSupportedEfforts && baseEffortOptions.length === 0
      ? []
      : ensureOptionPresent(
          baseEffortOptions,
          effective.effort,
          formatEffortDisplay,
        );

  const permOptions = ensureOptionPresent(
    options?.permissionModes ?? [],
    effective.permissionMode,
    (v) => formatPermissionModeDisplay(v).label,
  ).map((opt) => {
    const fallback = formatPermissionModeDisplay(opt.value);
    return {
      ...opt,
      ...(opt.dangerous === undefined && fallback.dangerous
        ? { dangerous: true }
        : {}),
      ...(opt.description === undefined && fallback.description
        ? { description: fallback.description }
        : {}),
    };
  });

  const canEditModel =
    canEditAny && Boolean(options?.editable.model) && modelOptions.length > 0;
  const canEditEffort =
    canEditAny && Boolean(options?.editable.effort) && effortOptions.length > 0;
  const canEditPermission =
    canEditAny &&
    Boolean(options?.editable.permissionMode) &&
    permOptions.length > 0;

  // Close open menu if session becomes non-editable or changes.
  useEffect(() => {
    if (!openField) {
      return;
    }
    const stillEditable =
      (openField === "model" && canEditModel) ||
      (openField === "effort" && canEditEffort) ||
      (openField === "permissionMode" && canEditPermission);
    if (!stillEditable) {
      setOpenField(null);
    }
  }, [openField, canEditModel, canEditEffort, canEditPermission]);

  useEffect(() => {
    setOpenField(null);
  }, [session.id]);

  // Click-outside dismissal.
  useEffect(() => {
    if (!openField) {
      return;
    }
    const handlePointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpenField(null);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [openField]);

  const hasVisibleItems =
    Boolean(effective.model) ||
    Boolean(effective.effort) ||
    Boolean(effective.permissionMode) ||
    canEditModel ||
    canEditEffort ||
    canEditPermission ||
    loading;

  if (!hasVisibleItems) {
    return null;
  }

  const handleFieldChange = async (field: ConfigField, nextValue: string) => {
    if (!onUpdateConfig || !nextValue || savingField !== null) {
      return;
    }
    if (effective[field] === nextValue) {
      return;
    }
    setSavingField(field);
    onUpdatingChangeRef.current?.(true);
    onError?.(null);
    try {
      await onUpdateConfig({ [field]: nextValue });
    } catch (err) {
      if (mountedRef.current) {
        onError?.(
          err instanceof Error
            ? err.message
            : "Failed to update session configuration",
        );
      }
    } finally {
      if (mountedRef.current) {
        setSavingField(null);
        onUpdatingChangeRef.current?.(false);
      }
    }
  };

  const isNextTurnScope =
    session.status === "running" &&
    (canEditModel || canEditEffort || canEditPermission);
  const nextTurnSuffix = isNextTurnScope ? " (applies to next turn)" : "";

  const permMeta = effective.permissionMode
    ? formatPermissionModeDisplay(effective.permissionMode, permOptions)
    : undefined;

  return (
    <div
      ref={rootRef}
      data-testid="session-config-toolbar"
      className="flex min-w-0 items-center gap-0.5"
    >
      <ConfigMenu
        fieldLabel="Model"
        placeholder="Model"
        value={effective.model}
        displayLabel={selectedModelMeta?.label ?? effective.model}
        title={
          (selectedModelMeta?.description
            ? `${selectedModelMeta.label} — ${selectedModelMeta.description}`
            : effective.model
              ? `Model: ${effective.model}`
              : "Model") + nextTurnSuffix
        }
        icon={<Cpu className="h-3 w-3" />}
        options={modelOptions}
        editable={canEditModel}
        open={openField === "model"}
        saving={savingField === "model"}
        busyAny={savingField !== null}
        align="left"
        onOpenChange={(next) => setOpenField(next ? "model" : null)}
        onSelect={(val) => void handleFieldChange("model", val)}
      />

      <ConfigMenu
        fieldLabel="Reasoning effort"
        placeholder="Effort"
        value={effective.effort}
        displayLabel={
          effective.effort ? formatEffortDisplay(effective.effort) : undefined
        }
        title={
          (effective.effort
            ? `Reasoning effort: ${formatEffortDisplay(effective.effort)}`
            : "Reasoning effort") + nextTurnSuffix
        }
        icon={<Gauge className="h-3 w-3" />}
        options={effortOptions}
        editable={canEditEffort}
        open={openField === "effort"}
        saving={savingField === "effort"}
        busyAny={savingField !== null}
        align="left"
        compactMenu
        onOpenChange={(next) => setOpenField(next ? "effort" : null)}
        onSelect={(val) => void handleFieldChange("effort", val)}
      />

      <ConfigMenu
        fieldLabel="Permission mode"
        placeholder="Mode"
        value={effective.permissionMode}
        displayLabel={permMeta?.label}
        title={
          (permMeta
            ? permMeta.dangerous
              ? `${permMeta.label} — skips approval prompts (elevated risk)`
              : `Permission mode: ${permMeta.label}`
            : "Permission mode") + nextTurnSuffix
        }
        icon={
          permMeta?.dangerous ? (
            <AlertTriangle className="h-3 w-3" />
          ) : (
            <Shield className="h-3 w-3" />
          )
        }
        options={permOptions}
        editable={canEditPermission}
        open={openField === "permissionMode"}
        saving={savingField === "permissionMode"}
        busyAny={savingField !== null}
        dangerous={Boolean(permMeta?.dangerous)}
        align="right"
        separateDangerous
        onOpenChange={(next) => setOpenField(next ? "permissionMode" : null)}
        onSelect={(val) => void handleFieldChange("permissionMode", val)}
      />

      {isNextTurnScope && (
        <span
          data-testid="next-turn-config-label"
          title="Configuration changes apply to queued and subsequent turns, not the active turn"
          className="ml-0.5 hidden shrink-0 text-[10px] font-medium text-slate-400 @sm:inline-flex dark:text-slate-500"
        >
          Next turn
        </span>
      )}

      {loading && savingField === null && (
        <span
          className="ml-0.5 inline-flex items-center gap-1 text-[10.5px] text-slate-400 dark:text-slate-500"
          aria-live="polite"
        >
          <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
          <span className="sr-only">Loading options...</span>
        </span>
      )}
    </div>
  );
}
