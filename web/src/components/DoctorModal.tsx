import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Eye,
  FolderOpen,
  RefreshCw,
  Shield,
  Terminal,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { version as podiumVersion } from "../../../package.json";
import {
  AGENT_ORDER,
  hasDoctorWarnings,
  isAgentInstalled,
  isHookDegraded,
} from "../agentMeta";
import { configureCopilot } from "../api";
import type {
  AgentInfo,
  ClaudeHookState,
  EndpointPublicView,
  PodiumSettings,
} from "../types";

interface DoctorModalProps {
  open: boolean;
  confirmReload?: boolean;
  agents: AgentInfo[];
  endpoints?: EndpointPublicView[];
  agentsByEndpoint?: Record<string, AgentInfo[]>;
  podiumSettings: PodiumSettings | null;
  onClose: () => void;
  onRefresh: (endpointId?: string) => Promise<void>;
  onOpenRemoteApprovalModal: () => void;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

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
  confirmReload = false,
  agents,
  endpoints = [],
  agentsByEndpoint,
  podiumSettings,
  onClose,
  onRefresh,
  onOpenRemoteApprovalModal,
}: DoctorModalProps) {
  const [selectedTab, setSelectedTab] = useState<string>("local");
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  const enabledEndpoints = endpoints.filter((ep) => ep.enabled);
  const effectiveTab =
    selectedTab === "local" ||
    enabledEndpoints.some((ep) => ep.id === selectedTab)
      ? selectedTab
      : "local";
  const isRemoteTab = effectiveTab !== "local";
  const displayedAgents = isRemoteTab
    ? (agentsByEndpoint?.[effectiveTab] ?? [])
    : agents;

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  const mountedRef = useRef(true);
  const tabRefreshEpochRef = useRef(0);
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
    setRefreshing(true);
    setRefreshError(null);
    try {
      await onRefresh(isRemoteTab ? effectiveTab : undefined);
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

  const warnings = hasDoctorWarnings(
    installedAgents,
    isRemoteTab ? null : podiumSettings,
  );
  const build = document.querySelector<HTMLMetaElement>(
    'meta[name="podium-build"]',
  )?.content;
  const reload = () => {
    if (
      confirmReload &&
      !window.confirm(
        "Reload Podium? This clears unsent drafts and local delivery status in this tab.",
      )
    )
      return;
    window.location.reload();
  };

  return (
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
              className="text-sm font-semibold text-slate-900 dark:text-slate-100"
            >
              Environment Doctor
            </h2>
            {installedAgents.length > 0 && (
              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] font-medium leading-4 text-slate-500 dark:text-slate-400">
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
            className="inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800/70 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <RefreshCw
              aria-hidden="true"
              className={`size-3.5 shrink-0 ${refreshing ? "motion-safe:animate-spin" : ""}`}
            />
            <span>Re-check</span>
          </button>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            aria-label="Close environment doctor"
            className="grid size-9 shrink-0 place-items-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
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

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4 text-xs text-slate-600 dark:text-slate-300">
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
                CLI on this machine, then click Re-check.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {installedAgents.map((agent) => {
                const mode = capabilitySummary(agent);
                const pills = capabilityPills(agent);
                const claudeHook =
                  !isRemoteTab && agent.id === "claude"
                    ? podiumSettings?.claudeHook
                    : null;
                const hookBadge = claudeHook
                  ? claudeHookSummary(claudeHook.state)
                  : null;

                return (
                  <section
                    key={agent.id}
                    aria-label={agent.displayName}
                    className="rounded-xl border border-slate-200/90 bg-slate-50/75 p-3 dark:border-slate-800 dark:bg-slate-950/60"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="text-[13px] font-semibold text-slate-900 dark:text-slate-100">
                          {agent.displayName}
                        </span>
                        {agent.cliVersion ? (
                          <span className="rounded-md bg-slate-200/80 px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                            v{agent.cliVersion}
                          </span>
                        ) : agent.cliAvailable === false ? (
                          <span className="rounded-md bg-amber-100/80 px-1.5 py-0.5 text-[10.5px] font-medium text-amber-800 dark:bg-amber-950/70 dark:text-amber-300">
                            CLI not on PATH
                          </span>
                        ) : null}
                      </div>

                      <span
                        className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                          mode.interactive
                            ? "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800/70 dark:bg-emerald-950/60 dark:text-emerald-300"
                            : "border-slate-200 bg-white text-slate-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                        }`}
                      >
                        {mode.interactive ? (
                          <CheckCircle2 className="h-3 w-3" />
                        ) : (
                          <Eye className="h-3 w-3" />
                        )}
                        {mode.label}
                      </span>
                    </div>

                    <div className="mt-2 space-y-1.5 text-[11px]">
                      {agent.storagePath && (
                        <div className="flex items-start gap-1.5">
                          <FolderOpen className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-medium text-slate-700 dark:text-slate-300">
                                Storage:
                              </span>
                              <span
                                className={
                                  agent.storageReadable
                                    ? "font-medium text-emerald-700 dark:text-emerald-400"
                                    : "font-medium text-amber-700 dark:text-amber-400"
                                }
                              >
                                {agent.storageReadable
                                  ? `Readable · ${formatSessionCount(agent.sessionCount, agent.sessionCountCapped)}`
                                  : "Not readable"}
                              </span>
                            </div>
                            <code className="mt-0.5 block break-all font-mono text-[10.5px] text-slate-500 dark:text-slate-400">
                              {agent.storagePath}
                            </code>
                          </div>
                        </div>
                      )}

                      {pills.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1 pt-0.5">
                          {pills.map((pill) => (
                            <span
                              key={pill}
                              className="rounded-md border border-slate-200/80 bg-white px-1.5 py-0.5 text-[10.5px] font-medium text-slate-600 dark:border-slate-700/80 dark:bg-slate-900 dark:text-slate-300"
                            >
                              {pill}
                            </span>
                          ))}
                        </div>
                      )}

                      {claudeHook && hookBadge && (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200/80 bg-white/80 px-2.5 py-1.5 dark:border-slate-800 dark:bg-slate-900/70">
                          <div className="flex items-center gap-1.5">
                            <Shield className="h-3.5 w-3.5 shrink-0 text-indigo-500 dark:text-indigo-400" />
                            <span className="font-medium text-slate-700 dark:text-slate-300">
                              Remote approval hook:
                            </span>
                            <span
                              className={
                                hookBadge.tone === "ok"
                                  ? "font-medium text-emerald-700 dark:text-emerald-400"
                                  : hookBadge.tone === "warn"
                                    ? "font-medium text-amber-700 dark:text-amber-400"
                                    : "text-slate-500 dark:text-slate-400"
                              }
                            >
                              {hookBadge.label}
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              skipFocusRestoreRef.current = true;
                              onClose();
                              onOpenRemoteApprovalModal();
                            }}
                            className="font-medium text-indigo-600 underline decoration-indigo-300 underline-offset-2 transition hover:text-indigo-800 dark:text-indigo-400 dark:decoration-indigo-500/60 dark:hover:text-indigo-200"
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
                          {!isRemoteTab &&
                            ["localhost", "127.0.0.1", "[::1]"].includes(
                              window.location.hostname,
                            ) &&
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
                                    if (
                                      !window.confirm(
                                        a === "uninstall"
                                          ? "Remove the Agent Maestro extension and revoke its local connection?"
                                          : "Write the Agent Maestro extension in your Copilot home for Desktop and CLI? Approve it in Copilot and reopen the session if needed.",
                                      )
                                    )
                                      return;
                                    setRefreshing(true);
                                    setRefreshError(null);
                                    try {
                                      await configureCopilot(a);
                                      await onRefresh();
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
                          {!isRemoteTab &&
                            agent.connector.status !== "absent" && (
                              <span>
                                Approve the extension in Copilot. CLI may
                                require /settings experimental on and a restart.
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

        <footer className="flex shrink-0 items-center gap-1 border-t border-slate-200/80 bg-slate-50/60 px-3 py-2.5 sm:gap-3 sm:px-4 sm:py-3 dark:border-slate-800 dark:bg-slate-950/20">
          <div className="min-w-0 flex-1">
            <div className="text-[11px] font-medium text-slate-700 wrap-anywhere dark:text-slate-200">
              <span className="max-[360px]:sr-only">Podium </span>
              <span>v{podiumVersion}</span>
            </div>
            <div className="mt-0.5 font-mono text-[10px] text-slate-500 dark:text-slate-400">
              {build ? `Build ${build}` : "Development"}
            </div>
          </div>
          <button
            type="button"
            onClick={reload}
            className="h-9 shrink-0 whitespace-nowrap rounded-lg px-1 text-xs font-medium text-indigo-600 transition hover:bg-indigo-50 sm:px-2.5 dark:text-indigo-300 dark:hover:bg-indigo-500/10"
          >
            Reload Podium
          </button>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-9 shrink-0 items-center rounded-lg border border-slate-300 bg-white px-2 sm:px-3 text-xs font-medium text-slate-700 transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            Done
          </button>
        </footer>
      </div>
    </div>
  );
}
