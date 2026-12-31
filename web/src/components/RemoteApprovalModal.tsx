import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  RefreshCw,
  Server,
  Shield,
  ShieldAlert,
  ShieldOff,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import {
  fetchPodiumSettings,
  installClaudeHook,
  uninstallClaudeHook,
  updateFleetAwayMode,
  updatePodiumSettings,
} from "../api";
import type {
  ClaudeHookState,
  EndpointPublicView,
  FleetAwayHookTarget,
  FleetAwayModeHostResult,
  PodiumNodeInfo,
  PodiumSettings,
} from "../types";
import { acquireAppRootInert } from "./modalRootInert";

const PEER_RESPONDER_FEATURE = "peer_responder";
const EMPTY_ENDPOINTS: EndpointPublicView[] = [];

interface RemoteApprovalModalProps {
  open: boolean;
  settings: PodiumSettings | null;
  localNode?: PodiumNodeInfo | null;
  endpoints?: EndpointPublicView[];
  /** Optional initial machine tab (`"local"` or endpointId) when opened from Doctor. */
  initialEndpointId?: string;
  /** Optional initial Fleet Away Mode results (e.g., when header toggle found hosts missing hooks). */
  initialFleetResults?: FleetAwayModeHostResult[] | null;
  /** Preferred fallback focus selector when the original trigger element unmounted (e.g. opened from Doctor). */
  returnFocusSelector?: string;
  onClose: () => void;
  onInstallHook: (options?: { allowPortRepair?: boolean }) => Promise<void>;
  onUninstallHook: () => Promise<void>;
  onToggleAwayMode: (awayMode: boolean) => Promise<void>;
  onLocalSettingsUpdated?: (settings: PodiumSettings) => void;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function statusBadge(state: ClaudeHookState): {
  label: string;
  className: string;
  Icon: typeof Shield;
} {
  switch (state) {
    case "installed":
      return {
        label: "Configured",
        className:
          "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800/70",
        Icon: CheckCircle2,
      };
    case "not_installed":
      return {
        label: "Not configured",
        className:
          "bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700",
        Icon: ShieldOff,
      };
    case "port_mismatch":
    case "secret_mismatch":
      return {
        label: "Needs update",
        className:
          "bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800/70",
        Icon: AlertTriangle,
      };
    case "secret_locked":
      return {
        label: "SecretStorage locked",
        className:
          "bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800/70",
        Icon: ShieldAlert,
      };
    case "invalid_settings":
      return {
        label: "Invalid settings.json",
        className:
          "bg-red-50 text-red-700 border-red-200 dark:bg-red-950/60 dark:text-red-300 dark:border-red-800/70",
        Icon: ShieldAlert,
      };
    case "unsupported":
      return {
        label: "Unsupported",
        className:
          "bg-red-50 text-red-700 border-red-200 dark:bg-red-950/60 dark:text-red-300 dark:border-red-800/70",
        Icon: ShieldAlert,
      };
  }
}

export function RemoteApprovalModal({
  open,
  settings,
  localNode = null,
  endpoints = EMPTY_ENDPOINTS,
  initialEndpointId,
  initialFleetResults = null,
  returnFocusSelector,
  onClose,
  onInstallHook,
  onUninstallHook,
  onToggleAwayMode,
  onLocalSettingsUpdated,
}: RemoteApprovalModalProps) {
  const [busyAction, setBusyAction] = useState<
    | "install"
    | "uninstall"
    | "toggle"
    | "fleet_on"
    | "fleet_off"
    | "fleet_remove"
    | "refresh"
    | null
  >(null);
  const [loadingPeers, setLoadingPeers] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [justInstalled, setJustInstalled] = useState(false);
  const [selectedTarget, setSelectedTarget] = useState<string>("local");
  const [peerSettingsById, setPeerSettingsById] = useState<
    Record<string, PodiumSettings | null>
  >({});
  const [peerErrorsById, setPeerErrorsById] = useState<Record<string, string>>(
    {},
  );
  const [fleetResults, setFleetResults] = useState<
    FleetAwayModeHostResult[] | null
  >(null);
  const [pendingFleetInstallTargets, setPendingFleetInstallTargets] =
    useState<Array<{
      endpointId: string;
      name: string;
      ownerNodeId: string;
      state: ClaudeHookState;
      allowPortRepair: boolean;
    }> | null>(null);
  const [unavailableInstallPeers, setUnavailableInstallPeers] = useState<
    Array<{ name: string; reason: string }>
  >([]);
  const [pendingFleetRemovePlan, setPendingFleetRemovePlan] = useState<{
    targets: Array<{
      endpointId: string;
      name: string;
      ownerNodeId?: string;
      action: "uninstall" | "away_off";
    }>;
    skipped: FleetAwayModeHostResult[];
  } | null>(null);

  const enabledEndpoints = useMemo(
    () => endpoints.filter((ep) => ep.enabled),
    [endpoints],
  );
  const onlineEndpoints = useMemo(
    () => enabledEndpoints.filter((ep) => ep.status === "connected"),
    [enabledEndpoints],
  );
  const canUseFleet = Boolean(
    localNode?.authRequired && enabledEndpoints.length > 0,
  );
  const effectiveTarget =
    selectedTarget === "local" ||
    enabledEndpoints.some((ep) => ep.id === selectedTarget)
      ? selectedTarget
      : "local";
  const selectedPeer =
    effectiveTarget !== "local"
      ? (enabledEndpoints.find((ep) => ep.id === effectiveTarget) ?? null)
      : null;

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const doneButtonRef = useRef<HTMLButtonElement | null>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  const busyActionRef = useRef(busyAction);
  busyActionRef.current = busyAction;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const loadingPeersRef = useRef(false);
  // Snapshot the preferred fallback selector while open so clearing the prop
  // alongside `open={false}` does not erase it before close cleanup runs.
  const openReturnFocusSelectorRef = useRef<string | undefined>(undefined);
  if (open) {
    openReturnFocusSelectorRef.current = returnFocusSelector;
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const onlineEndpointIdsKey = onlineEndpoints.map((ep) => ep.id).join(",");
  const onlineEndpointsRef = useRef(onlineEndpoints);
  onlineEndpointsRef.current = onlineEndpoints;
  const enabledEndpointsRef = useRef(enabledEndpoints);
  enabledEndpointsRef.current = enabledEndpoints;
  const lastAutoLoadedKeyRef = useRef<string>("");

  const refreshOnlinePeerSettings = useCallback(async (): Promise<{
    settingsById: Record<string, PodiumSettings | null>;
    errorsById: Record<string, string>;
  }> => {
    const currentOnline = onlineEndpointsRef.current;
    if (!canUseFleet || currentOnline.length === 0) {
      loadingPeersRef.current = false;
      setLoadingPeers(false);
      return { settingsById: {}, errorsById: {} };
    }
    const seq = ++loadSeqRef.current;
    loadingPeersRef.current = true;
    setLoadingPeers(true);
    try {
      const settled = await Promise.allSettled(
        currentOnline.map(async (ep) => ({
          id: ep.id,
          settings: await fetchPodiumSettings({ endpointId: ep.id }),
        })),
      );
      const nextSettings: Record<string, PodiumSettings | null> = {};
      const nextErrors: Record<string, string> = {};
      settled.forEach((res, idx) => {
        const ep = currentOnline[idx]!;
        if (res.status === "fulfilled") {
          nextSettings[ep.id] = res.value.settings;
        } else {
          nextSettings[ep.id] = null;
          nextErrors[ep.id] =
            res.reason instanceof Error
              ? res.reason.message
              : "Failed to read settings";
        }
      });
      if (mountedRef.current && loadSeqRef.current === seq) {
        setPeerSettingsById(nextSettings);
        setPeerErrorsById(nextErrors);
      }
      return { settingsById: nextSettings, errorsById: nextErrors };
    } finally {
      if (mountedRef.current && loadSeqRef.current === seq) {
        loadingPeersRef.current = false;
        setLoadingPeers(false);
      }
    }
  }, [canUseFleet]);

  const hasMissingOnlinePeerSettings = onlineEndpoints.some(
    (ep) => !(ep.id in peerSettingsById),
  );

  useEffect(() => {
    if (!open) {
      loadSeqRef.current += 1;
      lastAutoLoadedKeyRef.current = "";
      loadingPeersRef.current = false;
      setLoadingPeers(false);
      setFleetResults(null);
      setPendingFleetInstallTargets(null);
      setUnavailableInstallPeers([]);
      setPendingFleetRemovePlan(null);
      setPeerSettingsById((prev) => (Object.keys(prev).length > 0 ? {} : prev));
      setPeerErrorsById((prev) => (Object.keys(prev).length > 0 ? {} : prev));
      return;
    }
    if (initialFleetResults && initialFleetResults.length > 0) {
      setFleetResults(initialFleetResults);
    }
    if (
      initialEndpointId &&
      (initialEndpointId === "local" ||
        enabledEndpointsRef.current.some((ep) => ep.id === initialEndpointId))
    ) {
      setSelectedTarget(initialEndpointId);
    } else {
      setSelectedTarget("local");
    }
  }, [open, initialEndpointId, initialFleetResults]);

  useEffect(() => {
    if (lastAutoLoadedKeyRef.current !== onlineEndpointIdsKey) {
      lastAutoLoadedKeyRef.current = "";
    }
    if (!open || !canUseFleet || !onlineEndpointIdsKey) {
      if (!onlineEndpointIdsKey) {
        loadSeqRef.current += 1;
        loadingPeersRef.current = false;
        setLoadingPeers(false);
      }
      return;
    }
    if (busyAction !== null || loadingPeersRef.current) {
      return;
    }
    if (
      lastAutoLoadedKeyRef.current === onlineEndpointIdsKey &&
      !hasMissingOnlinePeerSettings
    ) {
      return;
    }
    lastAutoLoadedKeyRef.current = onlineEndpointIdsKey;
    void refreshOnlinePeerSettings();
  }, [
    open,
    canUseFleet,
    onlineEndpointIdsKey,
    busyAction,
    loadingPeers,
    hasMissingOnlinePeerSettings,
    refreshOnlinePeerSettings,
  ]);

  // Manage initial focus, Tab focus trap, Escape dismissal, and focus restoration
  // on close. Reset transient feedback when closed.
  useEffect(() => {
    if (!open) {
      setError(null);
      setJustInstalled(false);
      return;
    }

    previouslyFocusedRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;

    const releaseInert = acquireAppRootInert();

    const focusTarget = closeButtonRef.current ?? dialogRef.current;
    focusTarget?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (!event.isComposing && busyActionRef.current === null) {
          event.preventDefault();
          onCloseRef.current();
        }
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
      const prev = previouslyFocusedRef.current;
      if (
        prev &&
        prev !== document.body &&
        prev.isConnected &&
        prev.getClientRects().length > 0
      ) {
        prev.focus();
      } else {
        // Check preferred fallback selector first (e.g. Doctor trigger when opened via Configure)
        // before generic triggers so DOM order in the sidebar never steals focus.
        const fallbackSelectors = [
          openReturnFocusSelectorRef.current,
          "[data-remote-approval-trigger]",
          "[data-doctor-trigger]",
          "[data-modal-focus-fallback]",
        ].filter((s): s is string => Boolean(s));
        outer: for (const selector of fallbackSelectors) {
          const candidates = document.querySelectorAll<HTMLElement>(selector);
          for (const el of candidates) {
            if (
              !el.hasAttribute("disabled") &&
              el.getClientRects().length > 0
            ) {
              el.focus();
              break outer;
            }
          }
        }
      }
      openReturnFocusSelectorRef.current = undefined;
      previouslyFocusedRef.current = null;
    };
  }, [open]);

  const activeSettings = selectedPeer
    ? (peerSettingsById[selectedPeer.id] ?? null)
    : settings;

  // If an install/uninstall action finishes and unmounts the previously focused
  // button while the modal remains open, keep focus inside the dialog.
  useEffect(() => {
    if (!open || busyAction !== null) {
      return;
    }
    const container = dialogRef.current;
    if (container && !container.contains(document.activeElement)) {
      (doneButtonRef.current ?? closeButtonRef.current ?? container).focus();
    }
  }, [open, busyAction, activeSettings?.claudeHook.state]);

  if (!open) {
    return null;
  }

  const hook = activeSettings?.claudeHook;
  const state: ClaudeHookState = hook?.state ?? "not_installed";
  const badge = statusBadge(state);
  const BadgeIcon = badge.Icon;

  const remoteCanMutate = Boolean(
    !selectedPeer ||
    (localNode?.authRequired &&
      selectedPeer.status === "connected" &&
      selectedPeer.nodeId &&
      selectedPeer.hasApiKey),
  );
  const remoteSupportsPeerResponder = Boolean(
    !selectedPeer || selectedPeer.features?.includes(PEER_RESPONDER_FEATURE),
  );

  const canInstall =
    activeSettings !== null &&
    remoteCanMutate &&
    remoteSupportsPeerResponder &&
    (state === "not_installed" ||
      state === "port_mismatch" ||
      state === "secret_mismatch" ||
      state === "secret_locked");
  const isRepair = state !== "not_installed";
  const canUninstall =
    activeSettings !== null &&
    remoteCanMutate &&
    (state === "installed" ||
      state === "port_mismatch" ||
      state === "secret_mismatch" ||
      state === "secret_locked");
  const awayMode = Boolean(activeSettings?.awayMode);
  const awayEffective = Boolean(activeSettings?.awayModeEffective);

  const hasFleetMismatch =
    canUseFleet &&
    settings !== null &&
    onlineEndpoints.some((ep) => {
      const peerSettings = peerSettingsById[ep.id];
      return peerSettings !== undefined && peerSettings !== null
        ? peerSettings.awayMode !== settings.awayMode
        : false;
    });

  const runAction = async (
    kind:
      | "install"
      | "uninstall"
      | "toggle"
      | "fleet_on"
      | "fleet_off"
      | "fleet_remove"
      | "refresh",
    fn: () => Promise<void>,
  ) => {
    setBusyAction(kind);
    setError(null);
    try {
      await fn();
      if (kind === "install") {
        setJustInstalled(true);
      } else if (kind === "uninstall") {
        setJustInstalled(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Operation failed");
    } finally {
      setBusyAction(null);
    }
  };

  const invalidatePendingPeerLoads = () => {
    loadSeqRef.current += 1;
    loadingPeersRef.current = false;
    setLoadingPeers(false);
  };

  const handleInstallActiveTarget = async () => {
    const allowPortRepair =
      state === "port_mismatch" ||
      (Boolean(hook?.configuredUrl) &&
        hook?.configuredUrl !== hook?.expectedUrl);
    if (!selectedPeer) {
      await onInstallHook(
        allowPortRepair ? { allowPortRepair: true } : undefined,
      );
      return;
    }
    if (!selectedPeer.nodeId) {
      throw new Error("Remote endpoint identity is not verified yet.");
    }
    invalidatePendingPeerLoads();
    const updated = await installClaudeHook({
      endpointId: selectedPeer.id,
      ownerNodeId: selectedPeer.nodeId,
      ...(allowPortRepair ? { allowPortRepair: true } : {}),
    });
    invalidatePendingPeerLoads();
    setPeerSettingsById((prev) => ({ ...prev, [selectedPeer.id]: updated }));
  };

  const handleUninstallActiveTarget = async () => {
    if (!selectedPeer) {
      await onUninstallHook();
      return;
    }
    if (!selectedPeer.nodeId) {
      throw new Error("Remote endpoint identity is not verified yet.");
    }
    invalidatePendingPeerLoads();
    const updated = await uninstallClaudeHook({
      endpointId: selectedPeer.id,
      ownerNodeId: selectedPeer.nodeId,
    });
    invalidatePendingPeerLoads();
    setPeerSettingsById((prev) => ({ ...prev, [selectedPeer.id]: updated }));
  };

  const handleToggleActiveTarget = async (nextAwayMode: boolean) => {
    if (!selectedPeer) {
      await onToggleAwayMode(nextAwayMode);
      return;
    }
    if (!selectedPeer.nodeId) {
      throw new Error("Remote endpoint identity is not verified yet.");
    }
    invalidatePendingPeerLoads();
    const updated = await updatePodiumSettings(nextAwayMode, {
      endpointId: selectedPeer.id,
      ownerNodeId: selectedPeer.nodeId,
    });
    invalidatePendingPeerLoads();
    setPeerSettingsById((prev) => ({ ...prev, [selectedPeer.id]: updated }));
  };

  const executeFleetAway = async (
    nextAwayMode: boolean,
    hookInstallTargets?: FleetAwayHookTarget[],
  ) => {
    // Invalidate any earlier in-flight peer settings GET so stale reads never
    // overwrite the authoritative mutation response below, and clear
    // `loadingPeers` since the discarded GET's `finally` will skip clearing it.
    invalidatePendingPeerLoads();
    const response = await updateFleetAwayMode({
      awayMode: nextAwayMode,
      ...(hookInstallTargets && hookInstallTargets.length > 0
        ? { hookInstallTargets }
        : {}),
    });
    invalidatePendingPeerLoads();
    setFleetResults(response.results);
    setPendingFleetInstallTargets(null);
    setUnavailableInstallPeers([]);
    setPendingFleetRemovePlan(null);
    const updatedPeers: Record<string, PodiumSettings | null> = {};
    for (const item of response.results) {
      if (item.endpointId === "local") {
        if (item.settings) {
          onLocalSettingsUpdated?.(item.settings);
        }
      } else if (item.settings) {
        updatedPeers[item.endpointId] = item.settings;
      }
    }
    if (Object.keys(updatedPeers).length > 0) {
      setPeerSettingsById((prev) => ({ ...prev, ...updatedPeers }));
    }
  };

  const handleStartFleetAwayOn = async () => {
    // Refresh peer settings when any online peer has not loaded yet so initial
    // clicks cannot silently omit eligible machines from hook confirmation.
    let currentSettingsById = peerSettingsById;
    let currentErrorsById = peerErrorsById;
    const hasUnloadedOnlinePeer = onlineEndpoints.some(
      (ep) => currentSettingsById[ep.id] === undefined,
    );
    if (hasUnloadedOnlinePeer || loadingPeers) {
      const refreshed = await refreshOnlinePeerSettings();
      currentSettingsById = refreshed.settingsById;
      currentErrorsById = refreshed.errorsById;
    }

    const installableStates = new Set<ClaudeHookState>([
      "not_installed",
      "port_mismatch",
      "secret_mismatch",
      "secret_locked",
    ]);
    const candidates: Array<{
      endpointId: string;
      name: string;
      ownerNodeId: string;
      state: ClaudeHookState;
      allowPortRepair: boolean;
    }> = [];
    const unavailable: Array<{ name: string; reason: string }> = [];

    if (
      settings &&
      localNode?.nodeId &&
      installableStates.has(settings.claudeHook.state)
    ) {
      candidates.push({
        endpointId: "local",
        name: `Local (${localNode.hostname})`,
        ownerNodeId: localNode.nodeId,
        state: settings.claudeHook.state,
        allowPortRepair:
          settings.claudeHook.state === "port_mismatch" ||
          (Boolean(settings.claudeHook.configuredUrl) &&
            settings.claudeHook.configuredUrl !==
              settings.claudeHook.expectedUrl),
      });
    }
    for (const ep of onlineEndpoints) {
      if (!ep.nodeId || !ep.features?.includes(PEER_RESPONDER_FEATURE)) {
        continue;
      }
      const peerSettings = currentSettingsById[ep.id];
      if (!peerSettings) {
        unavailable.push({
          name: ep.name,
          reason:
            currentErrorsById[ep.id] ??
            "Hook status could not be loaded before enabling Away Mode.",
        });
        continue;
      }
      if (installableStates.has(peerSettings.claudeHook.state)) {
        candidates.push({
          endpointId: ep.id,
          name: ep.name,
          ownerNodeId: ep.nodeId,
          state: peerSettings.claudeHook.state,
          allowPortRepair:
            peerSettings.claudeHook.state === "port_mismatch" ||
            (Boolean(peerSettings.claudeHook.configuredUrl) &&
              peerSettings.claudeHook.configuredUrl !==
                peerSettings.claudeHook.expectedUrl),
        });
      }
    }
    if (candidates.length > 0 || unavailable.length > 0) {
      setPendingFleetInstallTargets(candidates);
      setUnavailableInstallPeers(unavailable);
      setPendingFleetRemovePlan(null);
      return;
    }
    await executeFleetAway(true);
  };

  const handleStartFleetRemoveHooks = async () => {
    let currentSettingsById = peerSettingsById;
    if (
      loadingPeers ||
      onlineEndpoints.some((ep) => currentSettingsById[ep.id] === undefined)
    ) {
      const refreshed = await refreshOnlinePeerSettings();
      currentSettingsById = refreshed.settingsById;
    }
    const removableStates = new Set<ClaudeHookState>([
      "installed",
      "port_mismatch",
      "secret_mismatch",
      "secret_locked",
    ]);
    const targets: Array<{
      endpointId: string;
      name: string;
      ownerNodeId?: string;
      action: "uninstall" | "away_off";
    }> = [];
    const skipped: FleetAwayModeHostResult[] = [];

    if (settings) {
      const localName = localNode?.hostname || "Local";
      if (removableStates.has(settings.claudeHook.state)) {
        targets.push({
          endpointId: "local",
          name: `Local (${localName})`,
          ownerNodeId: localNode?.nodeId,
          action: "uninstall",
        });
      } else if (settings.awayMode) {
        targets.push({
          endpointId: "local",
          name: `Local (${localName})`,
          ownerNodeId: localNode?.nodeId,
          action: "away_off",
        });
      }
    }

    for (const ep of onlineEndpoints) {
      const peerSettings = currentSettingsById[ep.id];
      if (!peerSettings) {
        skipped.push({
          endpointId: ep.id,
          name: ep.name,
          ...(ep.nodeId ? { nodeId: ep.nodeId } : {}),
          ok: false,
          skipped: true,
          message:
            "Skipped because hook status could not be loaded. Refresh and try again.",
        });
        continue;
      }
      const hasRemovableHook = removableStates.has(
        peerSettings.claudeHook.state,
      );
      if (!hasRemovableHook && !peerSettings.awayMode) {
        continue;
      }
      if (!ep.nodeId || !ep.hasApiKey) {
        skipped.push({
          endpointId: ep.id,
          name: ep.name,
          ...(ep.nodeId ? { nodeId: ep.nodeId } : {}),
          ok: false,
          skipped: true,
          message: !ep.nodeId
            ? "Skipped because machine identity is not yet verified."
            : "Skipped because no Admin API Key is saved for this endpoint.",
        });
        continue;
      }
      targets.push({
        endpointId: ep.id,
        name: ep.name,
        ownerNodeId: ep.nodeId,
        action: hasRemovableHook ? "uninstall" : "away_off",
      });
    }

    setPendingFleetInstallTargets(null);
    setUnavailableInstallPeers([]);
    if (targets.length === 0 && skipped.length === 0) {
      setPendingFleetRemovePlan(null);
      setFleetResults([
        {
          endpointId: "local",
          name: "Fleet",
          ok: true,
          message: "No installed Claude hooks found on online machines.",
        },
      ]);
      return;
    }
    setPendingFleetRemovePlan({ targets, skipped });
  };

  const handleConfirmFleetRemoveHooks = async (plan: {
    targets: Array<{
      endpointId: string;
      name: string;
      ownerNodeId?: string;
      action: "uninstall" | "away_off";
    }>;
    skipped: FleetAwayModeHostResult[];
  }) => {
    invalidatePendingPeerLoads();
    const liveEndpointsById = new Map(
      enabledEndpointsRef.current.map((ep) => [ep.id, ep]),
    );
    const tasks: Array<Promise<FleetAwayModeHostResult>> = [];

    for (const target of plan.targets) {
      if (target.endpointId === "local") {
        const localName = localNode?.hostname || "Local";
        if (
          target.ownerNodeId &&
          localNode?.nodeId &&
          localNode.nodeId !== target.ownerNodeId
        ) {
          tasks.push(
            Promise.resolve({
              endpointId: "local",
              name: localName,
              nodeId: localNode.nodeId,
              ok: false,
              skipped: true,
              code: "endpoint_modified",
              message:
                "Skipped because local host identity changed after confirmation.",
            }),
          );
          continue;
        }
        if (target.action === "uninstall") {
          tasks.push(
            onUninstallHook()
              .then((): FleetAwayModeHostResult => ({
                endpointId: "local",
                name: localName,
                ...(localNode?.nodeId ? { nodeId: localNode.nodeId } : {}),
                ok: true,
                message: "Claude hook removed and Away Mode turned OFF.",
              }))
              .catch((err): FleetAwayModeHostResult => ({
                endpointId: "local",
                name: localName,
                ...(localNode?.nodeId ? { nodeId: localNode.nodeId } : {}),
                ok: false,
                message:
                  err instanceof Error
                    ? err.message
                    : "Failed to remove local Claude hook.",
              })),
          );
        } else {
          tasks.push(
            onToggleAwayMode(false)
              .then((): FleetAwayModeHostResult => ({
                endpointId: "local",
                name: localName,
                ...(localNode?.nodeId ? { nodeId: localNode.nodeId } : {}),
                ok: true,
                message: "Away Mode turned OFF (no Claude hook installed).",
              }))
              .catch((err): FleetAwayModeHostResult => ({
                endpointId: "local",
                name: localName,
                ...(localNode?.nodeId ? { nodeId: localNode.nodeId } : {}),
                ok: false,
                message:
                  err instanceof Error
                    ? err.message
                    : "Failed to turn local Away Mode OFF.",
              })),
          );
        }
        continue;
      }

      const currentPeer = liveEndpointsById.get(target.endpointId);
      if (
        !currentPeer ||
        currentPeer.status !== "connected" ||
        !target.ownerNodeId ||
        currentPeer.nodeId !== target.ownerNodeId
      ) {
        tasks.push(
          Promise.resolve({
            endpointId: target.endpointId,
            name: currentPeer?.name ?? target.name,
            ...(currentPeer?.nodeId ? { nodeId: currentPeer.nodeId } : {}),
            ok: false,
            skipped: true,
            code:
              currentPeer && currentPeer.nodeId !== target.ownerNodeId
                ? "endpoint_modified"
                : "endpoint_offline",
            message:
              currentPeer && currentPeer.nodeId !== target.ownerNodeId
                ? `Skipped "${currentPeer.name}" because its identity changed after confirmation.`
                : `Skipped "${target.name}" because it went offline before removal ran.`,
          }),
        );
        continue;
      }

      const pinnedOwnerNodeId = target.ownerNodeId;
      if (target.action === "uninstall") {
        tasks.push(
          uninstallClaudeHook({
            endpointId: target.endpointId,
            ownerNodeId: pinnedOwnerNodeId,
          })
            .then((updated): FleetAwayModeHostResult => {
              invalidatePendingPeerLoads();
              setPeerSettingsById((prev) => ({
                ...prev,
                [target.endpointId]: updated,
              }));
              return {
                endpointId: target.endpointId,
                name: currentPeer.name,
                nodeId: pinnedOwnerNodeId,
                ok: true,
                settings: updated,
                message: "Claude hook removed and Away Mode turned OFF.",
              };
            })
            .catch((err): FleetAwayModeHostResult => ({
              endpointId: target.endpointId,
              name: currentPeer.name,
              nodeId: pinnedOwnerNodeId,
              ok: false,
              message:
                err instanceof Error
                  ? err.message
                  : `Failed to remove Claude hook on "${currentPeer.name}".`,
            })),
        );
      } else {
        tasks.push(
          updatePodiumSettings(false, {
            endpointId: target.endpointId,
            ownerNodeId: pinnedOwnerNodeId,
          })
            .then((updated): FleetAwayModeHostResult => {
              invalidatePendingPeerLoads();
              setPeerSettingsById((prev) => ({
                ...prev,
                [target.endpointId]: updated,
              }));
              return {
                endpointId: target.endpointId,
                name: currentPeer.name,
                nodeId: pinnedOwnerNodeId,
                ok: true,
                settings: updated,
                message: "Away Mode turned OFF (no Claude hook installed).",
              };
            })
            .catch((err): FleetAwayModeHostResult => ({
              endpointId: target.endpointId,
              name: currentPeer.name,
              nodeId: pinnedOwnerNodeId,
              ok: false,
              message:
                err instanceof Error
                  ? err.message
                  : `Failed to turn Away Mode OFF on "${currentPeer.name}".`,
            })),
        );
      }
    }

    setPendingFleetRemovePlan(null);
    const results = [...(await Promise.all(tasks)), ...plan.skipped];
    setFleetResults(results);
    const failedMessages = results
      .filter((r) => !r.ok)
      .map((r) => `${r.name}: ${r.message ?? "Failed"}`);
    if (failedMessages.length > 0) {
      setError(failedMessages.join(" · "));
    }
  };

  const modalContent = (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/55 p-4 backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget && busyAction === null) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="remote-approvals-title"
        tabIndex={-1}
        className="flex max-h-[calc(100dvh-2rem)] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xl outline-none dark:border-slate-800 dark:bg-slate-900 dark:shadow-2xl dark:shadow-black/50 dark:ring-1 dark:ring-white/10"
      >
        <div className="flex shrink-0 items-center justify-between border-b border-slate-200/80 px-4 py-3 dark:border-slate-800">
          <div className="flex items-center gap-2">
            <Shield className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
            <h2
              id="remote-approvals-title"
              className="text-sm font-semibold text-slate-900 dark:text-slate-100"
            >
              Claude Remote Approvals
            </h2>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            disabled={busyAction !== null}
            onClick={onClose}
            aria-label="Close remote approvals settings"
            className="-mr-1.5 grid size-11 shrink-0 place-items-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto px-4 py-4 text-xs text-slate-600 dark:text-slate-300">
          <div className="space-y-1.5 leading-relaxed">
            <p>
              When <strong>Away Mode is OFF</strong> (or no Podium browser tab
              or verified Web Push device is active), external Claude Code CLI
              and Desktop sessions behave normally on your desktop.
            </p>
            <p>
              When <strong>Away Mode is ON</strong>, blocked permission prompts
              and questions from external Claude sessions appear here for remote
              approval.
            </p>
          </div>

          {canUseFleet && (
            <section
              aria-label="Fleet Away Mode"
              data-testid="fleet-away-section"
              className="space-y-2.5 rounded-xl border border-indigo-200/80 bg-indigo-50/50 p-3 dark:border-indigo-900/60 dark:bg-indigo-950/30"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-medium text-slate-900 dark:text-slate-100">
                  <Server className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                  <span>
                    Fleet Away Mode ({onlineEndpoints.length + 1}/
                    {enabledEndpoints.length + 1} online)
                  </span>
                </div>
                <button
                  type="button"
                  disabled={busyAction !== null || loadingPeers}
                  onClick={() =>
                    void runAction("refresh", async () => {
                      await refreshOnlinePeerSettings();
                    })
                  }
                  aria-label="Refresh fleet status"
                  className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-indigo-700 transition hover:bg-indigo-100 disabled:opacity-50 dark:text-indigo-300 dark:hover:bg-indigo-900/50"
                >
                  <RefreshCw
                    className={`h-3 w-3 ${busyAction === "refresh" || loadingPeers ? "animate-spin" : ""}`}
                  />
                  Refresh
                </button>
              </div>

              {hasFleetMismatch && (
                <div
                  role="status"
                  data-testid="fleet-away-mismatch-banner"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-200"
                >
                  <span>Online machines have different Away Mode states.</span>
                  <button
                    type="button"
                    data-testid="fleet-apply-all-online"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runAction(
                        settings?.awayMode ? "fleet_on" : "fleet_off",
                        () =>
                          settings?.awayMode
                            ? handleStartFleetAwayOn()
                            : executeFleetAway(false),
                      )
                    }
                    className="rounded-md bg-amber-600 px-2 py-0.5 text-[11px] font-semibold text-white transition hover:bg-amber-700 disabled:opacity-50"
                  >
                    Apply to all online
                  </button>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-testid="fleet-away-on-button"
                  disabled={busyAction !== null || loadingPeers}
                  onClick={() =>
                    void runAction("fleet_on", handleStartFleetAwayOn)
                  }
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-indigo-600 px-2.5 text-xs font-medium text-white transition hover:bg-indigo-500 disabled:opacity-50"
                >
                  {busyAction === "fleet_on" && (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  )}
                  Turn Away ON (All Online)
                </button>
                <button
                  type="button"
                  data-testid="fleet-away-off-button"
                  disabled={busyAction !== null}
                  onClick={() =>
                    void runAction("fleet_off", () => executeFleetAway(false))
                  }
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  {busyAction === "fleet_off" && (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  )}
                  Turn Away OFF (All Online)
                </button>
                <button
                  type="button"
                  data-testid="fleet-remove-hooks-button"
                  disabled={busyAction !== null || loadingPeers}
                  onClick={() =>
                    void runAction("fleet_remove", handleStartFleetRemoveHooks)
                  }
                  className="inline-flex h-8 items-center gap-1 rounded-lg border border-red-200 bg-red-50 px-2.5 text-xs font-medium text-red-700 transition hover:bg-red-100 disabled:opacity-50 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300"
                >
                  {busyAction === "fleet_remove" ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Trash2 className="h-3 w-3" />
                  )}
                  Remove Hooks (All Online)
                </button>
              </div>

              {pendingFleetRemovePlan && (
                <div
                  role="region"
                  data-testid="fleet-remove-confirm-panel"
                  className="space-y-2 rounded-lg border border-red-200 bg-white p-2.5 text-[11px] dark:border-red-900/60 dark:bg-slate-900"
                >
                  {pendingFleetRemovePlan.targets.length > 0 && (
                    <>
                      <p className="font-medium text-slate-900 dark:text-slate-100">
                        Remove Claude PermissionRequest hooks and turn Away Mode
                        OFF on these verified machines?
                      </p>
                      <ul className="space-y-1 text-slate-600 dark:text-slate-300">
                        {pendingFleetRemovePlan.targets.map((t) => (
                          <li key={t.endpointId}>
                            <strong>{t.name}</strong> (
                            {t.action === "uninstall"
                              ? "remove hook & Away OFF"
                              : "Away OFF only"}
                            )
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                  {pendingFleetRemovePlan.skipped.length > 0 && (
                    <div className="rounded-md border border-amber-200 bg-amber-50 px-2 py-1.5 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-200">
                      <p className="font-medium">
                        Skipped online machines (will NOT be modified):
                      </p>
                      <ul className="mt-0.5 space-y-0.5">
                        {pendingFleetRemovePlan.skipped.map((s) => (
                          <li key={s.endpointId}>
                            <strong>{s.name}:</strong> {s.message}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => setPendingFleetRemovePlan(null)}
                      className="rounded-md border border-slate-300 px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      Cancel
                    </button>
                    {pendingFleetRemovePlan.targets.length > 0 && (
                      <button
                        type="button"
                        data-testid="fleet-confirm-remove-hooks-button"
                        disabled={busyAction !== null}
                        onClick={() =>
                          void runAction("fleet_remove", () =>
                            handleConfirmFleetRemoveHooks(
                              pendingFleetRemovePlan,
                            ),
                          )
                        }
                        className="rounded-md bg-red-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-red-500 disabled:opacity-50"
                      >
                        Remove Hooks
                      </button>
                    )}
                  </div>
                </div>
              )}

              {pendingFleetInstallTargets && (
                <div
                  role="region"
                  data-testid="fleet-hook-confirm-panel"
                  className="space-y-2 rounded-lg border border-indigo-200 bg-white p-2.5 text-[11px] dark:border-indigo-800 dark:bg-slate-900"
                >
                  {pendingFleetInstallTargets.length > 0 && (
                    <>
                      <p className="font-medium text-slate-900 dark:text-slate-100">
                        Install or repair Claude PermissionRequest hook on these
                        verified machines before enabling Fleet Away Mode?
                      </p>
                      <ul className="space-y-1 text-slate-600 dark:text-slate-300">
                        {pendingFleetInstallTargets.map((t) => (
                          <li key={t.endpointId}>
                            <strong>{t.name}</strong> ({t.state}
                            {t.allowPortRepair ? " · will update port URL" : ""}
                            )
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                  {unavailableInstallPeers.length > 0 && (
                    <div className="rounded-md border border-amber-200 bg-amber-50 px-2 py-1.5 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-200">
                      <p className="font-medium">
                        Hook status unavailable for some online machines (they
                        will NOT be modified automatically):
                      </p>
                      <ul className="mt-0.5 space-y-0.5">
                        {unavailableInstallPeers.map((u) => (
                          <li key={u.name}>
                            <strong>{u.name}:</strong> {u.reason}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => {
                        setPendingFleetInstallTargets(null);
                        setUnavailableInstallPeers([]);
                      }}
                      className="rounded-md border border-slate-300 px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      data-testid="fleet-skip-hook-install-button"
                      disabled={busyAction !== null}
                      onClick={() =>
                        void runAction("fleet_on", () => executeFleetAway(true))
                      }
                      className="rounded-md border border-indigo-200 px-2.5 py-1 text-[11px] font-medium text-indigo-700 hover:bg-indigo-50 dark:border-indigo-800 dark:text-indigo-300"
                    >
                      Away ON Without Installing
                    </button>
                    {pendingFleetInstallTargets.length > 0 && (
                      <button
                        type="button"
                        data-testid="fleet-confirm-hook-install-button"
                        disabled={busyAction !== null}
                        onClick={() =>
                          void runAction("fleet_on", () =>
                            executeFleetAway(
                              true,
                              pendingFleetInstallTargets.map((t) => ({
                                endpointId: t.endpointId,
                                ownerNodeId: t.ownerNodeId,
                                ...(t.allowPortRepair
                                  ? { allowPortRepair: true }
                                  : {}),
                              })),
                            ),
                          )
                        }
                        className="rounded-md bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
                      >
                        Install &amp; Turn Away ON
                      </button>
                    )}
                  </div>
                </div>
              )}

              {fleetResults && fleetResults.length > 0 && (
                <ul
                  data-testid="fleet-away-results"
                  className="space-y-1 text-[11px]"
                >
                  {fleetResults.map((res) => (
                    <li
                      key={res.endpointId}
                      data-fleet-result-tone={
                        res.ok &&
                        !res.upgradeRequired &&
                        !res.pendingResponder &&
                        !res.hookNeedsInstall
                          ? "ok"
                          : "warning"
                      }
                      className={`rounded-md border px-2 py-1 ${
                        res.ok &&
                        !res.upgradeRequired &&
                        !res.pendingResponder &&
                        !res.hookNeedsInstall
                          ? "border-emerald-200 bg-emerald-50/70 text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-200"
                          : "border-amber-200 bg-amber-50/70 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200"
                      }`}
                    >
                      <strong>{res.name}:</strong>{" "}
                      {res.message ??
                        (res.ok
                          ? res.hookNeedsInstall
                            ? "Away Mode ON — Claude hook still needs installation"
                            : res.settings?.awayMode
                              ? "Away Mode ON"
                              : "Away Mode OFF"
                          : "Failed")}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {enabledEndpoints.length > 0 && (
            <div
              role="tablist"
              aria-label="Remote approval machine"
              data-testid="remote-approval-machine-tabs"
              className="flex items-center gap-1 overflow-x-auto pb-0.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={effectiveTarget === "local"}
                onClick={() => {
                  setSelectedTarget("local");
                  setJustInstalled(false);
                  setError(null);
                }}
                className={`shrink-0 rounded-md px-2.5 py-1 text-xs font-medium transition ${
                  effectiveTarget === "local"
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
                  aria-selected={effectiveTarget === ep.id}
                  onClick={() => {
                    setSelectedTarget(ep.id);
                    setJustInstalled(false);
                    setError(null);
                  }}
                  className={`shrink-0 rounded-md px-2.5 py-1 text-xs font-medium transition ${
                    effectiveTarget === ep.id
                      ? "bg-indigo-100 text-indigo-800 dark:bg-indigo-500/25 dark:text-indigo-200"
                      : "text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
                  }`}
                >
                  {ep.name}
                </button>
              ))}
            </div>
          )}

          {selectedPeer && selectedPeer.status !== "connected" && (
            <div
              role="status"
              className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-200"
            >
              {selectedPeer.name} is currently offline. Hook and Away Mode
              settings can be managed once it reconnects.
            </div>
          )}

          {selectedPeer &&
            selectedPeer.status === "connected" &&
            !remoteSupportsPeerResponder && (
              <div
                role="status"
                className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-200"
              >
                Update Agent Maestro on <strong>{selectedPeer.name}</strong> so
                remote approvals route through Primary.
              </div>
            )}

          {selectedPeer && peerErrorsById[selectedPeer.id] && (
            <div
              role="alert"
              className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300"
            >
              {peerErrorsById[selectedPeer.id]}
            </div>
          )}

          <div className="rounded-xl border border-slate-200/90 bg-slate-50 p-3 dark:border-slate-800 dark:bg-slate-950/70">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-slate-800 dark:text-slate-200">
                PermissionRequest HTTP Hook
              </span>
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${badge.className}`}
              >
                <BadgeIcon className="h-3 w-3" />
                {badge.label}
              </span>
            </div>

            {hook?.settingsPath && (
              <div className="mt-2 space-y-1 text-[11px] text-slate-500 dark:text-slate-400">
                <div>
                  <span className="font-medium text-slate-600 dark:text-slate-300">
                    Settings file:{" "}
                  </span>
                  <code className="break-all font-mono text-[11px]">
                    {hook.settingsPath}
                  </code>
                </div>
                <div>
                  <span className="font-medium text-slate-600 dark:text-slate-300">
                    Hook URL:{" "}
                  </span>
                  <code className="break-all font-mono text-[11px]">
                    {hook.configuredUrl ?? hook.expectedUrl}
                  </code>
                </div>
                <p className="pt-0.5 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                  If you launch Claude with a custom{" "}
                  <code className="font-mono">CLAUDE_CONFIG_DIR</code>, make
                  sure it matches this settings directory.
                </p>
              </div>
            )}

            {hook?.warning && (
              <p className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] leading-relaxed text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-300">
                {hook.warning}
              </p>
            )}
          </div>

          {justInstalled && state === "installed" && (
            <div
              role="status"
              className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-[11px] leading-relaxed text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/50 dark:text-emerald-200"
            >
              Hook saved to{" "}
              <code className="font-mono">{hook?.settingsPath}</code>. Restart
              or start a new Claude Code session for the hook to load (sessions
              started earlier won&apos;t call it).
            </div>
          )}

          {(state === "installed" || awayMode) && (
            <div className="flex items-center justify-between gap-3 rounded-xl border border-slate-200/90 px-3 py-2.5 dark:border-slate-800">
              <div>
                <div className="font-medium text-slate-900 dark:text-slate-100">
                  Away Mode
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                  {state !== "installed"
                    ? "Saved ON — Claude hook is not installed yet; turn OFF here or install the hook below"
                    : awayEffective
                      ? activeSettings?.peerResponderActive
                        ? "Active — forwarded via Primary Podium responder"
                        : activeSettings?.pushResponderActive
                          ? "Active — forwarded to open Podium tabs and verified push devices (even while locked)"
                          : "Active — external prompts are forwarded here"
                      : awayMode
                        ? "Saved ON — activates while Podium is connected or a verified push device is enrolled"
                        : "Off — local Claude prompts stay on your desktop"}
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={awayMode}
                disabled={busyAction !== null || !remoteCanMutate}
                onClick={() =>
                  void runAction("toggle", () =>
                    handleToggleActiveTarget(!awayMode),
                  )
                }
                className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition disabled:opacity-50 ${
                  awayMode
                    ? "border-amber-400/50 bg-amber-500/15 text-amber-900 hover:bg-amber-500/25 dark:border-amber-500/35 dark:bg-amber-500/20 dark:text-amber-200 dark:hover:bg-amber-500/30"
                    : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                }`}
              >
                {busyAction === "toggle" && (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                )}
                {awayMode ? "Away: On" : "Away: Off"}
              </button>
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300"
            >
              {error}
            </div>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-slate-200/80 px-4 py-3 dark:border-slate-800">
          {canUninstall && (
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() =>
                void runAction("uninstall", handleUninstallActiveTarget)
              }
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-red-200 bg-red-50 px-3 text-xs font-medium text-red-700 transition hover:bg-red-100 disabled:opacity-50 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300 dark:hover:bg-red-900/50"
            >
              {busyAction === "uninstall" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Trash2 className="h-3.5 w-3.5" />
              )}
              Remove Hook
            </button>
          )}

          {canInstall && (
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() =>
                void runAction("install", handleInstallActiveTarget)
              }
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-indigo-600 px-3 text-xs font-medium text-white shadow-2xs transition hover:bg-indigo-700 disabled:opacity-50 dark:bg-indigo-600 dark:hover:bg-indigo-500"
            >
              {busyAction === "install" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : isRepair ? (
                <Wrench className="h-3.5 w-3.5" />
              ) : (
                <Shield className="h-3.5 w-3.5" />
              )}
              {isRepair ? "Repair Hook" : "Enable Remote Approvals"}
            </button>
          )}

          <button
            ref={doneButtonRef}
            type="button"
            disabled={busyAction !== null}
            onClick={onClose}
            className="inline-flex h-8 items-center rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined"
    ? createPortal(modalContent, document.body)
    : modalContent;
}
