import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  CircleArrowUp,
  CircleHelp,
  Eye,
  FolderOpen,
  RefreshCw,
  Shield,
  Terminal,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { version as podiumVersion } from "../../../package.json";
import {
  AGENT_ORDER,
  hasDoctorWarnings,
  isAgentInstalled,
  isHookDegraded,
} from "../agentMeta";
import { configureCopilot, fetchPodiumSettings } from "../api";
import type {
  AgentInfo,
  ClaudeHookState,
  EndpointPublicView,
  PodiumNodeInfo,
  PodiumSettings,
} from "../types";
import { acquireAppRootInert } from "./modalRootInert";
import { podiumBuild } from "./usePodiumUpdate";

const REMOTE_COPILOT_CONNECTOR_FEATURE = "remote_copilot_connector";
const EMPTY_ENDPOINTS: EndpointPublicView[] = [];

interface DoctorModalProps {
  open: boolean;
  initialEndpointId?: string;
  updateAvailable?: boolean;
  confirmReload?: boolean;
  agents: AgentInfo[];
  localNode?: PodiumNodeInfo | null;
  endpoints?: EndpointPublicView[];
  agentsByEndpoint?: Record<string, AgentInfo[]>;
  podiumSettings: PodiumSettings | null;
  onClose: () => void;
  onRefresh: (endpointId?: string) => Promise<void>;
  onOpenRemoteApprovalModal: (endpointId?: string) => void;
}

const FOCUSABLE_SELECTOR =
  'summary, button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const AGENT_ORDER_INDEX = new Map(AGENT_ORDER.map((id, idx) => [id, idx]));

export { hasDoctorWarnings, isAgentInstalled, isHookDegraded };

function capabilitySummary(agent: AgentInfo): {
  label: string;
  interactive: boolean;
} {
  if (agent.capabilities.sendMessage) {
    return {
      label: agent.capabilities.steerTurn
        ? "Interactive · steer"
        : "Interactive",
      interactive: true,
    };
  }
  return {
    label: "Watch only",
    interactive: false,
  };
}

function capabilityPills(agent: AgentInfo): string[] {
  const pills: string[] = [];
  if (agent.capabilities.liveTail) {
    pills.push("Live watch");
  }
  if (agent.capabilities.sendMessage) {
    pills.push("Send");
  }
  if (agent.capabilities.steerTurn) {
    pills.push("Steer");
  }
  if (agent.capabilities.approveInteraction) {
    pills.push("Approvals");
  }
  if (agent.capabilities.interruptTurn) {
    pills.push("Stop");
  }
  if (agent.capabilities.forkSession) {
    pills.push("Fork");
  }
  if (agent.capabilities.renameSession) {
    pills.push("Rename");
  }
  if (agent.capabilities.deleteSession) {
    pills.push("Delete");
  }
  if (agent.capabilities.configureSession) {
    pills.push("Model / Mode");
  }
  if (agent.capabilities.createSession) {
    pills.push("New chat");
  }
  return pills;
}

function claudeHookSummary(state: ClaudeHookState): {
  label: string;
  tone: "ok" | "muted" | "warn";
} {
  switch (state) {
    case "installed":
      return { label: "Configured", tone: "ok" };
    case "not_installed":
      return { label: "Not configured", tone: "muted" };
    case "port_mismatch":
    case "secret_mismatch":
      return { label: "Needs update", tone: "warn" };
    case "secret_locked":
      return { label: "SecretStorage locked", tone: "warn" };
    case "invalid_settings":
      return { label: "Invalid settings.json", tone: "warn" };
    case "unsupported":
      return { label: "Unsupported", tone: "warn" };
  }
}

function formatSessionCount(count: number, capped?: boolean): string {
  if (capped) {
    return `${count}+ sessions`;
  }
  return `${count} ${count === 1 ? "session" : "sessions"}`;
}

export function DoctorModal({
  open,
  initialEndpointId = "local",
  updateAvailable = false,
  confirmReload = false,
  agents,
  localNode = null,
  endpoints = EMPTY_ENDPOINTS,
  agentsByEndpoint,
  podiumSettings,
  onClose,
  onRefresh,
  onOpenRemoteApprovalModal,
}: DoctorModalProps) {
  const [selectedTab, setSelectedTab] = useState<string>(initialEndpointId);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [remoteSettingsById, setRemoteSettingsById] = useState<
    Record<string, PodiumSettings | null>
  >({});

  const enabledEndpoints = endpoints.filter((ep) => ep.enabled);
  const effectiveTab =
    selectedTab === "local" ||
    enabledEndpoints.some((ep) => ep.id === selectedTab)
      ? selectedTab
      : "local";
  const isRemoteTab = effectiveTab !== "local";
  const selectedEndpoint = isRemoteTab
    ? (enabledEndpoints.find((ep) => ep.id === effectiveTab) ?? null)
    : null;
  const displayedAgents = isRemoteTab
    ? (agentsByEndpoint?.[effectiveTab] ?? [])
    : agents;
  const activeTabSettings = isRemoteTab
    ? (remoteSettingsById[effectiveTab] ?? null)
    : podiumSettings;

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  const mountedRef = useRef(true);
  const tabRefreshEpochRef = useRef(0);
  const settingsRefreshEpochRef = useRef(0);
  const skipFocusRestoreRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (open) {
      setSelectedTab(initialEndpointId);
    }
  }, [open, initialEndpointId]);

  useEffect(() => {
    tabRefreshEpochRef.current += 1;
    setRefreshError(null);
    if (!open) {
      setRefreshing(false);
      return;
    }

    skipFocusRestoreRef.current = false;
    previouslyFocusedRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;

    const releaseInert = acquireAppRootInert();

    const focusTarget = closeButtonRef.current ?? dialogRef.current;
    focusTarget?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }

      if (event.key !== "Tab") {
        return;
      }

      const container = dialogRef.current;
      if (!container) {
        return;
      }
      const focusables = Array.from(
        container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
      );
      if (focusables.length === 0) {
        event.preventDefault();
        container.focus();
        return;
      }

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (event.shiftKey) {
        if (
          !container.contains(active) ||
          active === container ||
          active === first
        ) {
          event.preventDefault();
          last.focus();
        }
      } else if (
        !container.contains(active) ||
        active === container ||
        active === last
      ) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      releaseInert();
      // `skipFocusRestoreRef` is required when handing off to another modal
      // (e.g. Configure -> RemoteApprovalModal) because React runs this cleanup
      // before the sibling modal's effect mounts its dialog into the DOM.
      const shouldSkipRestore =
        skipFocusRestoreRef.current ||
        document.querySelector('[role="dialog"][aria-modal="true"]') !== null;
      skipFocusRestoreRef.current = false;
      if (!shouldSkipRestore) {
        const prev = previouslyFocusedRef.current;
        if (
          prev &&
          prev !== document.body &&
          prev.isConnected &&
          prev.getClientRects().length > 0
        ) {
          prev.focus();
        } else {
          const candidates = document.querySelectorAll<HTMLElement>(
            "[data-doctor-trigger], [data-modal-focus-fallback]",
          );
          for (const el of candidates) {
            if (
              !el.hasAttribute("disabled") &&
              el.getClientRects().length > 0
            ) {
              el.focus();
              break;
            }
          }
        }
      }
      previouslyFocusedRef.current = null;
    };
  }, [open]);

  useEffect(() => {
    if (
      selectedTab !== "local" &&
      !endpoints.some((ep) => ep.enabled && ep.id === selectedTab)
    ) {
      setSelectedTab("local");
    }
  }, [endpoints, selectedTab]);

  const hasRemoteAgents = Boolean(
    isRemoteTab && agentsByEndpoint && effectiveTab in agentsByEndpoint,
  );
  const hasRemoteSettings = Boolean(
    isRemoteTab && effectiveTab in remoteSettingsById,
  );

  useEffect(() => {
    if (!open) {
      setRemoteSettingsById((prev) =>
        Object.keys(prev).length > 0 ? {} : prev,
      );
    }
  }, [open]);

  useEffect(() => {
    tabRefreshEpochRef.current += 1;
    setRefreshError(null);
    setRefreshing(false);
    if (!open || !isRemoteTab || hasRemoteAgents) {
      return;
    }
    const epoch = tabRefreshEpochRef.current;
    setRefreshing(true);
    void onRefresh(effectiveTab)
      .catch((err) => {
        if (mountedRef.current && tabRefreshEpochRef.current === epoch) {
          setRefreshError(
            err instanceof Error
              ? err.message
              : "Failed to check remote environment",
          );
        }
      })
      .finally(() => {
        if (mountedRef.current && tabRefreshEpochRef.current === epoch) {
          setRefreshing(false);
        }
      });
  }, [open, isRemoteTab, effectiveTab, hasRemoteAgents, onRefresh]);

  useEffect(() => {
    settingsRefreshEpochRef.current += 1;
    if (
      !open ||
      !isRemoteTab ||
      !localNode?.authRequired ||
      hasRemoteSettings
    ) {
      return;
    }
    const epoch = settingsRefreshEpochRef.current;
    void fetchPodiumSettings({ endpointId: effectiveTab })
      .then((settings) => {
        if (mountedRef.current && settingsRefreshEpochRef.current === epoch) {
          setRemoteSettingsById((prev) => ({
            ...prev,
            [effectiveTab]: settings,
          }));
        }
      })
      .catch(() => {
        if (mountedRef.current && settingsRefreshEpochRef.current === epoch) {
          setRemoteSettingsById((prev) => ({
            ...prev,
            [effectiveTab]: null,
          }));
        }
      });
  }, [
    open,
    isRemoteTab,
    effectiveTab,
    hasRemoteSettings,
    localNode?.authRequired,
  ]);

  if (!open) {
    return null;
  }

  const installedAgents = displayedAgents
    .filter(isAgentInstalled)
    .sort(
      (a, b) =>
        (AGENT_ORDER_INDEX.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
        (AGENT_ORDER_INDEX.get(b.id) ?? Number.MAX_SAFE_INTEGER),
    );

  const handleRefresh = async () => {
    if (refreshing) {
      return;
    }
    const epoch = ++tabRefreshEpochRef.current;
    const settingsEpoch = ++settingsRefreshEpochRef.current;
    setRefreshing(true);
    setRefreshError(null);
    try {
      await onRefresh(isRemoteTab ? effectiveTab : undefined);
      if (isRemoteTab && localNode?.authRequired) {
        const remoteSettings = await fetchPodiumSettings({
          endpointId: effectiveTab,
        }).catch(() => null);
        if (
          mountedRef.current &&
          settingsRefreshEpochRef.current === settingsEpoch
        ) {
          setRemoteSettingsById((prev) => ({
            ...prev,
            [effectiveTab]: remoteSettings,
          }));
        }
      }
    } catch (err) {
      if (mountedRef.current && tabRefreshEpochRef.current === epoch) {
        setRefreshError(
          err instanceof Error ? err.message : "Failed to re-check environment",
        );
      }
    } finally {
      if (mountedRef.current && tabRefreshEpochRef.current === epoch) {
        setRefreshing(false);
      }
    }
  };

  const warnings = hasDoctorWarnings(installedAgents, activeTabSettings);
  const build = podiumBuild();
  const reload = () => {
    if (
      confirmReload &&
      !window.confirm(
        "Update Podium? Reloading clears unsent drafts and local delivery status in this tab.",
      )
    )
      return;
    window.location.reload();
  };

  const modalContent = (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/55 p-2 backdrop-blur-xs sm:p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="doctor-modal-title"
        tabIndex={-1}
        className="flex max-h-[calc(100dvh-1rem)] w-full min-w-0 max-w-lg sm:max-h-[calc(100dvh-2rem)] flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xl outline-none dark:border-slate-800 dark:bg-slate-900 dark:shadow-2xl dark:shadow-black/50 dark:ring-1 dark:ring-white/10"
      >
        <header className="flex shrink-0 items-center gap-1 border-b border-slate-200/80 py-2.5 pl-3 pr-1.5 min-[390px]:gap-2 sm:py-3 sm:pl-4 sm:pr-3 dark:border-slate-800">
          <div className="hidden size-9 shrink-0 items-center justify-center rounded-xl bg-indigo-50 text-indigo-600 min-[390px]:flex dark:bg-indigo-500/15 dark:text-indigo-300">
            <Activity className="size-5" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <h2
              id="doctor-modal-title"
              className="text-base font-semibold tracking-tight text-slate-900 dark:text-slate-100"
            >
              Doctor
            </h2>
            {installedAgents.length > 0 && (
              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs font-medium leading-4 text-slate-500 dark:text-slate-400">
                <span className="whitespace-nowrap">
                  {installedAgents.length}{" "}
                  {installedAgents.length === 1 ? "agent" : "agents"}
                </span>
                <span
                  className={`inline-flex items-center gap-1 whitespace-nowrap ${warnings ? "text-amber-700 dark:text-amber-400" : "text-emerald-700 dark:text-emerald-400"}`}
                >
                  <span
                    aria-hidden="true"
                    className="size-1.5 rounded-full bg-current"
                  />
                  {warnings ? "Warnings" : "Healthy"}
                </span>
              </div>
            )}
          </div>
          <button
            type="button"
            disabled={refreshing}
            onClick={() => void handleRefresh()}
            title="Re-run environment checks"
            aria-label="Re-run environment checks"
            className="grid size-11 shrink-0 place-items-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
          >
            <RefreshCw
              aria-hidden="true"
              className={`size-4 ${refreshing ? "motion-safe:animate-spin" : ""}`}
            />
          </button>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            aria-label="Close Doctor"
            className="grid size-11 shrink-0 place-items-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
          >
            <X className="size-4" />
          </button>
        </header>

        {enabledEndpoints.length > 0 && (
          <div
            role="tablist"
            aria-label="Inspect machine"
            data-testid="doctor-machine-tabs"
            className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-slate-200/80 px-4 py-2 dark:border-slate-800"
          >
            <button
              type="button"
              role="tab"
              aria-selected={effectiveTab === "local"}
              onClick={() => {
                setSelectedTab("local");
                setRefreshError(null);
              }}
              className={`shrink-0 rounded-md px-2.5 py-1 text-xs font-medium transition ${
                effectiveTab === "local"
                  ? "bg-indigo-100 text-indigo-800 dark:bg-indigo-500/25 dark:text-indigo-200"
                  : "text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
              }`}
            >
              Local
            </button>
            {enabledEndpoints.map((ep) => (
              <button
                key={ep.id}
                type="button"
                role="tab"
                aria-selected={effectiveTab === ep.id}
                onClick={() => {
                  setSelectedTab(ep.id);
                  setRefreshError(null);
                }}
                className={`shrink-0 rounded-md px-2.5 py-1 text-xs font-medium transition ${
                  effectiveTab === ep.id
                    ? "bg-indigo-100 text-indigo-800 dark:bg-indigo-500/25 dark:text-indigo-200"
                    : "text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
                }`}
              >
                {ep.name}
              </button>
            ))}
          </div>
        )}

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-1 text-xs text-slate-600 dark:text-slate-300">
          {refreshError && (
            <div
              role="alert"
              className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300"
            >
              {refreshError}
            </div>
          )}

          {installedAgents.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-slate-200 px-4 py-10 text-center dark:border-slate-800">
              <Terminal className="mb-2 h-6 w-6 text-slate-400" />
              <p className="font-medium text-slate-800 dark:text-slate-200">
                {isRemoteTab
                  ? "No remote agents detected"
                  : "No local agents detected"}
              </p>
              <p className="mt-1 max-w-xs text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                Install Codex, Claude Code, GitHub Copilot CLI, or Antigravity
                CLI on this machine, then use the refresh icon above.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-slate-200/90 dark:divide-slate-700/75">
              {installedAgents.map((agent) => {
                const mode = capabilitySummary(agent);
                const pills = capabilityPills(agent);
                const claudeHook =
                  agent.id === "claude"
                    ? (activeTabSettings?.claudeHook ?? null)
                    : null;
                const hookBadge = claudeHook
                  ? claudeHookSummary(claudeHook.state)
                  : null;
                const isLocalhostOrigin = [
                  "localhost",
                  "127.0.0.1",
                  "[::1]",
                ].includes(window.location.hostname);
                const canManageLocalConnector =
                  !isRemoteTab &&
                  (isLocalhostOrigin || Boolean(localNode?.authRequired));
                const remoteSupportsConnector = Boolean(
                  selectedEndpoint?.features?.includes(
                    REMOTE_COPILOT_CONNECTOR_FEATURE,
                  ),
                );
                const canManageRemoteConnector = Boolean(
                  isRemoteTab &&
                  localNode?.authRequired &&
                  selectedEndpoint &&
                  selectedEndpoint.status === "connected" &&
                  selectedEndpoint.nodeId &&
                  selectedEndpoint.hasApiKey &&
                  remoteSupportsConnector,
                );
                const canManageConnector = isRemoteTab
                  ? canManageRemoteConnector
                  : canManageLocalConnector;

                return (
                  <section
                    key={agent.id}
                    aria-label={agent.displayName}
                    className="py-2"
                  >
                    <details className="group/agent">
                      <summary className="flex cursor-pointer list-none items-center gap-3 rounded-lg py-2 outline-offset-4 [&::-webkit-details-marker]:hidden">
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-2.5">
                            <span
                              aria-hidden="true"
                              className={`size-2 shrink-0 rounded-full ${agent.warnings.length || (!agent.storageReadable && !agent.storageMissing) || agent.cliAvailable === false ? "bg-amber-500" : "bg-emerald-500"}`}
                            />
                            <span className="text-[15px] font-semibold tracking-tight text-slate-900 dark:text-slate-100">
                              {agent.displayName}
                            </span>
                          </span>
                          <span className="mt-1 ml-[18px] flex flex-wrap items-center gap-x-1.5 text-xs text-slate-600 dark:text-slate-300">
                            {mode.interactive ? null : (
                              <Eye className="size-3.5" />
                            )}
                            <span>{mode.label}</span>
                            <span aria-hidden="true">·</span>
                            <span>
                              {agent.storageReadable
                                ? formatSessionCount(
                                    agent.sessionCount,
                                    agent.sessionCountCapped,
                                  )
                                : agent.storageMissing
                                  ? "No sessions yet"
                                  : "Storage unreadable"}
                            </span>
                          </span>
                        </span>
                        {agent.cliAvailable === false ? (
                          <span className="text-xs text-amber-700 dark:text-amber-400">
                            CLI not on PATH
                          </span>
                        ) : (
                          agent.cliVersion && (
                            <span className="font-mono text-xs text-slate-500 dark:text-slate-400">
                              v{agent.cliVersion}
                            </span>
                          )
                        )}
                        <ChevronDown
                          aria-hidden="true"
                          className="size-4 shrink-0 text-slate-500 group-open/agent:rotate-180 dark:text-slate-300"
                        />
                      </summary>
                      <div className="ml-[18px] mt-1 mb-2 space-y-3 rounded-lg bg-slate-50 p-3 text-xs leading-5 dark:bg-slate-950/60">
                        {agent.storagePath && (
                          <div>
                            <div className="flex items-center gap-1.5 font-medium text-slate-900 dark:text-white">
                              <FolderOpen className="size-3.5" /> Session
                              storage
                            </div>
                            <code className="mt-0.5 block break-all">
                              {agent.storagePath}
                            </code>
                          </div>
                        )}
                        {pills.length > 0 && (
                          <div>
                            <p className="mb-1 font-medium text-slate-900 dark:text-white">
                              Available controls
                            </p>
                            <ul className="grid grid-cols-2 gap-x-2 gap-y-1">
                              {pills.map((pill) => (
                                <li
                                  key={pill}
                                  className="flex items-center gap-1.5"
                                >
                                  <CheckCircle2 className="size-3.5 shrink-0 text-emerald-700 dark:text-emerald-400" />
                                  {pill}
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    </details>
                    <div className="ml-[18px] space-y-2 text-xs">
                      {claudeHook && hookBadge && (
                        <div className="mb-1 mt-1 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 rounded-xl bg-indigo-50/80 py-2 pr-2 pl-3 dark:bg-indigo-400/10">
                          <div>
                            <div className="flex items-center gap-1.5 font-medium text-slate-900 dark:text-indigo-100">
                              <Shield className="size-3.5" />
                              Remote approvals
                            </div>
                            <p className="mt-0.5 text-slate-600 dark:text-slate-300">
                              {hookBadge.label}
                            </p>
                          </div>
                          <button
                            type="button"
                            className="min-h-10 rounded-lg border border-indigo-200 bg-white px-3 font-semibold text-indigo-700 shadow-xs hover:bg-indigo-50 dark:border-indigo-400/40 dark:bg-indigo-400/10 dark:text-indigo-200"
                            onClick={() => {
                              skipFocusRestoreRef.current = true;
                              onClose();
                              onOpenRemoteApprovalModal(
                                isRemoteTab ? effectiveTab : "local",
                              );
                            }}
                          >
                            Configure
                          </button>
                        </div>
                      )}

                      {claudeHook?.warning && (
                        <div className="flex items-start gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-200">
                          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                          <span className="leading-relaxed">
                            {claudeHook.warning}
                          </span>
                        </div>
                      )}

                      {agent.id === "copilot" && agent.connector && (
                        <div
                          className="flex flex-wrap items-center gap-2 text-xs"
                          data-testid="copilot-connector"
                        >
                          <span>
                            External replies ·{" "}
                            {agent.connector.status === "absent"
                              ? "Not installed"
                              : agent.connector.status === "repair"
                                ? "Repair needed"
                                : "Installed"}{" "}
                            · {agent.connector.connected} connected
                          </span>
                          {canManageConnector &&
                            (["install", "repair", "uninstall"] as const)
                              .filter((a) =>
                                agent.connector?.status === "absent"
                                  ? a === "install"
                                  : a !== "install",
                              )
                              .map((a) => (
                                <button
                                  type="button"
                                  key={a}
                                  disabled={refreshing}
                                  className="font-semibold text-indigo-600 dark:text-indigo-400"
                                  onClick={async () => {
                                    const targetLabel =
                                      isRemoteTab && selectedEndpoint
                                        ? ` on ${selectedEndpoint.name}`
                                        : "";
                                    if (
                                      !window.confirm(
                                        a === "uninstall"
                                          ? `Remove the Agent Maestro extension and revoke its connection${targetLabel}?`
                                          : `Write the Agent Maestro extension in your Copilot home${targetLabel} for Desktop and CLI? Approve it in Copilot and reopen the session if needed.`,
                                      )
                                    )
                                      return;
                                    setRefreshing(true);
                                    setRefreshError(null);
                                    try {
                                      await configureCopilot(
                                        a,
                                        isRemoteTab && selectedEndpoint?.nodeId
                                          ? {
                                              endpointId: selectedEndpoint.id,
                                              ownerNodeId:
                                                selectedEndpoint.nodeId,
                                            }
                                          : undefined,
                                      );
                                      await onRefresh(
                                        isRemoteTab ? effectiveTab : undefined,
                                      );
                                    } catch (err) {
                                      setRefreshError(
                                        err instanceof Error
                                          ? err.message
                                          : "Update failed",
                                      );
                                    } finally {
                                      setRefreshing(false);
                                    }
                                  }}
                                >
                                  {a.charAt(0).toUpperCase() + a.slice(1)}
                                </button>
                              ))}
                          {isRemoteTab &&
                            selectedEndpoint &&
                            !remoteSupportsConnector && (
                              <span className="text-amber-700 dark:text-amber-300">
                                Update Agent Maestro on {selectedEndpoint.name}{" "}
                                to manage Copilot connector remotely.
                              </span>
                            )}
                          {agent.connector.status !== "absent" && (
                            <span>
                              Approve the extension in Copilot. CLI may require
                              /settings experimental on and a restart.
                            </span>
                          )}
                        </div>
                      )}
                      {agent.warnings.map((warning, idx) => (
                        <div
                          key={`${agent.id}-warn-${idx}`}
                          className="flex items-start gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-200"
                        >
                          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                          <span className="leading-relaxed">{warning}</span>
                        </div>
                      ))}
                    </div>
                  </section>
                );
              })}
            </div>
          )}
        </div>

        <footer className="flex shrink-0 items-center gap-1.5 border-t border-slate-200/80 bg-slate-50/60 px-3 py-2.5 sm:gap-2 sm:px-4 sm:py-3 dark:border-slate-800 dark:bg-slate-950/20">
          <div className="min-w-0 flex-1">
            <div className="text-xs font-medium text-slate-700 wrap-anywhere dark:text-slate-200">
              <span className="font-newsreader">Podium</span>{" "}
              <span>v{podiumVersion}</span>
            </div>
            <div className="mt-0.5 font-mono text-[11px] text-slate-600 dark:text-slate-400">
              {build ? `Build ${build}` : "Development"}
            </div>
          </div>
          <a
            href="https://github.com/Joouis/agent-maestro/blob/main/docs/user-guide.md"
            target="_blank"
            rel="noopener noreferrer"
            aria-label="User guide"
            title="User guide"
            className="grid size-10 shrink-0 place-items-center rounded-lg text-slate-500 transition hover:bg-slate-200/70 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white"
          >
            <CircleHelp className="size-4" aria-hidden="true" />
          </a>
          {updateAvailable && (
            <button
              type="button"
              onClick={reload}
              title="Reload Podium from this host"
              className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg bg-indigo-600 px-3 text-xs font-medium text-white transition hover:bg-indigo-700"
            >
              <CircleArrowUp className="size-4" aria-hidden="true" />
              Update
            </button>
          )}
        </footer>
      </div>
    </div>
  );

  return typeof document !== "undefined"
    ? createPortal(modalContent, document.body)
    : modalContent;
}
