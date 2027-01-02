import {
  Activity,
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowUp,
  ChevronDown,
  Cpu,
  Gauge,
  Info,
  Loader2,
  Shield,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { AGENT_DISPLAY, AGENT_ORDER } from "../agentMeta";
import { ApiError, generateClientRequestId } from "../api";
import type {
  AgentId,
  AgentInfo,
  CreateSessionInput,
  EndpointPublicView,
  ModelChoice,
  ModelPreferences,
  PodiumWorkspacesResponse,
  SessionConfig,
  SessionConfigOption,
  SessionConfigOptions,
} from "../types";
import { messageShortcuts, submitOnEnter } from "../utils/messageInput";
import { BrandIcon } from "./BrandIcon";
import { ComposerBox } from "./ComposerBox";
import {
  ConfigMenu,
  formatEffortDisplay,
  formatPermissionModeDisplay,
} from "./SessionConfigToolbar";
import { WorkspacePicker } from "./WorkspacePicker";

const STORAGE_LAST_AGENT_KEY = "podium.newChat.lastAgent";
const STORAGE_LAST_CWD_KEY = "podium.newChat.lastCwd";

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
  modelPreferences?: ModelPreferences | null;
  onChooseModel?: (agentId: AgentId, choice: ModelChoice) => void;
  restoredDraft: RestoredDraftState | null;
  onRequestAgentConfig: (agentId: AgentId, endpointId?: string) => void;
  onCreateSession: (input: CreateSessionInput) => Promise<void>;
  onDraftChange?: (hasPrompt: boolean) => void;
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

// An unchanged retry keeps its original payload. A recovered draft starts a new request.
function configForNewDraft(
  config: SessionConfig = {},
  options?: SessionConfigOptions | null,
): SessionConfig {
  const mode = config.permissionMode;
  return mode &&
    formatPermissionModeDisplay(mode, options?.permissionModes).dangerous
    ? { ...config, permissionMode: undefined }
    : config;
}

function resolveModelChoice(
  choice: ModelChoice,
  options: SessionConfigOptions | null,
  explicitEffort?: string,
): ModelChoice {
  // A slow or missing catalog must not turn an explicit choice into an implicit agent default.
  if (
    !options ||
    (!options.models.length &&
      !options.efforts.length &&
      !options.current?.model)
  ) {
    return { model: choice.model, effort: explicitEffort ?? choice.effort };
  }
  const missing =
    choice.model &&
    options.models.length > 0 &&
    !options.models.some((m) => m.value === choice.model);
  const model = missing
    ? options.current?.model
    : (choice.model ?? options.current?.model);
  const meta = options.models.find((m) => m.value === model);
  const supported =
    meta?.supportedEfforts ?? options.efforts.map((e) => e.value);
  const preferred = explicitEffort ?? (missing ? undefined : choice.effort);
  const current =
    model === options.current?.model ? options.current?.effort : undefined;
  const effort = [preferred, current, meta?.defaultEffort].find(
    (e) => e && supported.includes(e),
  );
  return { model, effort };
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

function formatUnavailableAgentReason(
  id: AgentId,
  info: AgentInfo | undefined,
  isRemote: boolean,
): string {
  const { label, cliCommand } = AGENT_DISPLAY[id];
  if (!info) {
    return isRemote
      ? "Not reported by that machine"
      : "Not reported by this machine";
  }
  if (info.cliAvailable === false) {
    const where = isRemote ? " on that machine" : "";
    return `${label} CLI not found on PATH${where}. Install "${cliCommand}" to start new chats.`;
  }
  const nonStorageWarning = info.warnings.find(
    (w) => !/session|storage|projects|directory/i.test(w),
  );
  if (nonStorageWarning) {
    return nonStorageWarning;
  }
  if (info.warnings[0]) {
    return info.warnings[0];
  }
  const where = isRemote ? " on that machine" : "";
  return `${label} CLI ("${cliCommand}") is unavailable${where}.`;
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
  modelPreferences,
  onChooseModel,
  restoredDraft,
  onRequestAgentConfig,
  onCreateSession,
  onDraftChange,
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
  const [draftConfig, setDraftConfig] = useState<SessionConfig>(() =>
    configForNewDraft(restoredDraft?.config, configOptionsByAgent[agentId]),
  );
  const hasPrompt = text.length > 0;
  useLayoutEffect(() => {
    onDraftChange?.(hasPrompt);
  }, [hasPrompt, onDraftChange]);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(
    () => restoredDraft?.error ?? null,
  );
  const [idempotencyConflict, setIdempotencyConflict] = useState(false);
  const [openMenu, setOpenMenu] = useState<DraftMenuField | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const configBarRef = useRef<HTMLDivElement | null>(null);
  const pendingSubmissionRef = useRef<CreateSessionInput | null>(null);
  const userTouchedCwdRef = useRef(Boolean(restoredDraft?.cwd));
  const userTouchedAgentRef = useRef(Boolean(restoredDraft?.agentId));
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

  // Paths, permissions and retry IDs belong to the selected machine.
  useEffect(() => {
    if (prevTargetEndpointRef.current === targetEndpointId) {
      return;
    }
    prevTargetEndpointRef.current = targetEndpointId;
    userTouchedCwdRef.current = false;
    userTouchedAgentRef.current = false;
    pendingSubmissionRef.current = null;
    setCwd("");
    setDraftConfig({});
    setOpenMenu(null);
    setSubmitError(null);
    setIdempotencyConflict(false);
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
    const config = configForNewDraft(
      restoredDraft.config,
      configOptionsByAgent[restoredDraft.agentId],
    );
    setAgentId(restoredDraft.agentId);
    setCwd(restoredDraft.cwd);
    setText(restoredDraft.text);
    setDraftConfig(config);
    setSubmitError(restoredDraft.error ?? null);
    setIdempotencyConflict(false);
    pendingSubmissionRef.current = null;
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  }, [restoredDraft, configOptionsByAgent]);

  // Focus prompt input on mount.
  useEffect(() => {
    textareaRef.current?.focus();
  }, []);

  // Keep selected agent valid if `agents` finishes loading asynchronously.
  useEffect(() => {
    if (userTouchedAgentRef.current || pendingSubmissionRef.current) {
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

  const { model, effort } = resolveModelChoice(
    draftConfig.model ? draftConfig : (modelPreferences?.[agentId] ?? {}),
    options,
    draftConfig.effort,
  );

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
  const isRemoteTarget = targetEndpointId !== "local";
  const unavailableAgents = useMemo(() => {
    if (agents.length === 0) {
      return [];
    }
    return AGENT_ORDER.map((id) => ({
      id,
      info: agents.find((a) => a.id === id),
    })).filter(({ info }) => info?.capabilities.createSession !== true);
  }, [agents]);
  const hasInstalledUnavailableAgent = unavailableAgents.some(
    ({ info }) => info?.installed === true,
  );
  const activeAgentInfo = agents.find((a) => a.id === agentId);
  const agentCanCreate = Boolean(activeAgentInfo?.capabilities.createSession);

  const modelOptions: SessionConfigOption[] = useMemo(() => {
    const base = options?.models ?? [];
    if (model && !base.some((m) => m.value === model)) {
      return [{ value: model, label: model }, ...base];
    }
    return base;
  }, [options, model]);

  const selectedModelMeta = model
    ? modelOptions.find((m) => m.value === model)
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

  const noEligibleWorkspaces =
    workspaces !== null &&
    workspaces.vscodeWorkspaces.length === 0 &&
    workspaces.recentWorkspaces.length === 0 &&
    !workspaces.allowOutsideWorkspaceAccess;

  const resetIdempotencyIfDraftChanged = () => {
    pendingSubmissionRef.current = null;
    setIdempotencyConflict(false);
  };

  const handleSelectAgent = (nextAgent: AgentId) => {
    if (nextAgent === agentId) {
      return;
    }
    userTouchedAgentRef.current = true;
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

  const selectModelChoice = (change: ModelChoice) => {
    userTouchedAgentRef.current = true;
    const next = resolveModelChoice({ model, effort, ...change }, options);
    onChooseModel?.(agentId, change.model ? next : change);
    // The refreshed catalog can already display a different model from the failed request.
    const pending = pendingSubmissionRef.current;
    const previous = pending ? pending.config : { model, effort };
    if (next.model !== previous?.model || next.effort !== previous?.effort) {
      resetIdempotencyIfDraftChanged();
      setSubmitError(null);
    }
    // An effort-only edit must leave the model free to hydrate from a slow preference read.
    setDraftConfig((prev) => ({ ...prev, ...(change.model ? next : change) }));
  };

  const handleSelectPermissionMode = (nextMode: string) => {
    userTouchedAgentRef.current = true;
    const pending = pendingSubmissionRef.current;
    if (
      nextMode !==
      (pending ? pending.config?.permissionMode : effectivePermissionMode)
    ) {
      resetIdempotencyIfDraftChanged();
      setSubmitError(null);
    }
    setDraftConfig((prev) => ({ ...prev, permissionMode: nextMode }));
  };

  const canSend =
    modelPreferences !== null &&
    !targetUnavailable &&
    !submitting &&
    agentCanCreate &&
    !noEligibleWorkspaces &&
    cwd.trim().length > 0 &&
    text.trim().length > 0;

  const buildPayloadConfig = (): SessionConfig | undefined => {
    const out: SessionConfig = {};
    if (model) out.model = model;
    if (effort) out.effort = effort;
    if (effectivePermissionMode) out.permissionMode = effectivePermissionMode;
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

    setSubmitting(true);
    setSubmitError(null);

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

  const isConfigLoading =
    modelPreferences === null || (configLoadingAgent === agentId && !options);

  return (
    <main className="relative flex h-full min-w-0 flex-1 flex-col bg-slate-50/70 dark:bg-slate-950">
      <header className="flex min-h-14 shrink-0 items-center gap-2.5 border-b border-slate-200/80 bg-white/90 px-3 py-2 backdrop-blur-sm md:px-5 dark:border-slate-800/80 dark:bg-slate-900/90">
        <button
          type="button"
          data-modal-focus-fallback=""
          onClick={onBackMobile}
          aria-label="Back to sessions"
          className="-ml-1.5 grid size-11 shrink-0 place-items-center rounded-xl text-slate-600 transition hover:bg-slate-100 md:hidden dark:text-slate-300 dark:hover:bg-slate-800"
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
                Podium starts new chats through each agent&apos;s CLI (
                <code className="font-mono">codex</code>,{" "}
                <code className="font-mono">claude</code>,{" "}
                <code className="font-mono">copilot</code>, or{" "}
                <code className="font-mono">agy</code>) on{" "}
                <code className="font-mono">PATH</code>
                {isRemoteTarget ? " on that machine" : ""}. Desktop apps alone
                can be watched in the sidebar, but cannot start a new chat here.
              </p>
              <p className="mt-1 text-[11px] opacity-90">
                Just installed a CLI? Quit VS Code completely and reopen it
                {isRemoteTarget ? " on that machine" : ""} (Reload Window is not
                enough), or check CLI paths and storage warnings in Doctor.
              </p>
              <button
                type="button"
                onClick={onOpenDoctorModal}
                className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-amber-500"
              >
                <Activity className="h-3.5 w-3.5" />
                Open Doctor
              </button>
            </div>
          ) : (
            <div
              className={`${showMachinePicker ? "mt-3" : "mt-5"} w-full space-y-3 rounded-2xl border border-slate-200/90 bg-white/95 p-3.5 shadow-xs dark:border-slate-800 dark:bg-slate-900/90`}
            >
              <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3">
                <span
                  id="new-chat-agent-cli-label"
                  className="w-20 shrink-0 text-xs font-medium text-slate-500 dark:text-slate-400"
                >
                  Agent CLI
                </span>
                <div
                  role="radiogroup"
                  aria-labelledby="new-chat-agent-cli-label"
                  className="flex flex-wrap items-center gap-1.5"
                >
                  {AGENT_ORDER.map((id) => {
                    const info = agents.find((a) => a.id === id);
                    const supported = info?.capabilities.createSession === true;
                    const active = agentId === id;
                    const disabledReason = formatUnavailableAgentReason(
                      id,
                      info,
                      isRemoteTarget,
                    );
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
                  {formatUnavailableAgentReason(
                    agentId,
                    activeAgentInfo,
                    isRemoteTarget,
                  )}
                </p>
              )}

              {unavailableAgents.length > 0 && !targetUnavailable && (
                <details
                  data-testid="new-chat-unavailable-hint"
                  className="group/hint rounded-xl border border-slate-200/80 bg-slate-50/70 px-2.5 py-1 text-[11px] text-slate-600 md:py-1.5 dark:border-slate-800 dark:bg-slate-950/50 dark:text-slate-300"
                >
                  <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1.5 py-1 font-medium text-slate-600 hover:text-slate-900 md:min-h-0 md:py-0.5 dark:text-slate-300 dark:hover:text-slate-100 [&::-webkit-details-marker]:hidden">
                    <Info
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-slate-400 dark:text-slate-500"
                    />
                    <span className="min-w-0 flex-1">
                      {unavailableAgents
                        .map(({ id }) => AGENT_DISPLAY[id].label)
                        .join(", ")}{" "}
                      unavailable. Why?
                    </span>
                    <ChevronDown
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-slate-400 transition group-open/hint:rotate-180 dark:text-slate-500"
                    />
                  </summary>
                  <div className="mt-1.5 space-y-2 border-t border-slate-200/70 pt-2 leading-relaxed md:mt-2 dark:border-slate-800">
                    <p>
                      Podium starts new chats through each agent&apos;s CLI
                      {isRemoteTarget ? " on that machine" : ""}. You can view
                      Desktop sessions without it, but the Desktop app alone
                      can&apos;t start a chat here.
                    </p>
                    <ul className="space-y-1">
                      {unavailableAgents.map(({ id, info }) => (
                        <li key={id} className="break-words">
                          <span className="font-medium text-slate-800 dark:text-slate-200">
                            {AGENT_DISPLAY[id].label}:
                          </span>{" "}
                          {info?.cliAvailable === false ? (
                            <>
                              {AGENT_DISPLAY[id].label} CLI not found on{" "}
                              <code className="font-mono">PATH</code>
                              {isRemoteTarget ? " on that machine" : ""}.{" "}
                              Install{" "}
                              <code className="font-mono">
                                {AGENT_DISPLAY[id].cliCommand}
                              </code>{" "}
                              to start new chats.
                            </>
                          ) : (
                            formatUnavailableAgentReason(
                              id,
                              info,
                              isRemoteTarget,
                            )
                          )}
                        </li>
                      ))}
                    </ul>
                    <p className="text-slate-500 dark:text-slate-400">
                      Just installed a CLI? Quit VS Code completely and reopen
                      it{isRemoteTarget ? " on that machine" : ""} — Reload
                      Window isn&apos;t enough.
                    </p>
                    {hasInstalledUnavailableAgent && (
                      <button
                        type="button"
                        onClick={onOpenDoctorModal}
                        className="inline-flex min-h-11 items-center gap-1.5 py-1 font-medium text-indigo-600 transition hover:text-indigo-500 md:min-h-0 md:py-0 dark:text-indigo-400 dark:hover:text-indigo-300"
                      >
                        <Activity
                          aria-hidden="true"
                          className="size-3.5 md:size-3"
                        />
                        Open Doctor
                      </button>
                    )}
                  </div>
                </details>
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
                {idempotencyConflict && (
                  <div className="mt-1.5 flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        resetIdempotencyIfDraftChanged();
                        if (permMeta?.dangerous) {
                          setDraftConfig(
                            configForNewDraft(draftConfig, options),
                          );
                        }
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

          <ComposerBox
            action={{
              disabled: !canSend,
              busy: submitting,
              label: "Start new chat",
              title: `Send ${messageShortcuts()}`,
              onClick: handleSubmit,
              icon: <ArrowUp className="size-3.5 stroke-[2.25]" />,
            }}
            controls={
              <div
                ref={configBarRef}
                data-testid="draft-config-toolbar"
                className="flex min-w-0 items-center gap-0.5"
              >
                <ConfigMenu
                  fieldLabel="Model"
                  placeholder="Default"
                  value={model}
                  displayLabel={selectedModelMeta?.label ?? model}
                  title={
                    selectedModelMeta?.description
                      ? `${selectedModelMeta.label} — ${selectedModelMeta.description}`
                      : model
                        ? `Model: ${model}`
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
                  onSelect={(nextModel) =>
                    selectModelChoice({ model: nextModel })
                  }
                />

                <ConfigMenu
                  fieldLabel="Reasoning effort"
                  placeholder="Auto"
                  value={effort}
                  displayLabel={
                    effort ? formatEffortDisplay(effort) : undefined
                  }
                  title={
                    effort
                      ? `Reasoning effort: ${formatEffortDisplay(effort)}`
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
                  onSelect={(nextEffort) =>
                    selectModelChoice({ effort: nextEffort })
                  }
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
                  dangerous={Boolean(permMeta?.dangerous)}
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
                    <Loader2
                      className="h-3 w-3 animate-spin"
                      aria-hidden="true"
                    />
                    <span className="sr-only">Loading options...</span>
                  </span>
                )}
              </div>
            }
          >
            {" "}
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
              enterKeyHint="enter"
              onKeyDown={(event) => submitOnEnter(event, handleSubmit)}
              placeholder="What would you like to work on?"
              aria-label="Initial prompt"
              className="podium-composer-input max-h-40 min-h-[44px] min-w-0 flex-1 resize-none bg-transparent text-base sm:text-[15px] leading-relaxed text-slate-900 outline-none disabled:opacity-60 dark:text-slate-100"
            />
          </ComposerBox>
        </div>
      </div>
    </main>
  );
}
