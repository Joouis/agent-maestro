import {
  Activity,
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowUp,
  Cpu,
  Gauge,
  Loader2,
  Shield,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { AGENT_DISPLAY, AGENT_ORDER } from "../agentMeta";
import { ApiError, generateClientRequestId } from "../api";
import type {
  AgentId,
  AgentInfo,
  CreateSessionInput,
  EndpointPublicView,
  PodiumWorkspacesResponse,
  SessionConfig,
  SessionConfigOption,
  SessionConfigOptions,
} from "../types";
import { MESSAGE_SHORTCUTS, submitOnEnter } from "../utils/messageInput";
import { BrandIcon } from "./BrandIcon";
import {
  ConfigMenu,
  formatEffortDisplay,
  formatPermissionModeDisplay,
} from "./SessionConfigToolbar";
import { WorkspacePicker } from "./WorkspacePicker";

const STORAGE_LAST_AGENT_KEY = "podium.newChat.lastAgent";
const STORAGE_LAST_CWD_KEY = "podium.newChat.lastCwd";
const STORAGE_MODEL_BY_AGENT_KEY = "podium.newChat.modelByAgent";
const STORAGE_EFFORT_BY_AGENT_KEY = "podium.newChat.effortByAgent";

function scopedStorageKey(baseKey: string, endpointId: string): string {
  return endpointId === "local" ? baseKey : `${baseKey}.${endpointId}`;
}

export function purgeEndpointDraftStorage(endpointId: string): void {
  if (!endpointId || endpointId === "local") {
    return;
  }
  try {
    window.localStorage.removeItem(
      scopedStorageKey(STORAGE_LAST_AGENT_KEY, endpointId),
    );
    window.localStorage.removeItem(
      scopedStorageKey(STORAGE_LAST_CWD_KEY, endpointId),
    );
    window.localStorage.removeItem(
      scopedStorageKey(STORAGE_MODEL_BY_AGENT_KEY, endpointId),
    );
    window.localStorage.removeItem(
      scopedStorageKey(STORAGE_EFFORT_BY_AGENT_KEY, endpointId),
    );
  } catch {
    // Ignore storage failures.
  }
}

export interface RestoredDraftState {
  id: number;
  endpointId?: string;
  agentId: AgentId;
  cwd: string;
  text: string;
  config?: SessionConfig;
  error?: string;
}

export interface NewChatPaneProps {
  agents: AgentInfo[];
  endpoints?: EndpointPublicView[];
  targetEndpointId?: string;
  remoteAgentsError?: string | null;
  onSelectTargetEndpoint?: (endpointId: string) => void;
  selectedSidebarAgent: AgentId | "all";
  workspaces: PodiumWorkspacesResponse | null;
  workspacesLoading: boolean;
  configOptionsByAgent: Partial<Record<AgentId, SessionConfigOptions>>;
  configLoadingAgent: AgentId | null;
  restoredDraft: RestoredDraftState | null;
  onRequestAgentConfig: (agentId: AgentId, endpointId?: string) => void;
  onCreateSession: (input: CreateSessionInput) => Promise<void>;
  onBackMobile: () => void;
  onOpenDoctorModal: () => void;
  onAuthError?: (err: unknown) => void;
}

type DraftMenuField = "model" | "effort" | "permissionMode";

const SAFE_DEFAULT_MODE_BY_AGENT: Record<AgentId, string> = {
  codex: "workspace-write",
  claude: "default",
  copilot: "off",
  antigravity: "default",
};

function readStorageString(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorageString(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage failures in private browsing.
  }
}

function readStorageRecord(key: string): Partial<Record<AgentId, string>> {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) {
      return {};
    }
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === "object" && parsed !== null) {
      return parsed as Partial<Record<AgentId, string>>;
    }
    return {};
  } catch {
    return {};
  }
}

function writeStorageRecord(
  key: string,
  agentId: AgentId,
  value: string | undefined,
): void {
  try {
    const prev = readStorageRecord(key);
    if (value) {
      prev[agentId] = value;
    } else {
      delete prev[agentId];
    }
    window.localStorage.setItem(key, JSON.stringify(prev));
  } catch {
    // Ignore storage failures.
  }
}

/**
 * Resolves a safe initial permission mode for Draft View: never pre-selects a
 * dangerous mode even if the agent catalog reported one as its current default.
 */
export function resolveSafeDraftPermissionMode(
  agentId: AgentId,
  options: SessionConfigOptions | null,
): string | undefined {
  const permList = options?.permissionModes ?? [];
  const rawCurrent = options?.current?.permissionMode;
  if (rawCurrent) {
    const meta = formatPermissionModeDisplay(rawCurrent, permList);
    if (!meta.dangerous) {
      return rawCurrent;
    }
  }
  const preferredSafe = SAFE_DEFAULT_MODE_BY_AGENT[agentId];
  if (
    permList.length === 0 ||
    permList.some((opt) => opt.value === preferredSafe)
  ) {
    return preferredSafe;
  }
  const firstSafe = permList.find(
    (opt) => !formatPermissionModeDisplay(opt.value, permList).dangerous,
  );
  return firstSafe?.value ?? preferredSafe;
}

function pickInitialAgent(
  agents: AgentInfo[],
  selectedSidebarAgent: AgentId | "all",
  endpointId = "local",
): AgentId {
  const eligible = (id: AgentId) =>
    agents.find((a) => a.id === id)?.capabilities.createSession === true;

  if (selectedSidebarAgent !== "all" && eligible(selectedSidebarAgent)) {
    return selectedSidebarAgent;
  }
  const saved = readStorageString(
    scopedStorageKey(STORAGE_LAST_AGENT_KEY, endpointId),
  ) as AgentId | null;
  if (saved && AGENT_ORDER.includes(saved) && eligible(saved)) {
    return saved;
  }
  const firstEligible = AGENT_ORDER.find((id) => eligible(id));
  return firstEligible ?? AGENT_ORDER[0];
}

function pickInitialCwd(
  workspaces: PodiumWorkspacesResponse | null,
  endpointId = "local",
): string {
  if (!workspaces) {
    return "";
  }
  const saved =
    readStorageString(
      scopedStorageKey(STORAGE_LAST_CWD_KEY, endpointId),
    )?.trim() ?? "";
  if (saved) {
    const inSuggested =
      workspaces.vscodeWorkspaces.some((w) => w.path === saved) ||
      workspaces.recentWorkspaces.some((w) => w.path === saved);
    if (inSuggested || workspaces.allowOutsideWorkspaceAccess) {
      return saved;
    }
  }
  if (workspaces.vscodeWorkspaces.length > 0) {
    return workspaces.vscodeWorkspaces[0].path;
  }
  if (workspaces.recentWorkspaces.length > 0) {
    return workspaces.recentWorkspaces[0].path;
  }
  return "";
}

export function NewChatPane({
  agents,
  endpoints = [],
  targetEndpointId = "local",
  remoteAgentsError = null,
  onSelectTargetEndpoint,
  selectedSidebarAgent,
  workspaces,
  workspacesLoading,
  configOptionsByAgent,
  configLoadingAgent,
  restoredDraft,
  onRequestAgentConfig,
  onCreateSession,
  onBackMobile,
  onOpenDoctorModal,
  onAuthError,
}: NewChatPaneProps) {
  const enabledEndpoints = useMemo(
    () => endpoints.filter((ep) => ep.enabled),
    [endpoints],
  );
  const targetUnavailable =
    targetEndpointId !== "local" &&
    !enabledEndpoints.some((ep) => ep.id === targetEndpointId);
  const showMachinePicker =
    !!onSelectTargetEndpoint &&
    (enabledEndpoints.length > 0 || targetUnavailable);
  const [agentId, setAgentId] = useState<AgentId>(() =>
    restoredDraft
      ? restoredDraft.agentId
      : pickInitialAgent(agents, selectedSidebarAgent, targetEndpointId),
  );
  const [cwd, setCwd] = useState<string>(() =>
    restoredDraft
      ? restoredDraft.cwd
      : pickInitialCwd(workspaces, targetEndpointId),
  );
  const [text, setText] = useState<string>(() => restoredDraft?.text ?? "");
  const [draftConfig, setDraftConfig] = useState<SessionConfig>(
    () => restoredDraft?.config ?? {},
  );
  const [dangerousConfirmed, setDangerousConfirmed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(
    () => restoredDraft?.error ?? null,
  );
  const [idempotencyConflict, setIdempotencyConflict] = useState(false);
  const [timeoutHint, setTimeoutHint] = useState(false);
  const [openMenu, setOpenMenu] = useState<DraftMenuField | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const configBarRef = useRef<HTMLDivElement | null>(null);
  const pendingSubmissionRef = useRef<CreateSessionInput | null>(null);
  const userTouchedCwdRef = useRef(Boolean(restoredDraft?.cwd));
  const userTouchedAgentRef = useRef(Boolean(restoredDraft?.agentId));
  const userTouchedPermRef = useRef(
    Boolean(restoredDraft?.config?.permissionMode),
  );
  const restoredIdRef = useRef<number | null>(restoredDraft?.id ?? null);
  const prevTargetEndpointRef = useRef<string>(targetEndpointId);
  const unavailableTarget = useRef<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Reset cwd, draft config, idempotency token, and dangerous confirmation
  // whenever the user switches Target Machine so paths & modes never cross OSes.
  useEffect(() => {
    if (prevTargetEndpointRef.current === targetEndpointId) {
      return;
    }
    prevTargetEndpointRef.current = targetEndpointId;
    userTouchedCwdRef.current = false;
    userTouchedAgentRef.current = false;
    userTouchedPermRef.current = false;
    pendingSubmissionRef.current = null;
    setCwd("");
    setDraftConfig({});
    setDangerousConfirmed(false);
    setOpenMenu(null);
    setSubmitError(null);
    setIdempotencyConflict(false);
    setTimeoutHint(false);
  }, [targetEndpointId]);

  // A disable can interrupt the initial lookups. Reuse the picker reload
  // on recovery without switching the target or resetting the request ID.
  useEffect(() => {
    const recovered =
      unavailableTarget.current === targetEndpointId && !targetUnavailable;
    unavailableTarget.current = targetUnavailable ? targetEndpointId : null;
    if (recovered && (!workspaces || !agents.length))
      onSelectTargetEndpoint?.(targetEndpointId);
  }, [
    targetUnavailable,
    targetEndpointId,
    workspaces,
    agents.length,
    onSelectTargetEndpoint,
  ]);

  // Apply restored draft when triggered after a fileless turn-1 failure.
  useEffect(() => {
    if (!restoredDraft || restoredDraft.id === restoredIdRef.current) {
      return;
    }
    restoredIdRef.current = restoredDraft.id;
    userTouchedAgentRef.current = true;
    userTouchedCwdRef.current = true;
    userTouchedPermRef.current = Boolean(restoredDraft.config?.permissionMode);
    setAgentId(restoredDraft.agentId);
    setCwd(restoredDraft.cwd);
    setText(restoredDraft.text);
    setDraftConfig(restoredDraft.config ?? {});
    setDangerousConfirmed(false);
    setSubmitError(restoredDraft.error ?? null);
    setIdempotencyConflict(false);
    setTimeoutHint(false);
    pendingSubmissionRef.current = null;
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  }, [restoredDraft]);

  // Focus prompt input on mount.
  useEffect(() => {
    textareaRef.current?.focus();
  }, []);

  // Keep selected agent valid if `agents` finishes loading asynchronously.
  useEffect(() => {
    if (userTouchedAgentRef.current) {
      return;
    }
    const currentAgentInfo = agents.find((a) => a.id === agentId);
    if (!currentAgentInfo?.capabilities.createSession) {
      const next = pickInitialAgent(
        agents,
        selectedSidebarAgent,
        targetEndpointId,
      );
      if (next !== agentId) {
        setAgentId(next);
      }
    }
  }, [agents, agentId, selectedSidebarAgent, targetEndpointId]);

  // Populate default cwd once workspace suggestions arrive.
  useEffect(() => {
    if (userTouchedCwdRef.current || cwd) {
      return;
    }
    const next = pickInitialCwd(workspaces, targetEndpointId);
    if (next) {
      setCwd(next);
    }
  }, [workspaces, cwd, targetEndpointId]);

  // Fetch config options whenever selected agent or target machine changes.
  useEffect(() => {
    const info = agents.find((a) => a.id === agentId);
    if (!targetUnavailable && info?.capabilities.createSession) {
      onRequestAgentConfig(agentId, targetEndpointId);
    }
  }, [
    agentId,
    agents,
    onRequestAgentConfig,
    targetEndpointId,
    targetUnavailable,
  ]);

  const options = configOptionsByAgent[agentId] ?? null;

  // Initialize model / effort / sanitized safe permissionMode when agent or options change.
  useEffect(() => {
    const savedModels = readStorageRecord(
      scopedStorageKey(STORAGE_MODEL_BY_AGENT_KEY, targetEndpointId),
    );
    const savedEfforts = readStorageRecord(
      scopedStorageKey(STORAGE_EFFORT_BY_AGENT_KEY, targetEndpointId),
    );
    setDraftConfig((prev) => {
      const next: SessionConfig = { ...prev };

      // Model: prefer explicit user choice, then saved localStorage model (if present), else catalog current.
      if (!next.model) {
        const savedModel = savedModels[agentId];
        if (savedModel && options?.models.some((m) => m.value === savedModel)) {
          next.model = savedModel;
        } else if (options?.current?.model) {
          next.model = options.current.model;
        }
      }

      // Reconcile effort against selected model's supportedEfforts.
      const selectedModelMeta = next.model
        ? options?.models.find((m) => m.value === next.model)
        : undefined;
      if (selectedModelMeta?.supportedEfforts !== undefined) {
        const supported = selectedModelMeta.supportedEfforts;
        if (supported.length === 0) {
          delete next.effort;
        } else if (!next.effort || !supported.includes(next.effort)) {
          const savedEffort = savedEfforts[agentId];
          if (savedEffort && supported.includes(savedEffort)) {
            next.effort = savedEffort;
          } else if (
            selectedModelMeta.defaultEffort &&
            supported.includes(selectedModelMeta.defaultEffort)
          ) {
            next.effort = selectedModelMeta.defaultEffort;
          } else {
            delete next.effort;
          }
        }
      } else if (!next.effort) {
        const savedEffort = savedEfforts[agentId];
        if (
          savedEffort &&
          options?.efforts.some((e) => e.value === savedEffort)
        ) {
          next.effort = savedEffort;
        } else if (options?.current?.effort) {
          next.effort = options.current.effort;
        }
      }

      // Permission mode: wait for catalog options to arrive before locking an
      // untouched draft mode so a configured safe default (e.g. Codex `read-only`)
      // is honored instead of being overwritten by a premature fallback. When an
      // expired catalog is cleared during refresh (`options === null`), clear any
      // previously hydrated default so a cold submit omits `permissionMode`.
      if (!userTouchedPermRef.current) {
        if (options) {
          const safeMode = resolveSafeDraftPermissionMode(agentId, options);
          if (safeMode) {
            next.permissionMode = safeMode;
          } else {
            delete next.permissionMode;
          }
        } else {
          delete next.permissionMode;
        }
      }

      return next;
    });
  }, [agentId, options, targetEndpointId]);

  // Dismiss open config popovers on outside click.
  useEffect(() => {
    if (!openMenu) {
      return;
    }
    const handlePointerDown = (e: PointerEvent) => {
      if (
        configBarRef.current &&
        !configBarRef.current.contains(e.target as Node)
      ) {
        setOpenMenu(null);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [openMenu]);

  const eligibleAgentsCount = useMemo(
    () => agents.filter((a) => a.capabilities.createSession).length,
    [agents],
  );
  const activeAgentInfo = agents.find((a) => a.id === agentId);
  const agentCanCreate = Boolean(activeAgentInfo?.capabilities.createSession);

  const modelOptions: SessionConfigOption[] = useMemo(() => {
    const base = options?.models ?? [];
    if (draftConfig.model && !base.some((m) => m.value === draftConfig.model)) {
      return [{ value: draftConfig.model, label: draftConfig.model }, ...base];
    }
    return base;
  }, [options, draftConfig.model]);

  const selectedModelMeta = draftConfig.model
    ? modelOptions.find((m) => m.value === draftConfig.model)
    : undefined;

  const effortOptions: SessionConfigOption[] = useMemo(() => {
    const hasExplicit = selectedModelMeta?.supportedEfforts !== undefined;
    if (hasExplicit) {
      return selectedModelMeta.supportedEfforts!.map((value) => ({
        value,
        label: formatEffortDisplay(value),
      }));
    }
    return (options?.efforts ?? []).map((opt) => ({
      ...opt,
      label: formatEffortDisplay(opt.label || opt.value),
    }));
  }, [selectedModelMeta, options]);

  const permOptions: SessionConfigOption[] = useMemo(() => {
    const base = options?.permissionModes ?? [];
    return base.map((opt) => {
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
  }, [options]);

  const effectivePermissionMode =
    draftConfig.permissionMode ??
    (options ? resolveSafeDraftPermissionMode(agentId, options) : undefined);
  const permMeta = effectivePermissionMode
    ? formatPermissionModeDisplay(effectivePermissionMode, permOptions)
    : undefined;
  const isDangerousMode = Boolean(permMeta?.dangerous);

  // Reset confirmation whenever permission mode changes.
  useEffect(() => {
    setDangerousConfirmed(false);
  }, [effectivePermissionMode, agentId]);

  const noEligibleWorkspaces =
    workspaces !== null &&
    workspaces.vscodeWorkspaces.length === 0 &&
    workspaces.recentWorkspaces.length === 0 &&
    !workspaces.allowOutsideWorkspaceAccess;

  const resetIdempotencyIfDraftChanged = () => {
    pendingSubmissionRef.current = null;
    setIdempotencyConflict(false);
    setTimeoutHint(false);
  };

  const handleSelectAgent = (nextAgent: AgentId) => {
    if (nextAgent === agentId) {
      return;
    }
    userTouchedAgentRef.current = true;
    userTouchedPermRef.current = false;
    setAgentId(nextAgent);
    setDraftConfig({});
    setOpenMenu(null);
    setSubmitError(null);
    resetIdempotencyIfDraftChanged();
    writeStorageString(
      scopedStorageKey(STORAGE_LAST_AGENT_KEY, targetEndpointId),
      nextAgent,
    );
  };

  const handleSelectCwd = (nextCwd: string) => {
    userTouchedCwdRef.current = true;
    const normalizedNext = nextCwd.trim();
    const unchanged = normalizedNext === cwd.trim();
    setCwd(nextCwd);
    if (!unchanged) {
      setSubmitError(null);
      resetIdempotencyIfDraftChanged();
    }
    writeStorageString(
      scopedStorageKey(STORAGE_LAST_CWD_KEY, targetEndpointId),
      nextCwd,
    );
  };

  const handleSelectModel = (nextModel: string) => {
    writeStorageRecord(
      scopedStorageKey(STORAGE_MODEL_BY_AGENT_KEY, targetEndpointId),
      agentId,
      nextModel,
    );
    if (nextModel === draftConfig.model) {
      return;
    }
    resetIdempotencyIfDraftChanged();
    setSubmitError(null);
    const modelMeta = modelOptions.find((m) => m.value === nextModel);
    setDraftConfig((prev) => {
      const next: SessionConfig = { ...prev, model: nextModel };
      if (modelMeta?.supportedEfforts !== undefined) {
        if (modelMeta.supportedEfforts.length === 0) {
          delete next.effort;
        } else if (
          !next.effort ||
          !modelMeta.supportedEfforts.includes(next.effort)
        ) {
          if (
            modelMeta.defaultEffort &&
            modelMeta.supportedEfforts.includes(modelMeta.defaultEffort)
          ) {
            next.effort = modelMeta.defaultEffort;
          } else {
            delete next.effort;
          }
        }
      }
      return next;
    });
  };

  const handleSelectEffort = (nextEffort: string) => {
    writeStorageRecord(
      scopedStorageKey(STORAGE_EFFORT_BY_AGENT_KEY, targetEndpointId),
      agentId,
      nextEffort,
    );
    if (nextEffort === draftConfig.effort) {
      return;
    }
    resetIdempotencyIfDraftChanged();
    setSubmitError(null);
    setDraftConfig((prev) => ({ ...prev, effort: nextEffort }));
  };

  const handleSelectPermissionMode = (nextMode: string) => {
    userTouchedPermRef.current = true;
    if (nextMode === effectivePermissionMode) {
      if (draftConfig.permissionMode !== nextMode) {
        setDraftConfig((prev) => ({ ...prev, permissionMode: nextMode }));
      }
      return;
    }
    resetIdempotencyIfDraftChanged();
    setSubmitError(null);
    // Never persist dangerous permission modes to localStorage.
    setDraftConfig((prev) => ({ ...prev, permissionMode: nextMode }));
  };

  const canSend =
    !targetUnavailable &&
    !submitting &&
    agentCanCreate &&
    !noEligibleWorkspaces &&
    cwd.trim().length > 0 &&
    text.trim().length > 0 &&
    (!isDangerousMode || dangerousConfirmed);

  const buildPayloadConfig = (): SessionConfig | undefined => {
    const out: SessionConfig = {};
    if (draftConfig.model) {
      out.model = draftConfig.model;
    }
    if (
      draftConfig.effort &&
      effortOptions.some((opt) => opt.value === draftConfig.effort)
    ) {
      out.effort = draftConfig.effort;
    }
    if (draftConfig.permissionMode && (userTouchedPermRef.current || options)) {
      out.permissionMode = draftConfig.permissionMode;
    } else if (options && effectivePermissionMode) {
      out.permissionMode = effectivePermissionMode;
    }
    // When `options` has not loaded yet and the user did not manually choose a
    // permission mode, omit `permissionMode` so the backend resolves the safe
    // config default (e.g. Codex `config.toml` `"read-only"`).
    return Object.keys(out).length > 0 ? out : undefined;
  };

  const handleSubmit = async () => {
    if (!canSend) {
      return;
    }

    // Retain the exact submitted payload + `clientRequestId` together across
    // untouched retries so asynchronous catalog hydration arriving between
    // attempt 1 and attempt 2 never alters the payload or rotates the key.
    // Explicit edits or clicking "Start as new draft" clear `pendingSubmissionRef`.
    let submission = pendingSubmissionRef.current;
    if (!submission) {
      const payloadConfig = buildPayloadConfig();
      const trimmedCwd = cwd.trim();
      const trimmedText = text.trim();
      submission = {
        agentId,
        cwd: trimmedCwd,
        text: trimmedText,
        clientRequestId: generateClientRequestId(),
        ...(payloadConfig ? { config: payloadConfig } : {}),
        ...(targetEndpointId !== "local"
          ? { endpointId: targetEndpointId }
          : {}),
      };
      pendingSubmissionRef.current = submission;
    }

    const startedAt = Date.now();
    setSubmitting(true);
    setSubmitError(null);
    setTimeoutHint(false);

    try {
      await onCreateSession(submission);
      if (mountedRef.current) {
        pendingSubmissionRef.current = null;
      }
    } catch (err) {
      if (!mountedRef.current) {
        return;
      }
      if (err instanceof ApiError && err.code === "idempotency_conflict") {
        // Keep the existing `clientRequestId` until the user edits the draft or
        // explicitly clicks "Start as new draft" so an accidental second Send
        // cannot bypass replay protection while turn 1 may already be running.
        setIdempotencyConflict(true);
      } else if (
        !(err instanceof ApiError) &&
        Date.now() - startedAt > 120_000
      ) {
        setTimeoutHint(true);
      }
      setSubmitError(
        err instanceof Error ? err.message : "Failed to start new session",
      );
    } finally {
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  const isConfigLoading = configLoadingAgent === agentId && !options;

  return (
    <main className="relative flex h-full min-w-0 flex-1 flex-col bg-slate-50/70 dark:bg-slate-950">
      <header className="flex min-h-14 shrink-0 items-center gap-2.5 border-b border-slate-200/80 bg-white/90 px-3 py-2 backdrop-blur-sm md:px-5 dark:border-slate-800/80 dark:bg-slate-900/90">
        <button
          type="button"
          data-modal-focus-fallback=""
          onClick={onBackMobile}
          aria-label="Back to sessions"
          className="rounded-lg p-1.5 text-slate-600 transition hover:bg-slate-100 md:hidden dark:text-slate-300 dark:hover:bg-slate-800"
        >
          <ArrowLeft className="h-5 w-5" />
        </button>
        <h2 className="text-sm font-semibold tracking-tight text-slate-900 dark:text-slate-100">
          New chat
        </h2>
      </header>

      <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-3 py-6 md:px-6">
        <div className="mx-auto flex w-full max-w-2xl flex-col items-center">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl border border-slate-200/80 bg-white shadow-xs ring-1 ring-amber-400/20 dark:border-slate-800 dark:bg-slate-900 dark:ring-amber-300/15">
            <BrandIcon className="h-7 w-7" />
          </div>
          <h3 className="text-base font-semibold tracking-tight text-slate-900 dark:text-slate-100">
            Start a new conversation
          </h3>
          <p className="mt-1 text-center text-xs text-slate-500 dark:text-slate-400">
            Choose an agent and workspace, then send your first prompt.
          </p>

          {showMachinePicker && (
            <div className="mt-5 w-full rounded-2xl border border-slate-200/90 bg-white/95 px-3.5 py-2.5 shadow-xs dark:border-slate-800 dark:bg-slate-900/90">
              <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3">
                <label
                  htmlFor="new-chat-endpoint-select"
                  className="w-20 shrink-0 text-xs font-medium text-slate-500 dark:text-slate-400"
                >
                  Machine
                </label>
                <select
                  id="new-chat-endpoint-select"
                  data-testid="new-chat-endpoint-select"
                  disabled={submitting}
                  value={targetEndpointId}
                  onChange={(e) => onSelectTargetEndpoint(e.target.value)}
                  className="min-w-0 flex-1 rounded-lg border border-slate-200/90 bg-slate-50/80 px-2.5 py-1.5 text-xs font-medium text-slate-800 outline-none transition hover:border-slate-300 focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-500/15 disabled:opacity-60 dark:border-slate-700/80 dark:bg-slate-950/70 dark:text-slate-100"
                >
                  {targetUnavailable && (
                    <option disabled value={targetEndpointId}>
                      Machine unavailable. Choose another machine.
                    </option>
                  )}
                  <option value="local">Local</option>
                  {enabledEndpoints.map((ep) => (
                    <option key={ep.id} value={ep.id}>
                      {ep.name}
                      {ep.status !== "connected" ? ` (${ep.status})` : ""}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          )}

          {remoteAgentsError && targetEndpointId !== "local" && (
            <div
              role="alert"
              data-testid="new-chat-remote-error"
              className="mt-3 flex w-full items-start gap-2 rounded-xl border border-red-200 bg-red-50/95 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/60 dark:text-red-300"
            >
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 flex-1 break-words">
                {remoteAgentsError}
              </span>
            </div>
          )}

          {agents.length > 0 && eligibleAgentsCount === 0 ? (
            <div className="mt-3 w-full rounded-xl border border-amber-200 bg-amber-50/90 p-4 text-center text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-200">
              <p className="font-medium">
                {targetEndpointId === "local"
                  ? "No local agents are currently available for creating new chats."
                  : "No agents on this machine are currently available for creating new chats."}
              </p>
              <p className="mt-1 text-[11px] opacity-90">
                Check CLI installation paths and storage warnings in Environment
                Doctor.
              </p>
              <button
                type="button"
                onClick={onOpenDoctorModal}
                className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-amber-500"
              >
                <Activity className="h-3.5 w-3.5" />
                Open Environment Doctor
              </button>
            </div>
          ) : (
            <div
              className={`${showMachinePicker ? "mt-3" : "mt-5"} w-full space-y-3 rounded-2xl border border-slate-200/90 bg-white/95 p-3.5 shadow-xs dark:border-slate-800 dark:bg-slate-900/90`}
            >
              <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3">
                <span className="w-20 shrink-0 text-xs font-medium text-slate-500 dark:text-slate-400">
                  Agent
                </span>
                <div
                  role="radiogroup"
                  aria-label="Select agent"
                  className="flex flex-wrap items-center gap-1.5"
                >
                  {AGENT_ORDER.map((id) => {
                    const info = agents.find((a) => a.id === id);
                    const supported = info?.capabilities.createSession === true;
                    const active = agentId === id;
                    const disabledReason =
                      info?.warnings[0] ?? "CLI unavailable";
                    return (
                      <button
                        key={id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        disabled={!supported || submitting || targetUnavailable}
                        title={
                          supported
                            ? AGENT_DISPLAY[id].label
                            : `${AGENT_DISPLAY[id].label}: ${disabledReason}`
                        }
                        onClick={() => handleSelectAgent(id)}
                        className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                          active && supported
                            ? "border-indigo-400 bg-indigo-50 text-indigo-800 dark:border-indigo-500/70 dark:bg-indigo-500/20 dark:text-indigo-200"
                            : supported
                              ? "border-slate-200 bg-slate-50/70 text-slate-700 hover:bg-slate-100 dark:border-slate-700/80 dark:bg-slate-950/60 dark:text-slate-300 dark:hover:bg-slate-800"
                              : "cursor-not-allowed border-slate-200/70 bg-slate-50/40 text-slate-400 opacity-60 dark:border-slate-800 dark:bg-slate-950/30 dark:text-slate-600"
                        }`}
                      >
                        {AGENT_DISPLAY[id].label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {!agentCanCreate && activeAgentInfo && (
                <p className="text-[11px] text-amber-700 dark:text-amber-400">
                  {activeAgentInfo.warnings[0] ?? "CLI unavailable"}
                </p>
              )}

              <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3">
                <span className="w-20 shrink-0 text-xs font-medium text-slate-500 dark:text-slate-400">
                  Workspace
                </span>
                <WorkspacePicker
                  key={targetUnavailable ? "unavailable" : targetEndpointId}
                  value={cwd}
                  endpointId={targetEndpointId}
                  workspaces={workspaces}
                  loading={workspacesLoading}
                  disabled={submitting || targetUnavailable}
                  onChange={handleSelectCwd}
                  onAuthError={onAuthError}
                />
              </div>

              {noEligibleWorkspaces && (
                <p
                  role="status"
                  className="rounded-lg border border-amber-200/80 bg-amber-50/90 px-2.5 py-2 text-[11px] text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-200"
                >
                  Open a folder in VS Code or enable{" "}
                  <code className="font-mono">
                    agent-maestro.allowOutsideWorkspaceAccess
                  </code>{" "}
                  in VS Code settings to start a new chat.
                </p>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Bottom-anchored composer so upward ConfigMenu popovers never clip behind header or mobile keyboard */}
      <div className="pointer-events-auto shrink-0 border-t border-slate-200/70 bg-white/90 px-3 pt-2.5 pb-3 backdrop-blur-sm md:px-6 dark:border-slate-800/70 dark:bg-slate-900/90">
        <div className="mx-auto max-w-3xl">
          {submitError && (
            <div
              role="alert"
              className="mb-2 flex items-start gap-2 rounded-xl border border-red-200 bg-red-50/95 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/60 dark:text-red-300"
            >
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <div className="min-w-0 flex-1">
                <span>{submitError}</span>
                {timeoutHint && (
                  <p className="mt-1 text-[11px] opacity-85">
                    Request timed out — check the sidebar before retrying.
                  </p>
                )}
                {idempotencyConflict && (
                  <div className="mt-1.5 flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        resetIdempotencyIfDraftChanged();
                        setSubmitError(null);
                      }}
                      className="rounded-md border border-red-300/90 bg-white px-2 py-0.5 text-[11px] font-medium text-red-700 transition hover:bg-red-50 dark:border-red-800 dark:bg-red-950/60 dark:text-red-200 dark:hover:bg-red-900/50"
                    >
                      Start as new draft
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

          {isDangerousMode && (
            <div
              role="alert"
              className="mb-2 rounded-xl border border-red-200 bg-red-50/90 px-3 py-2 text-xs text-red-800 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-200"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-600 dark:text-red-400" />
                <div className="min-w-0 flex-1">
                  <p className="font-medium">
                    {permMeta?.label} allows actions without approval prompts.
                  </p>
                  <label className="mt-1.5 flex cursor-pointer items-center gap-2 text-[11.5px]">
                    <input
                      type="checkbox"
                      checked={dangerousConfirmed}
                      onChange={(e) => setDangerousConfirmed(e.target.checked)}
                      className="h-3.5 w-3.5 rounded border-red-300"
                    />
                    <span>
                      I understand this allows actions without approval
                    </span>
                  </label>
                </div>
              </div>
            </div>
          )}

          <div className="rounded-2xl border border-slate-200/90 bg-white shadow-sm transition focus-within:border-indigo-400/80 focus-within:ring-2 focus-within:ring-indigo-500/15 dark:border-slate-700/80 dark:bg-slate-900 dark:focus-within:border-indigo-400/70">
            <div className="flex items-end gap-2 px-3 py-2">
              <textarea
                ref={textareaRef}
                data-draft-prompt
                rows={2}
                value={text}
                disabled={submitting}
                onChange={(e) => {
                  const nextValue = e.target.value;
                  const unchanged = nextValue.trim() === text.trim();
                  setText(nextValue);
                  if (!unchanged) {
                    if (submitError) {
                      setSubmitError(null);
                    }
                    resetIdempotencyIfDraftChanged();
                  }
                }}
                onKeyDown={(event) => submitOnEnter(event, handleSubmit)}
                placeholder="What would you like to work on?"
                aria-label="Initial prompt"
                className="max-h-40 min-h-[44px] flex-1 resize-none bg-transparent text-sm leading-relaxed text-slate-900 outline-none placeholder:text-slate-400 disabled:opacity-60 dark:text-slate-100 dark:placeholder:text-slate-500"
              />
              <button
                type="button"
                disabled={!canSend}
                onClick={() => void handleSubmit()}
                aria-label="Start new chat"
                title={`Send ${MESSAGE_SHORTCUTS}`}
                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-indigo-600 text-white transition hover:bg-indigo-500 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-400 dark:disabled:bg-slate-800 dark:disabled:text-slate-600"
              >
                {submitting ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <ArrowUp className="h-4 w-4" />
                )}
              </button>
            </div>
          </div>

          <div
            ref={configBarRef}
            data-testid="draft-config-toolbar"
            className="relative mt-1.5 flex flex-wrap items-center gap-0.5 px-1.5"
          >
            <ConfigMenu
              fieldLabel="Model"
              placeholder="Default"
              value={draftConfig.model}
              displayLabel={selectedModelMeta?.label ?? draftConfig.model}
              title={
                selectedModelMeta?.description
                  ? `${selectedModelMeta.label} — ${selectedModelMeta.description}`
                  : draftConfig.model
                    ? `Model: ${draftConfig.model}`
                    : "Model (Default)"
              }
              icon={<Cpu className="h-3 w-3" />}
              options={modelOptions}
              editable={
                !submitting &&
                !targetUnavailable &&
                agentCanCreate &&
                modelOptions.length > 0
              }
              open={openMenu === "model"}
              saving={false}
              busyAny={submitting}
              align="left"
              onOpenChange={(next) => setOpenMenu(next ? "model" : null)}
              onSelect={handleSelectModel}
            />

            <ConfigMenu
              fieldLabel="Reasoning effort"
              placeholder="Auto"
              value={draftConfig.effort}
              displayLabel={
                draftConfig.effort
                  ? formatEffortDisplay(draftConfig.effort)
                  : undefined
              }
              title={
                draftConfig.effort
                  ? `Reasoning effort: ${formatEffortDisplay(draftConfig.effort)}`
                  : "Reasoning effort"
              }
              icon={<Gauge className="h-3 w-3" />}
              options={effortOptions}
              editable={
                !submitting &&
                !targetUnavailable &&
                agentCanCreate &&
                effortOptions.length > 0
              }
              open={openMenu === "effort"}
              saving={false}
              busyAny={submitting}
              align="left"
              compactMenu
              onOpenChange={(next) => setOpenMenu(next ? "effort" : null)}
              onSelect={handleSelectEffort}
            />

            <ConfigMenu
              fieldLabel="Permission mode"
              placeholder="Mode"
              value={effectivePermissionMode}
              displayLabel={permMeta?.label}
              title={
                permMeta
                  ? permMeta.dangerous
                    ? `${permMeta.label} — skips approval prompts (elevated risk)`
                    : `Permission mode: ${permMeta.label}`
                  : "Permission mode"
              }
              icon={
                permMeta?.dangerous ? (
                  <AlertTriangle className="h-3 w-3" />
                ) : (
                  <Shield className="h-3 w-3" />
                )
              }
              options={permOptions}
              editable={
                !submitting &&
                !targetUnavailable &&
                agentCanCreate &&
                permOptions.length > 0
              }
              open={openMenu === "permissionMode"}
              saving={false}
              busyAny={submitting}
              dangerous={isDangerousMode}
              align="right"
              separateDangerous
              onOpenChange={(next) =>
                setOpenMenu(next ? "permissionMode" : null)
              }
              onSelect={handleSelectPermissionMode}
            />

            {isConfigLoading && (
              <span
                className="ml-0.5 inline-flex items-center gap-1 text-[10.5px] text-slate-400 dark:text-slate-500"
                aria-live="polite"
              >
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                <span className="sr-only">Loading options...</span>
              </span>
            )}
          </div>
        </div>
      </div>
    </main>
  );
}
