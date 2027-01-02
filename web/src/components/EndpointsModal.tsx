import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Download,
  Edit3,
  Globe,
  Link2,
  Loader2,
  Plus,
  Power,
  QrCode,
  Radar,
  RefreshCw,
  Server,
  ShieldAlert,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { devTunnelAddress, needsTunnelAttention } from "../../../src/devTunnel";
import { ApiError } from "../api";
import type {
  CreateEndpointInput,
  DiscoverDevTunnelsResponse,
  DiscoveredDevTunnel,
  EndpointPublicView,
  EndpointStatus,
  EndpointTestResult,
  FleetManifest,
  ImportFleetResult,
  PodiumNodeInfo,
  TestSavedEndpointInput,
  UpdateEndpointInput,
} from "../types";
import { QrScannerOverlay, isCameraQrScanSupported } from "./QrScannerOverlay";
import { acquireAppRootInert } from "./modalRootInert";

const MAX_MANIFEST_BYTES = 256 * 1024;
const TUNNEL_AUTH_WAIT_TIMEOUT_MS = 120_000;

function isTransientAutoRetryError(err: unknown): boolean {
  if (!(err instanceof ApiError)) {
    return true;
  }
  if (
    err.code === "endpoint_secret_locked" ||
    err.code === "tunnel_access_unavailable"
  ) {
    return false;
  }
  return err.status === 429 || err.status >= 500 || err.code === "rate_limited";
}

export interface EndpointsModalProps {
  open: boolean;
  localNode: PodiumNodeInfo | null;
  endpoints: EndpointPublicView[];
  federationAllowed: boolean;
  /** Whether the current primary SSE connection has confirmed its node identity. Defaults to true for standalone usage/tests. */
  primaryVerified?: boolean;
  /** Monotonic version incremented when the host reports GitHub Dev Tunnel auth ready or on throttled reconnect/visibility resume. */
  tunnelAuthVersion?: number;
  onClose: () => void;
  onDiscoverTunnels?: (
    signal?: AbortSignal,
  ) => Promise<DiscoverDevTunnelsResponse>;
  onExportManifest?: () => Promise<FleetManifest>;
  onImportManifest?: (manifest: FleetManifest) => Promise<ImportFleetResult>;
  onTestCandidate: (input: {
    baseUrl: string;
    apiKey?: string;
  }) => Promise<EndpointTestResult>;
  onTestSaved: (
    endpointId: string,
    options?: TestSavedEndpointInput,
  ) => Promise<EndpointTestResult>;
  onCreateEndpoint: (input: CreateEndpointInput) => Promise<EndpointPublicView>;
  onUpdateEndpoint: (
    endpointId: string,
    patch: UpdateEndpointInput,
  ) => Promise<EndpointPublicView>;
  onDeleteEndpoint: (
    endpointId: string,
  ) => Promise<{ deleted: true; warning?: string }>;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

function endpointStatusBadge(
  status: EndpointStatus,
  lastErrorCode?: string,
): {
  label: string;
  dotClass: string;
  badgeClass: string;
} {
  if (lastErrorCode === "confirmation_required" && status !== "disabled") {
    return {
      label: "Confirm key",
      dotClass: "bg-red-500",
      badgeClass:
        "border-red-200 bg-red-50 text-red-700 dark:border-red-900/60 dark:bg-red-950/60 dark:text-red-300",
    };
  }
  if (lastErrorCode === "endpoint_incompatible" && status !== "disabled") {
    return {
      label: "Incompatible",
      dotClass: "bg-red-500",
      badgeClass:
        "border-red-200 bg-red-50 text-red-700 dark:border-red-900/60 dark:bg-red-950/60 dark:text-red-300",
    };
  }
  switch (status) {
    case "connected":
      return {
        label: "Connected",
        dotClass: "bg-emerald-500",
        badgeClass:
          "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800/70 dark:bg-emerald-950/60 dark:text-emerald-300",
      };
    case "connecting":
      return {
        label: "Connecting",
        dotClass: "bg-amber-500 motion-safe:animate-pulse",
        badgeClass:
          "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800/70 dark:bg-amber-950/60 dark:text-amber-300",
      };
    case "auth_error":
    case "secret_locked":
    case "node_mismatch":
    case "auth_required_unconfirmed":
      return {
        label:
          status === "secret_locked"
            ? "Key locked"
            : status === "node_mismatch"
              ? "Node mismatch"
              : status === "auth_required_unconfirmed"
                ? "Unconfirmed auth"
                : "Auth error",
        dotClass: "bg-red-500",
        badgeClass:
          "border-red-200 bg-red-50 text-red-700 dark:border-red-900/60 dark:bg-red-950/60 dark:text-red-300",
      };
    case "disabled":
      return {
        label: "Disabled",
        dotClass: "bg-slate-400",
        badgeClass:
          "border-slate-200 bg-slate-100 text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-400",
      };
    default:
      return {
        label: "Offline",
        dotClass: "bg-amber-500",
        badgeClass:
          "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/60 dark:text-amber-300",
      };
  }
}

function TunnelHelp({
  hostname,
  expanded,
  authRequired,
}: {
  hostname?: string;
  expanded?: boolean;
  authRequired?: boolean;
}) {
  return (
    <details
      open={expanded}
      className="text-xs leading-relaxed text-slate-600 dark:text-slate-300"
    >
      <summary className="cursor-pointer font-medium text-indigo-700 dark:text-indigo-300">
        Private Dev Tunnel access
      </summary>
      {authRequired ? (
        <>
          <p className="mt-1">
            Private Dev Tunnels under the same VS Code GitHub account connect
            automatically when you test or save with the remote Admin API Key.
          </p>
          <p className="mt-1">
            If VS Code on{" "}
            <strong>{hostname || "the computer serving Podium"}</strong> needs
            one-time consent, click <strong>Allow GitHub Access</strong> in the
            VS Code notification (check the Notifications bell or Accounts icon)
            or run <strong>Agent Maestro: Connect Private Dev Tunnel</strong>{" "}
            there once.
          </p>
        </>
      ) : (
        <>
          <p className="mt-1">
            Set a local Admin API Key on{" "}
            <strong>{hostname || "the computer serving Podium"}</strong> to
            enable automatic discovery and silent Private Dev Tunnel access, or
            run <strong>Agent Maestro: Connect Private Dev Tunnel</strong> in VS
            Code to pre-authorize this URL.
          </p>
        </>
      )}
    </details>
  );
}

function TunnelAuthWaitingCard({
  hostname,
  detail,
  timedOut,
  retrying,
  onRetry,
  onCancel,
  testId,
}: {
  hostname?: string;
  detail: string;
  timedOut: boolean;
  retrying: boolean;
  onRetry: () => void;
  onCancel: () => void;
  testId: string;
}) {
  const hostLabel = hostname || "the computer serving Podium";
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid={testId}
      className="flex flex-col gap-2 rounded-lg border border-amber-200 bg-amber-50/90 px-3 py-2.5 text-xs text-amber-950 dark:border-amber-800/70 dark:bg-amber-950/50 dark:text-amber-100"
    >
      <div className="flex items-start gap-2">
        {timedOut && !retrying ? (
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
        ) : (
          <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-amber-600 dark:text-amber-400" />
        )}
        <div className="min-w-0 flex-1 space-y-1">
          <p className="font-medium">
            {timedOut && !retrying
              ? "Still waiting for GitHub access in VS Code"
              : "Waiting for GitHub access in VS Code"}
          </p>
          <p className="leading-relaxed text-amber-900/90 dark:text-amber-200/90">
            Approve the request in the VS Code window serving Podium (
            <strong>{hostLabel}</strong>). If you don&apos;t see a popup, check
            the <strong>Notifications bell</strong> (bottom-right) or{" "}
            <strong>Accounts</strong> icon (bottom-left) in VS Code.{" "}
            {timedOut && !retrying
              ? "Click Retry now once approved, or wait for VS Code to finish signing in."
              : "This will continue automatically."}
          </p>
          {detail && (
            <p className="text-[11px] leading-relaxed text-amber-800/80 dark:text-amber-300/80">
              {detail}
            </p>
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-1.5">
        <button
          type="button"
          onClick={onCancel}
          data-testid={`${testId}-cancel`}
          className="inline-flex items-center rounded-md border border-amber-300/80 bg-white/80 px-2.5 py-1 text-[11px] font-medium text-amber-900 transition hover:bg-white dark:border-amber-800 dark:bg-amber-950/80 dark:text-amber-200 dark:hover:bg-amber-900/60"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={retrying}
          onClick={onRetry}
          data-testid={`${testId}-retry`}
          className="inline-flex items-center gap-1 rounded-md bg-amber-600 px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-amber-500 disabled:opacity-50 dark:bg-amber-600 dark:hover:bg-amber-500"
        >
          {retrying && <Loader2 className="h-3 w-3 animate-spin" />}
          <span>Retry now</span>
        </button>
      </div>
    </div>
  );
}

export function EndpointsModal({
  open,
  localNode,
  endpoints,
  federationAllowed,
  primaryVerified = true,
  tunnelAuthVersion = 0,
  onClose,
  onDiscoverTunnels,
  onExportManifest,
  onImportManifest,
  onTestCandidate,
  onTestSaved,
  onCreateEndpoint,
  onUpdateEndpoint,
  onDeleteEndpoint,
}: EndpointsModalProps) {
  const [mode, setMode] = useState<"list" | "add" | "edit">("list");
  const [editingEndpoint, setEditingEndpoint] =
    useState<EndpointPublicView | null>(null);
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [clearApiKey, setClearApiKey] = useState(false);
  const [reconnectTunnelInEdit, setReconnectTunnelInEdit] = useState(false);
  const [allowUnauthenticatedRemote, setAllowUnauthenticatedRemote] =
    useState(false);
  const [promptUnauthenticatedConfirm, setPromptUnauthenticatedConfirm] =
    useState(false);
  const [testResult, setTestResult] = useState<EndpointTestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [testWaitTimedOut, setTestWaitTimedOut] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [formErrorCode, setFormErrorCode] = useState<string | undefined>(
    undefined,
  );
  const [listNotice, setListNotice] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [listAuthWait, setListAuthWait] = useState<{
    endpointId: string;
    endpointName: string;
    detail: string;
    reconnectPrivateTunnel: boolean;
    startedWithPrivateTunnel: boolean;
  } | null>(null);
  const [listWaitTimedOut, setListWaitTimedOut] = useState(false);
  const [busyAction, setBusyAction] = useState<{
    id: string;
    kind: "test" | "reconnect" | "toggle" | "delete";
  } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [discoverOpen, setDiscoverOpen] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [discoverWaitTimedOut, setDiscoverWaitTimedOut] = useState(false);
  const [discoveredTunnels, setDiscoveredTunnels] = useState<
    DiscoveredDevTunnel[] | null
  >(null);
  const [discoverError, setDiscoverError] = useState<{
    message: string;
    code?: string;
  } | null>(null);
  const [qrScannerOpen, setQrScannerOpen] = useState(false);
  const [manifestBusy, setManifestBusy] = useState<"export" | "import" | null>(
    null,
  );
  const manifestInputRef = useRef<HTMLInputElement | null>(null);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const scanQrButtonRef = useRef<HTMLButtonElement | null>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  const testSeqRef = useRef(0);
  const submitSeqRef = useRef(0);
  const listActionSeqRef = useRef(0);
  const discoverAbortRef = useRef<AbortController | null>(null);
  const discoverSeqRef = useRef(0);
  const tunnelAuthVersionRef = useRef(tunnelAuthVersion);
  tunnelAuthVersionRef.current = tunnelAuthVersion;
  const testAuthWaitVersionRef = useRef(tunnelAuthVersion);
  const discoverAuthWaitVersionRef = useRef(tunnelAuthVersion);
  const listAuthWaitVersionRef = useRef(tunnelAuthVersion);
  const autoRetryTestRef = useRef<(() => void) | null>(null);
  const autoRetryDiscoverRef = useRef<(() => void) | null>(null);
  const autoRetryListRef = useRef<(() => void) | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const isTestWaitingForSignIn = Boolean(
    testResult && !testResult.ok && testResult.awaitingSignIn,
  );
  const isDiscoverWaitingForSignIn = Boolean(
    discoverOpen &&
    discoverError?.code === "tunnel_sign_in_required" &&
    localNode?.authRequired,
  );
  const listAuthWaitEndpoint = listAuthWait
    ? endpoints.find((ep) => ep.id === listAuthWait.endpointId)
    : undefined;
  const isListWaitingForSignIn = Boolean(
    listAuthWait &&
    listAuthWaitEndpoint &&
    listAuthWaitEndpoint.enabled &&
    listAuthWaitEndpoint.status !== "connected" &&
    !(
      listAuthWait.startedWithPrivateTunnel &&
      !listAuthWaitEndpoint.privateTunnel
    ),
  );

  const resetDiscovery = () => {
    discoverSeqRef.current += 1;
    discoverAbortRef.current?.abort();
    discoverAbortRef.current = null;
    setDiscoverOpen(false);
    setDiscovering(false);
    setDiscoverWaitTimedOut(false);
    setDiscoveredTunnels(null);
    setDiscoverError(null);
  };

  const resetForm = () => {
    testSeqRef.current += 1;
    submitSeqRef.current += 1;
    resetDiscovery();
    setQrScannerOpen(false);
    setMode("list");
    setEditingEndpoint(null);
    setName("");
    setBaseUrl("");
    setApiKey("");
    setClearApiKey(false);
    setReconnectTunnelInEdit(false);
    setAllowUnauthenticatedRemote(false);
    setPromptUnauthenticatedConfirm(false);
    setTestResult(null);
    setTestWaitTimedOut(false);
    setFormError(null);
    setFormErrorCode(undefined);
    setTesting(false);
    setSaving(false);
  };

  useEffect(() => {
    if (!open) {
      listActionSeqRef.current += 1;
      resetForm();
      setListNotice(null);
      setListError(null);
      setListAuthWait(null);
      setListWaitTimedOut(false);
      setBusyAction(null);
      setManifestBusy(null);
      setConfirmDeleteId(null);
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
        if (event.isComposing) {
          return;
        }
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
      discoverAbortRef.current?.abort();
      discoverAbortRef.current = null;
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
        const fallback = document.querySelector<HTMLElement>(
          "[data-endpoints-trigger], [data-modal-focus-fallback]",
        );
        fallback?.focus();
      }
      previouslyFocusedRef.current = null;
    };
  }, [open]);

  useEffect(() => {
    if (!open || !isTestWaitingForSignIn) {
      setTestWaitTimedOut(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setTestWaitTimedOut(true);
    }, TUNNEL_AUTH_WAIT_TIMEOUT_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [open, isTestWaitingForSignIn]);

  useEffect(() => {
    if (!open || !isDiscoverWaitingForSignIn) {
      setDiscoverWaitTimedOut(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setDiscoverWaitTimedOut(true);
    }, TUNNEL_AUTH_WAIT_TIMEOUT_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [open, isDiscoverWaitingForSignIn]);

  useEffect(() => {
    if (listAuthWait && !isListWaitingForSignIn) {
      setListAuthWait(null);
      setListWaitTimedOut(false);
    }
  }, [listAuthWait, isListWaitingForSignIn]);

  useEffect(() => {
    if (!open || !isListWaitingForSignIn) {
      setListWaitTimedOut(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setListWaitTimedOut(true);
    }, TUNNEL_AUTH_WAIT_TIMEOUT_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [open, isListWaitingForSignIn]);

  // Auto-continue a waiting Test, Discover, or List Reconnect once the host
  // signals GitHub Dev Tunnel authorization is ready (or on throttled
  // reconnect/visibility resume). Consumes each `tunnelAuthVersion` at most
  // once per waiting request and only while the current Primary is verified.
  useEffect(() => {
    if (!open || !federationAllowed || !primaryVerified) {
      return;
    }
    if (mode === "list") {
      if (
        isListWaitingForSignIn &&
        busyAction === null &&
        tunnelAuthVersion > listAuthWaitVersionRef.current
      ) {
        autoRetryListRef.current?.();
      }
      return;
    }
    if (mode !== "add" && mode !== "edit") {
      return;
    }
    if (
      isTestWaitingForSignIn &&
      !testing &&
      !saving &&
      tunnelAuthVersion > testAuthWaitVersionRef.current
    ) {
      autoRetryTestRef.current?.();
    }
    if (
      isDiscoverWaitingForSignIn &&
      !discovering &&
      tunnelAuthVersion > discoverAuthWaitVersionRef.current
    ) {
      autoRetryDiscoverRef.current?.();
    }
  }, [
    open,
    federationAllowed,
    primaryVerified,
    mode,
    isListWaitingForSignIn,
    isTestWaitingForSignIn,
    isDiscoverWaitingForSignIn,
    busyAction,
    testing,
    saving,
    discovering,
    tunnelAuthVersion,
  ]);

  if (!open) {
    return null;
  }

  const startAdd = () => {
    listActionSeqRef.current += 1;
    setListAuthWait(null);
    setListWaitTimedOut(false);
    setBusyAction(null);
    resetDiscovery();
    setQrScannerOpen(false);
    setMode("add");
    setEditingEndpoint(null);
    setName("");
    setBaseUrl("");
    setApiKey("");
    setClearApiKey(false);
    setReconnectTunnelInEdit(false);
    setAllowUnauthenticatedRemote(false);
    setPromptUnauthenticatedConfirm(false);
    setTestResult(null);
    setFormError(null);
    setFormErrorCode(undefined);
    setListError(null);
    setListNotice(null);
  };

  const startEdit = (ep: EndpointPublicView) => {
    listActionSeqRef.current += 1;
    setListAuthWait(null);
    setListWaitTimedOut(false);
    setBusyAction(null);
    resetDiscovery();
    setQrScannerOpen(false);
    setMode("edit");
    setEditingEndpoint(ep);
    setName(ep.name);
    setBaseUrl(ep.baseUrl);
    setApiKey("");
    setClearApiKey(false);
    setReconnectTunnelInEdit(false);
    setAllowUnauthenticatedRemote(false);
    setPromptUnauthenticatedConfirm(false);
    setTestResult(null);
    setFormError(null);
    setFormErrorCode(undefined);
    setListError(null);
    setListNotice(null);
  };

  const handleCancelDiscoverWait = () => {
    discoverSeqRef.current += 1;
    discoverAbortRef.current?.abort();
    discoverAbortRef.current = null;
    setDiscovering(false);
    setDiscoverWaitTimedOut(false);
    setDiscoverError(null);
    if (discoveredTunnels === null) {
      setDiscoverOpen(false);
    }
  };

  const handleDiscoverTunnels = async (options?: {
    isAutoRetry?: boolean;
    keepWaitingCard?: boolean;
    preserveWaitingOnThrow?: { message: string; code?: string };
  }) => {
    if (!onDiscoverTunnels) {
      return;
    }
    const seq = ++discoverSeqRef.current;
    discoverAuthWaitVersionRef.current = tunnelAuthVersionRef.current;
    discoverAbortRef.current?.abort();
    const ctrl = new AbortController();
    discoverAbortRef.current = ctrl;
    setDiscoverOpen(true);
    setDiscovering(true);
    if (!options?.isAutoRetry && !options?.keepWaitingCard) {
      setDiscoverWaitTimedOut(false);
      setDiscoverError(null);
    }
    try {
      const res = await onDiscoverTunnels(ctrl.signal);
      if (discoverSeqRef.current !== seq || ctrl.signal.aborted) {
        return;
      }
      setDiscoverError(null);
      setDiscoverWaitTimedOut(false);
      setDiscoveredTunnels(res.tunnels);
    } catch (err) {
      if (discoverSeqRef.current !== seq || ctrl.signal.aborted) {
        return;
      }
      const code = err instanceof ApiError ? err.code : undefined;
      if (
        options?.isAutoRetry &&
        options.preserveWaitingOnThrow &&
        code !== "tunnel_sign_in_required" &&
        isTransientAutoRetryError(err)
      ) {
        // Keep the calm waiting card on transient auto-retry errors (e.g. offline/429).
        setDiscoverError(options.preserveWaitingOnThrow);
        return;
      }
      setDiscoveredTunnels(null);
      setDiscoverError({
        message:
          err instanceof Error
            ? err.message
            : "Could not discover active Dev Tunnels.",
        code,
      });
    } finally {
      if (discoverSeqRef.current === seq) {
        setDiscovering(false);
        discoverAbortRef.current = null;
      }
    }
  };

  const handleSelectDiscoveredTunnel = (entry: DiscoveredDevTunnel) => {
    testSeqRef.current += 1;
    setTesting(false);
    setQrScannerOpen(false);
    setBaseUrl(entry.origin);
    if (mode === "add" && !name.trim()) {
      setName(entry.tunnelId);
    }
    setFormError(null);
    setFormErrorCode(undefined);
    setTestResult(null);
    setAllowUnauthenticatedRemote(false);
    setPromptUnauthenticatedConfirm(false);
  };

  const handleQrScanned = (scannedUrl: string) => {
    testSeqRef.current += 1;
    setTesting(false);
    if (
      isDiscoverWaitingForSignIn ||
      (discovering && discoveredTunnels === null)
    ) {
      handleCancelDiscoverWait();
    }
    setQrScannerOpen(false);
    setBaseUrl(scannedUrl);
    setFormError(null);
    setFormErrorCode(undefined);
    setTestResult(null);
    setAllowUnauthenticatedRemote(false);
    setPromptUnauthenticatedConfirm(false);
    window.requestAnimationFrame(() => {
      urlInputRef.current?.focus();
    });
  };

  const handleCloseQrScanner = () => {
    setQrScannerOpen(false);
    window.requestAnimationFrame(() => {
      scanQrButtonRef.current?.focus();
    });
  };

  const cameraQrSupported = isCameraQrScanSupported();

  const tunnel = devTunnelAddress(baseUrl);
  const invalidLink =
    /[?#]/.test(baseUrl) || /^[a-z]+:\/\/[^/]*@/i.test(baseUrl.trim());
  const endpointUrl = tunnel?.origin ?? baseUrl.trim();
  const normalizedEditedBaseUrl = (() => {
    const trimmed = endpointUrl;
    if (!trimmed) {
      return "";
    }
    try {
      const parsed = new URL(trimmed);
      return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`;
    } catch {
      return trimmed.replace(/\/+$/, "");
    }
  })();

  const urlChangedInEdit =
    mode === "edit" &&
    editingEndpoint !== null &&
    normalizedEditedBaseUrl !== editingEndpoint.baseUrl;
  const canReuseSavedKeyOnTunnelRotation = Boolean(
    urlChangedInEdit &&
    editingEndpoint?.hasApiKey &&
    editingEndpoint?.nodeId &&
    localNode?.authRequired &&
    tunnel,
  );
  const showReconnectInEditOption = Boolean(
    mode === "edit" &&
    editingEndpoint !== null &&
    !urlChangedInEdit &&
    tunnel &&
    localNode?.authRequired &&
    (reconnectTunnelInEdit ||
      needsTunnelAttention(editingEndpoint.lastErrorCode) ||
      needsTunnelAttention(formErrorCode) ||
      (testResult && !testResult.ok && needsTunnelAttention(testResult.code)) ||
      (!editingEndpoint.privateTunnel &&
        editingEndpoint.status !== "connected")),
  );

  const isPlainHttpNonLoopback = (() => {
    const trimmed = baseUrl.trim().toLowerCase();
    if (!trimmed.startsWith("http://")) {
      return false;
    }
    try {
      const host = new URL(trimmed).hostname
        .toLowerCase()
        .replace(/^\[|\]$/g, "")
        .replace(/\.+$/, "");
      if (
        host === "localhost" ||
        host.endsWith(".localhost") ||
        host === "::1" ||
        host === "0:0:0:0:0:0:0:1"
      ) {
        return false;
      }
      if (
        /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(
          host,
        )
      ) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  })();

  const handleTestForm = async (options?: {
    isAutoRetry?: boolean;
    keepWaitingCard?: boolean;
    preserveWaitingOnThrow?: EndpointTestResult;
  }) => {
    if (testing || invalidLink || !baseUrl.trim()) {
      return;
    }
    const seq = ++testSeqRef.current;
    testAuthWaitVersionRef.current = tunnelAuthVersionRef.current;
    setTesting(true);
    setFormError(null);
    setFormErrorCode(undefined);
    if (!options?.isAutoRetry && !options?.keepWaitingCard) {
      setTestWaitTimedOut(false);
      setTestResult(null);
    }
    try {
      const trimmedKey = apiKey.trim();
      let result: EndpointTestResult;
      if (mode === "edit" && editingEndpoint !== null && !urlChangedInEdit) {
        const opts: TestSavedEndpointInput = {};
        if (clearApiKey) {
          opts.clearApiKey = true;
        } else if (trimmedKey) {
          opts.apiKey = trimmedKey;
        }
        if (reconnectTunnelInEdit) {
          opts.reconnectPrivateTunnel = true;
          if (!clearApiKey && !trimmedKey) {
            // Keep Edit-mode reconnect probes strictly non-mutating until Save.
            opts.dryRun = true;
          }
        }
        result =
          Object.keys(opts).length > 0
            ? await onTestSaved(editingEndpoint.id, opts)
            : await onTestSaved(editingEndpoint.id);
      } else if (
        mode === "edit" &&
        editingEndpoint !== null &&
        !trimmedKey &&
        !clearApiKey &&
        canReuseSavedKeyOnTunnelRotation
      ) {
        result = await onTestSaved(editingEndpoint.id, {
          baseUrl: endpointUrl,
        });
      } else {
        result = await onTestCandidate({
          baseUrl: endpointUrl,
          ...(trimmedKey ? { apiKey: trimmedKey } : {}),
        });
      }
      if (testSeqRef.current !== seq) {
        return;
      }
      setTestResult(result);
      if (result.ok) {
        setTestWaitTimedOut(false);
        if (!name.trim() && result.node.hostname) {
          setName(result.node.hostname);
        }
        if (result.unauthenticatedRemoteWarning) {
          setPromptUnauthenticatedConfirm(true);
        }
      } else if (result.code === "remote_auth_recommended") {
        setPromptUnauthenticatedConfirm(true);
      }
    } catch (err) {
      if (testSeqRef.current !== seq) {
        return;
      }
      if (
        options?.isAutoRetry &&
        options.preserveWaitingOnThrow &&
        isTransientAutoRetryError(err)
      ) {
        // Keep the waiting card on transient auto-retry errors (e.g. offline/429).
        setTestResult(options.preserveWaitingOnThrow);
        return;
      }
      setTestResult(null);
      setTestWaitTimedOut(false);
      setFormError(
        err instanceof Error ? err.message : "Failed to test connection",
      );
    } finally {
      if (testSeqRef.current === seq) {
        setTesting(false);
      }
    }
  };

  autoRetryTestRef.current = () => {
    void handleTestForm({
      isAutoRetry: true,
      preserveWaitingOnThrow: testResult ?? undefined,
    });
  };
  autoRetryDiscoverRef.current = () => {
    void handleDiscoverTunnels({
      isAutoRetry: true,
      preserveWaitingOnThrow: discoverError ?? undefined,
    });
  };

  const handleCancelTestWait = () => {
    testSeqRef.current += 1;
    setTesting(false);
    setTestWaitTimedOut(false);
    setTestResult(null);
  };

  const handleCancelListWait = () => {
    listActionSeqRef.current += 1;
    setBusyAction(null);
    setListAuthWait(null);
    setListWaitTimedOut(false);
  };

  const handleSubmitForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving || invalidLink) {
      return;
    }
    const trimmedName = name.trim();
    const trimmedUrl = endpointUrl;
    if (!trimmedName || !trimmedUrl) {
      setFormError("Name and Endpoint URL are required.");
      return;
    }

    const seq = ++submitSeqRef.current;
    const startTestSeq = testSeqRef.current;
    const startAuthVersion = tunnelAuthVersionRef.current;
    setSaving(true);
    setFormError(null);
    setFormErrorCode(undefined);
    try {
      if (mode === "add") {
        await onCreateEndpoint({
          name: trimmedName,
          baseUrl: trimmedUrl,
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
          ...(allowUnauthenticatedRemote
            ? { allowUnauthenticatedRemote: true }
            : {}),
        });
        if (submitSeqRef.current !== seq) {
          return;
        }
        resetForm();
        setListNotice(`Added endpoint "${trimmedName}".`);
      } else if (mode === "edit" && editingEndpoint) {
        const patch: UpdateEndpointInput = {
          name: trimmedName,
          ...(urlChangedInEdit ? { baseUrl: trimmedUrl } : {}),
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
          ...(clearApiKey ? { clearApiKey: true } : {}),
          ...(allowUnauthenticatedRemote
            ? { allowUnauthenticatedRemote: true }
            : {}),
          ...(reconnectTunnelInEdit && !urlChangedInEdit
            ? { reconnectPrivateTunnel: true }
            : {}),
        };
        const updated = await onUpdateEndpoint(editingEndpoint.id, patch);
        if (submitSeqRef.current !== seq) {
          return;
        }
        resetForm();
        setListNotice(
          updated.replacedEndpointId
            ? `Updated "${updated.name}" (paired with a new machine identity).`
            : `Updated endpoint "${updated.name}".`,
        );
      }
    } catch (err) {
      if (submitSeqRef.current !== seq) {
        return;
      }
      const editHasPrivateTunnelHandshake =
        mode === "edit" &&
        Boolean(editingEndpoint?.privateTunnel) &&
        (Boolean(apiKey.trim()) || clearApiKey || allowUnauthenticatedRemote);
      if (
        err instanceof ApiError &&
        err.code === "tunnel_sign_in_required" &&
        localNode?.authRequired &&
        (mode === "add" ||
          urlChangedInEdit ||
          reconnectTunnelInEdit ||
          editHasPrivateTunnelHandshake)
      ) {
        if (testSeqRef.current === startTestSeq) {
          // Never auto-submit a mutating Save later: hand off to the non-mutating
          // Test waiting state so Podium verifies automatically once approved,
          // then the user explicitly clicks Save.
          testAuthWaitVersionRef.current = startAuthVersion;
          setTestWaitTimedOut(false);
          setTestResult({
            ok: false,
            code: err.code,
            message: err.message,
            awaitingSignIn: true,
          });
          setFormError(null);
          setFormErrorCode(undefined);
        }
        return;
      }
      if (err instanceof ApiError && err.code === "remote_auth_recommended") {
        setPromptUnauthenticatedConfirm(true);
      }
      setFormErrorCode(err instanceof ApiError ? err.code : undefined);
      setFormError(
        err instanceof Error ? err.message : "Failed to save endpoint",
      );
    } finally {
      if (submitSeqRef.current === seq) {
        setSaving(false);
      }
    }
  };

  const handleTestSaved = async (
    ep: EndpointPublicView,
    options?: TestSavedEndpointInput,
    retryOpts?: {
      isAutoRetry?: boolean;
      keepWaitingCard?: boolean;
    },
  ) => {
    if (busyAction) {
      return;
    }
    const seq = ++listActionSeqRef.current;
    listAuthWaitVersionRef.current = tunnelAuthVersionRef.current;
    setBusyAction({
      id: ep.id,
      kind: options?.reconnectPrivateTunnel ? "reconnect" : "test",
    });
    setConfirmDeleteId(null);
    setListError(null);
    setListNotice(null);
    if (!retryOpts?.isAutoRetry && !retryOpts?.keepWaitingCard) {
      setListAuthWait(null);
      setListWaitTimedOut(false);
    }
    try {
      const result = options
        ? await onTestSaved(ep.id, options)
        : await onTestSaved(ep.id);
      if (listActionSeqRef.current !== seq) {
        return;
      }
      if (result.ok) {
        setListAuthWait(null);
        setListWaitTimedOut(false);
        setListNotice(
          options?.reconnectPrivateTunnel
            ? `${ep.name}: private tunnel reconnected (${result.latencyMs}ms · v${result.node.version})`
            : `${ep.name}: reachable (${result.latencyMs}ms · v${result.node.version})`,
        );
      } else if (result.awaitingSignIn) {
        setListAuthWait({
          endpointId: ep.id,
          endpointName: ep.name,
          detail: result.message,
          reconnectPrivateTunnel: Boolean(options?.reconnectPrivateTunnel),
          startedWithPrivateTunnel: Boolean(ep.privateTunnel),
        });
      } else {
        setListAuthWait(null);
        setListWaitTimedOut(false);
        setListError(`${ep.name}: ${result.message}`);
      }
    } catch (err) {
      if (listActionSeqRef.current !== seq) {
        return;
      }
      if (retryOpts?.isAutoRetry && isTransientAutoRetryError(err)) {
        return;
      }
      setListAuthWait(null);
      setListWaitTimedOut(false);
      setListError(
        `${ep.name}: ${err instanceof Error ? err.message : "Test failed"}`,
      );
    } finally {
      if (listActionSeqRef.current === seq) {
        setBusyAction(null);
      }
    }
  };

  autoRetryListRef.current = () => {
    if (!listAuthWait || !listAuthWaitEndpoint) {
      return;
    }
    void handleTestSaved(
      listAuthWaitEndpoint,
      listAuthWait.reconnectPrivateTunnel
        ? { reconnectPrivateTunnel: true }
        : undefined,
      { isAutoRetry: true },
    );
  };

  const handleToggleEnabled = async (ep: EndpointPublicView) => {
    if (busyAction) {
      return;
    }
    const seq = ++listActionSeqRef.current;
    setListAuthWait(null);
    setListWaitTimedOut(false);
    setBusyAction({ id: ep.id, kind: "toggle" });
    setConfirmDeleteId(null);
    setListError(null);
    setListNotice(null);
    try {
      await onUpdateEndpoint(ep.id, { enabled: !ep.enabled });
    } catch (err) {
      if (listActionSeqRef.current !== seq) {
        return;
      }
      setListError(
        err instanceof Error ? err.message : "Failed to update endpoint",
      );
    } finally {
      if (listActionSeqRef.current === seq) {
        setBusyAction(null);
      }
    }
  };

  const handleExportManifest = async () => {
    if (!onExportManifest || manifestBusy) {
      return;
    }
    setManifestBusy("export");
    setListError(null);
    setListNotice(null);
    try {
      const manifest = await onExportManifest();
      const json = `${JSON.stringify(manifest, null, 2)}\n`;
      const blob = new Blob([json], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      try {
        const a = document.createElement("a");
        a.href = url;
        a.download = "podium-fleet-manifest.json";
        a.click();
      } finally {
        URL.revokeObjectURL(url);
      }
      const sourceOmittedNote =
        manifest.sourceNode && !manifest.sourceNode.baseUrl
          ? " Current localhost Primary URL was omitted (not reachable from another computer; open Podium via its Dev Tunnel URL to include it)."
          : "";
      setListNotice(
        `Exported metadata-only manifest (${manifest.endpoints.length} endpoint${manifest.endpoints.length === 1 ? "" : "s"}, no keys).${sourceOmittedNote} For encrypted migration with keys, run "Agent Maestro: Export Podium Fleet Bundle" in VS Code.`,
      );
    } catch (err) {
      setListError(
        err instanceof Error ? err.message : "Failed to export fleet manifest",
      );
    } finally {
      setManifestBusy(null);
    }
  };

  const handleImportManifestFile = async (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !onImportManifest || manifestBusy) {
      return;
    }
    setManifestBusy("import");
    setListError(null);
    setListNotice(null);
    try {
      if (file.size > MAX_MANIFEST_BYTES) {
        throw new Error(
          `Fleet manifest exceeds the ${MAX_MANIFEST_BYTES} byte limit.`,
        );
      }
      const text = await file.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error("Selected file is not valid JSON.");
      }
      const report = await onImportManifest(parsed as FleetManifest);
      const skippedNoUrlCount = report.items.filter(
        (item) => item.outcome === "skipped_no_url",
      ).length;
      const summary = [
        report.needsKeyCount > 0
          ? `${report.needsKeyCount} imported (enter Admin keys to connect)`
          : null,
        report.importedCount > 0 ? `${report.importedCount} imported` : null,
        report.skippedSelfCount > 0
          ? `${report.skippedSelfCount} skipped (this host)`
          : null,
        report.skippedDuplicateCount > 0
          ? `${report.skippedDuplicateCount} already saved`
          : null,
        skippedNoUrlCount > 0
          ? `${skippedNoUrlCount} previous Primary omitted (no reachable URL)`
          : null,
        report.failedCount > 0 ? `${report.failedCount} failed` : null,
      ]
        .filter(Boolean)
        .join(" · ");
      setListNotice(
        summary
          ? `Manifest imported: ${summary}.`
          : "Manifest imported (no new endpoints to add).",
      );
    } catch (err) {
      setListError(
        err instanceof Error ? err.message : "Failed to import fleet manifest",
      );
    } finally {
      setManifestBusy(null);
    }
  };

  const handleDelete = async (ep: EndpointPublicView) => {
    if (busyAction) {
      return;
    }
    const seq = ++listActionSeqRef.current;
    setListAuthWait(null);
    setListWaitTimedOut(false);
    setBusyAction({ id: ep.id, kind: "delete" });
    setConfirmDeleteId(null);
    setListError(null);
    setListNotice(null);
    try {
      const res = await onDeleteEndpoint(ep.id);
      if (listActionSeqRef.current !== seq) {
        return;
      }
      setListNotice(
        res.warning
          ? `${ep.name} removed (${res.warning})`
          : `Removed "${ep.name}".`,
      );
    } catch (err) {
      if (listActionSeqRef.current !== seq) {
        return;
      }
      setListError(
        err instanceof Error ? err.message : "Failed to remove endpoint",
      );
    } finally {
      if (listActionSeqRef.current === seq) {
        setBusyAction(null);
      }
    }
  };

  const modalContent = (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/55 p-3 sm:p-4 backdrop-blur-xs"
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
        aria-labelledby="endpoints-modal-title"
        data-testid="endpoints-modal"
        tabIndex={-1}
        className="flex max-h-[calc(100dvh-1.5rem)] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xl outline-none dark:border-slate-800 dark:bg-slate-900 dark:shadow-2xl dark:shadow-black/50 dark:ring-1 dark:ring-white/10"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-200/80 px-4 py-3 dark:border-slate-800">
          <div className="flex min-w-0 items-center gap-2">
            <Server className="h-4 w-4 shrink-0 text-indigo-600 dark:text-indigo-400" />
            <h2
              id="endpoints-modal-title"
              className="truncate text-sm font-semibold text-slate-900 dark:text-slate-100"
            >
              Agent Maestro Endpoints
            </h2>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            aria-label="Close endpoints manager"
            className="-mr-1.5 grid size-11 shrink-0 place-items-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4 text-xs text-slate-600 dark:text-slate-300">
          {localNode && (
            <section
              aria-label="Local node"
              className="rounded-xl border border-slate-200/90 bg-slate-50/75 p-3 dark:border-slate-800 dark:bg-slate-950/60"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="text-[13px] font-semibold text-slate-900 dark:text-slate-100">
                    Local
                  </span>
                  <span className="truncate font-mono text-[11px] text-slate-500 dark:text-slate-400">
                    {localNode.hostname}
                  </span>
                  <span className="rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-[10px] text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                    v{localNode.version}
                  </span>
                </div>
                <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10.5px] font-medium text-emerald-700 dark:border-emerald-800/70 dark:bg-emerald-950/60 dark:text-emerald-300">
                  {localNode.authRequired ? "Admin key set" : "Keyless (local)"}
                </span>
              </div>
              <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500 dark:text-slate-400">
                <span>
                  Node ID:{" "}
                  <code className="font-mono">
                    {localNode.nodeId.slice(0, 8)}
                  </code>
                </span>
                <span>Platform: {localNode.platform}</span>
              </div>
            </section>
          )}

          {localNode && !localNode.authRequired && federationAllowed && (
            <div
              role="note"
              className="flex items-start gap-2 rounded-xl border border-amber-200/90 bg-amber-50/80 px-3 py-2 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-200"
            >
              <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                Set an Admin API Key in VS Code to access Podium remotely. For
                transparent TCP forwarding, protect both control and model
                requests by setting both keys.
              </span>
            </div>
          )}

          {!federationAllowed && (
            <div
              role="alert"
              data-testid="federation-key-required-notice"
              className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/60 dark:text-amber-200"
            >
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
              <div className="min-w-0 flex-1 space-y-1">
                <p className="font-medium">
                  Local Admin API Key required for remote endpoints
                </p>
                <p className="text-xs opacity-90">
                  Remote endpoint management is disabled while accessing a
                  keyless primary over a tunnel or LAN. Run{" "}
                  <code className="font-mono">
                    Agent Maestro: Set Admin API Key
                  </code>{" "}
                  in VS Code, then sign in to manage remote machines.
                </p>
              </div>
            </div>
          )}

          {listNotice && (
            <div
              role="status"
              className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/50 dark:text-emerald-300"
            >
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 flex-1 break-words">{listNotice}</span>
            </div>
          )}

          {listError && (
            <div
              role="alert"
              className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300"
            >
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 flex-1 break-words">{listError}</span>
            </div>
          )}

          {federationAllowed &&
            mode === "list" &&
            isListWaitingForSignIn &&
            listAuthWait &&
            listAuthWaitEndpoint && (
              <TunnelAuthWaitingCard
                hostname={localNode?.hostname}
                detail={`${listAuthWait.endpointName}: ${listAuthWait.detail}`}
                timedOut={listWaitTimedOut}
                retrying={busyAction?.id === listAuthWait.endpointId}
                onRetry={() =>
                  void handleTestSaved(
                    listAuthWaitEndpoint,
                    listAuthWait.reconnectPrivateTunnel
                      ? { reconnectPrivateTunnel: true }
                      : undefined,
                    { keepWaitingCard: true },
                  )
                }
                onCancel={handleCancelListWait}
                testId="list-tunnel-auth-waiting"
              />
            )}

          {federationAllowed && mode === "list" && (
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                  Remote Endpoints ({endpoints.length})
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {localNode?.authRequired && onExportManifest && (
                    <button
                      type="button"
                      data-testid="export-manifest-button"
                      disabled={manifestBusy !== null}
                      onClick={() => void handleExportManifest()}
                      title="Export metadata-only manifest (no Admin keys)"
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      {manifestBusy === "export" ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Download className="h-3.5 w-3.5" />
                      )}
                      <span>Export</span>
                    </button>
                  )}
                  {localNode?.authRequired && onImportManifest && (
                    <>
                      <input
                        ref={manifestInputRef}
                        type="file"
                        accept=".json,application/json"
                        data-testid="import-manifest-input"
                        tabIndex={-1}
                        aria-hidden="true"
                        onChange={(e) => void handleImportManifestFile(e)}
                        className="hidden"
                      />
                      <button
                        type="button"
                        data-testid="import-manifest-button"
                        disabled={manifestBusy !== null}
                        onClick={() => manifestInputRef.current?.click()}
                        title="Import metadata-only manifest (no Admin keys)"
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                      >
                        {manifestBusy === "import" ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Upload className="h-3.5 w-3.5" />
                        )}
                        <span>Import</span>
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    data-testid="open-add-endpoint-button"
                    onClick={startAdd}
                    className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-500"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>Add Endpoint</span>
                  </button>
                </div>
              </div>

              {endpoints.length === 0 ? (
                <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-slate-200 px-4 py-8 text-center dark:border-slate-800">
                  <Globe className="mb-2 h-6 w-6 text-slate-400" />
                  <p className="font-medium text-slate-800 dark:text-slate-200">
                    No remote endpoints connected
                  </p>
                  <p className="mt-1 max-w-sm text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                    Add another machine running Agent Maestro via a VS Code Dev
                    Tunnel, Tailscale/LAN URL, or SSH tunnel to manage all
                    agents from this Podium tab.
                  </p>
                </div>
              ) : (
                <ul className="space-y-2">
                  {endpoints.map((ep) => {
                    const badge = endpointStatusBadge(
                      ep.status,
                      ep.lastErrorCode,
                    );
                    const needsSetup =
                      ep.enabled && needsTunnelAttention(ep.lastErrorCode);
                    const isTunnelEndpoint = Boolean(
                      devTunnelAddress(ep.baseUrl),
                    );
                    const showReconnectTunnel =
                      ep.enabled &&
                      isTunnelEndpoint &&
                      Boolean(localNode?.authRequired) &&
                      (needsSetup ||
                        (!ep.privateTunnel && ep.status !== "connected"));
                    const anyBusy = busyAction !== null;
                    const busyReconnect =
                      busyAction?.id === ep.id &&
                      busyAction.kind === "reconnect";
                    const busyTest =
                      busyAction?.id === ep.id && busyAction.kind === "test";
                    return (
                      <li
                        key={ep.id}
                        data-testid={`endpoint-card-${ep.id}`}
                        className="rounded-xl border border-slate-200/90 bg-white p-3 dark:border-slate-800 dark:bg-slate-950/60"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="truncate text-[13px] font-semibold text-slate-900 dark:text-slate-100">
                                {ep.name}
                              </span>
                              <span
                                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium ${badge.badgeClass}`}
                              >
                                <span
                                  aria-hidden="true"
                                  className={`h-1.5 w-1.5 rounded-full ${badge.dotClass}`}
                                />
                                {needsSetup ? "Tunnel access" : badge.label}
                              </span>
                              {ep.latencyMs !== undefined &&
                                ep.status === "connected" && (
                                  <span className="font-mono text-[10.5px] text-slate-400">
                                    {ep.latencyMs}ms
                                  </span>
                                )}
                            </div>
                            <p className="mt-1 break-all font-mono text-[11px] text-slate-500 dark:text-slate-400">
                              {ep.baseUrl}
                            </p>
                            {(ep.hostname || ep.version) && (
                              <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                                {[
                                  ep.hostname,
                                  ep.version ? `v${ep.version}` : undefined,
                                  ep.platform,
                                  ep.hasApiKey ? "Key saved" : "No key",
                                  ep.privateTunnel
                                    ? "Private tunnel"
                                    : undefined,
                                ]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </p>
                            )}
                          </div>

                          <div className="flex shrink-0 items-center gap-1">
                            {confirmDeleteId === ep.id ? (
                              <>
                                <button
                                  type="button"
                                  disabled={anyBusy}
                                  onClick={() => void handleDelete(ep)}
                                  data-testid={`confirm-remove-endpoint-${ep.id}`}
                                  className="inline-flex min-h-9 items-center rounded-lg bg-red-600 px-2.5 py-1 text-xs font-medium text-white transition hover:bg-red-700 disabled:opacity-50"
                                >
                                  Confirm
                                </button>
                                <button
                                  type="button"
                                  disabled={anyBusy}
                                  onClick={() => setConfirmDeleteId(null)}
                                  className="inline-flex min-h-9 items-center rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                                >
                                  Cancel
                                </button>
                              </>
                            ) : (
                              <>
                                {showReconnectTunnel && (
                                  <button
                                    type="button"
                                    disabled={anyBusy}
                                    onClick={() =>
                                      void handleTestSaved(ep, {
                                        reconnectPrivateTunnel: true,
                                      })
                                    }
                                    title="Reconnect private Dev Tunnel access"
                                    aria-label={`Reconnect private tunnel for ${ep.name}`}
                                    data-testid={`reconnect-tunnel-${ep.id}`}
                                    className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-xs font-medium text-indigo-700 transition hover:bg-indigo-100 disabled:opacity-50 dark:border-indigo-800/70 dark:bg-indigo-950/60 dark:text-indigo-300 dark:hover:bg-indigo-900/60"
                                  >
                                    {busyReconnect ? (
                                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                    ) : (
                                      <Link2 className="h-3.5 w-3.5" />
                                    )}
                                    <span>Reconnect</span>
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={anyBusy}
                                  onClick={() => void handleTestSaved(ep)}
                                  title="Test connection"
                                  aria-label={`Test ${ep.name}`}
                                  className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                                >
                                  {busyTest ? (
                                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                  ) : (
                                    <RefreshCw className="h-3.5 w-3.5" />
                                  )}
                                  <span>Test</span>
                                </button>
                                <button
                                  type="button"
                                  disabled={anyBusy}
                                  onClick={() => void handleToggleEnabled(ep)}
                                  title={
                                    ep.enabled
                                      ? "Disable endpoint"
                                      : "Enable endpoint"
                                  }
                                  aria-label={
                                    ep.enabled
                                      ? `Disable ${ep.name}`
                                      : `Enable ${ep.name}`
                                  }
                                  className="grid size-9 place-items-center rounded-lg border border-slate-200 bg-slate-50 text-slate-600 transition hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
                                >
                                  <Power className="h-3.5 w-3.5" />
                                </button>
                                <button
                                  type="button"
                                  disabled={anyBusy}
                                  onClick={() => startEdit(ep)}
                                  title="Edit endpoint"
                                  aria-label={`Edit ${ep.name}`}
                                  className="grid size-9 place-items-center rounded-lg border border-slate-200 bg-slate-50 text-slate-600 transition hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
                                >
                                  <Edit3 className="h-3.5 w-3.5" />
                                </button>
                                <button
                                  type="button"
                                  disabled={anyBusy}
                                  onClick={() => setConfirmDeleteId(ep.id)}
                                  title="Remove endpoint"
                                  aria-label={`Remove ${ep.name}`}
                                  data-testid={`remove-endpoint-${ep.id}`}
                                  className="grid size-9 place-items-center rounded-lg border border-red-200 bg-red-50/70 text-red-600 transition hover:bg-red-100 disabled:opacity-50 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-400 dark:hover:bg-red-900/60"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </>
                            )}
                          </div>
                        </div>

                        {ep.lastError && ep.enabled && (
                          <div className="mt-2 flex items-start gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-200">
                            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                            <span className="min-w-0 break-words">
                              {ep.lastError}
                            </span>
                          </div>
                        )}
                        {needsSetup && isTunnelEndpoint && (
                          <TunnelHelp
                            hostname={localNode?.hostname}
                            authRequired={localNode?.authRequired}
                          />
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}

          {federationAllowed && (mode === "add" || mode === "edit") && (
            <form
              data-testid="add-endpoint-form"
              onSubmit={(e) => void handleSubmitForm(e)}
              className="space-y-3 rounded-xl border border-slate-200/90 bg-slate-50/60 p-3.5 dark:border-slate-800 dark:bg-slate-950/60"
            >
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                  {mode === "add"
                    ? "Add Remote Endpoint"
                    : `Edit "${editingEndpoint?.name}"`}
                </h3>
                <button
                  type="button"
                  onClick={resetForm}
                  className="text-[11px] font-medium text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
                >
                  Cancel
                </button>
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="endpoint-name-input"
                  className="block text-[11px] font-medium text-slate-700 dark:text-slate-300"
                >
                  Display Name
                </label>
                <input
                  id="endpoint-name-input"
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={60}
                  placeholder="e.g. MacBook Pro or Cloud Devbox"
                  className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-900 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/20 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                />
              </div>

              <div className="space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label
                    htmlFor="endpoint-url-input"
                    className="block text-[11px] font-medium text-slate-700 dark:text-slate-300"
                  >
                    Endpoint URL
                  </label>
                  {onDiscoverTunnels && localNode?.authRequired && (
                    <button
                      type="button"
                      disabled={discovering}
                      onClick={() => void handleDiscoverTunnels()}
                      data-testid="discover-tunnels-button"
                      className="inline-flex items-center gap-1 rounded-md border border-indigo-200 bg-indigo-50/80 px-2 py-0.5 text-[11px] font-medium text-indigo-700 transition hover:bg-indigo-100 disabled:opacity-50 dark:border-indigo-800/70 dark:bg-indigo-950/60 dark:text-indigo-300 dark:hover:bg-indigo-900/60"
                    >
                      {discovering ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Radar className="h-3 w-3" />
                      )}
                      <span>
                        {discoveredTunnels
                          ? "Refresh Dev Tunnels"
                          : "Discover from VS Code account"}
                      </span>
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <input
                    ref={urlInputRef}
                    id="endpoint-url-input"
                    type="url"
                    value={baseUrl}
                    onChange={(e) => {
                      testSeqRef.current += 1;
                      setTesting(false);
                      if (
                        isDiscoverWaitingForSignIn ||
                        (discovering && discoveredTunnels === null)
                      ) {
                        handleCancelDiscoverWait();
                      }
                      setBaseUrl(e.target.value);
                      setFormError(null);
                      setFormErrorCode(undefined);
                      setTestResult(null);
                      setAllowUnauthenticatedRemote(false);
                      setPromptUnauthenticatedConfirm(false);
                    }}
                    placeholder="https://abc-23333.usw2.devtunnels.ms"
                    className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/20 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                  />
                  {cameraQrSupported && (
                    <button
                      ref={scanQrButtonRef}
                      type="button"
                      data-testid="scan-qr-button"
                      aria-expanded={qrScannerOpen}
                      aria-label={
                        qrScannerOpen ? "Close QR scanner" : "Scan QR code"
                      }
                      title="Scan Endpoint URL QR code with camera"
                      onClick={() => setQrScannerOpen((prev) => !prev)}
                      className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      <QrCode className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Scan QR</span>
                    </button>
                  )}
                </div>
                {qrScannerOpen && (
                  <QrScannerOverlay
                    onScan={handleQrScanned}
                    onClose={handleCloseQrScanner}
                  />
                )}
                {discoverOpen && (
                  <div
                    data-testid="discovered-tunnels-panel"
                    className="mt-1.5 space-y-1.5 rounded-lg border border-slate-200/90 bg-white p-2.5 text-[11px] dark:border-slate-800 dark:bg-slate-900/80"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-slate-700 dark:text-slate-200">
                        Active VS Code Dev Tunnels
                      </span>
                      <button
                        type="button"
                        onClick={resetDiscovery}
                        className="text-[11px] text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                      >
                        Hide
                      </button>
                    </div>
                    {isDiscoverWaitingForSignIn ? (
                      <TunnelAuthWaitingCard
                        hostname={localNode?.hostname}
                        detail={discoverError!.message}
                        timedOut={discoverWaitTimedOut}
                        retrying={discovering}
                        onRetry={() =>
                          void handleDiscoverTunnels({ keepWaitingCard: true })
                        }
                        onCancel={handleCancelDiscoverWait}
                        testId="discover-tunnel-auth-waiting"
                      />
                    ) : discovering ? (
                      <div className="flex items-center gap-1.5 text-slate-500 dark:text-slate-400">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        <span>Checking active Dev Tunnels…</span>
                      </div>
                    ) : discoverError ? (
                      <div className="space-y-1.5">
                        <p
                          role="alert"
                          className="text-red-700 dark:text-red-300"
                        >
                          {discoverError.message}
                        </p>
                        {needsTunnelAttention(discoverError.code) && (
                          <TunnelHelp
                            hostname={localNode?.hostname}
                            authRequired={localNode?.authRequired}
                            expanded
                          />
                        )}
                      </div>
                    ) : discoveredTunnels && discoveredTunnels.length === 0 ? (
                      <p className="text-slate-500 dark:text-slate-400">
                        No active forwarded Dev Tunnels found on this VS Code
                        GitHub account. Forward port 23333 on the remote machine
                        first, then refresh.
                      </p>
                    ) : (
                      discoveredTunnels && (
                        <ul className="max-h-40 space-y-1 overflow-y-auto">
                          {discoveredTunnels.map((entry) => {
                            const selected = endpointUrl === entry.origin;
                            return (
                              <li key={entry.origin}>
                                <button
                                  type="button"
                                  data-testid={`discovered-tunnel-${entry.tunnelId}-${entry.port}`}
                                  onClick={() =>
                                    handleSelectDiscoveredTunnel(entry)
                                  }
                                  className={`flex w-full items-center justify-between gap-2 rounded-md border px-2 py-1.5 text-left transition ${
                                    selected
                                      ? "border-indigo-400 bg-indigo-50/80 dark:border-indigo-500 dark:bg-indigo-950/60"
                                      : "border-slate-200/80 bg-slate-50/70 hover:border-indigo-300 hover:bg-indigo-50/40 dark:border-slate-800 dark:bg-slate-950/50 dark:hover:border-indigo-700"
                                  }`}
                                >
                                  <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-slate-800 dark:text-slate-200">
                                    {entry.origin}
                                  </span>
                                  <span className="flex shrink-0 items-center gap-1">
                                    {entry.matchesDefaultPort && (
                                      <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-medium text-emerald-800 dark:bg-emerald-950/80 dark:text-emerald-300">
                                        :{entry.port}
                                      </span>
                                    )}
                                    {entry.alreadyPairedName && (
                                      <span className="rounded bg-slate-200/80 px-1.5 py-0.5 text-[10px] text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                                        Paired ({entry.alreadyPairedName})
                                      </span>
                                    )}
                                  </span>
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      )
                    )}
                  </div>
                )}
                {invalidLink && (
                  <p
                    role="alert"
                    className="text-xs text-amber-700 dark:text-amber-300"
                  >
                    Remove credentials, query parameters and fragments from the
                    URL.
                  </p>
                )}
                {tunnel && (
                  <div className="mt-1.5 rounded-lg bg-slate-50 px-2.5 py-2 text-[11px] leading-relaxed text-slate-600 dark:bg-slate-800/75 dark:text-slate-300">
                    {tunnel.origin !== baseUrl.trim().replace(/\/$/, "") && (
                      <p className="break-all font-mono">{tunnel.origin}</p>
                    )}
                    <TunnelHelp
                      hostname={localNode?.hostname}
                      authRequired={localNode?.authRequired}
                      expanded={
                        !!testResult &&
                        !testResult.ok &&
                        !isTestWaitingForSignIn &&
                        needsTunnelAttention(testResult.code)
                      }
                    />
                  </div>
                )}
                {isPlainHttpNonLoopback && (
                  <p className="text-[11px] text-amber-700 dark:text-amber-400">
                    Plain HTTP sends the Admin API Key unencrypted; use HTTPS
                    (Dev Tunnel) or a private VPN/Tailscale network.
                  </p>
                )}
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="endpoint-key-input"
                  className="block text-[11px] font-medium text-slate-700 dark:text-slate-300"
                >
                  Remote Admin API Key{" "}
                  {mode === "edit" &&
                  editingEndpoint?.hasApiKey &&
                  !urlChangedInEdit
                    ? "(leave blank to keep saved key)"
                    : urlChangedInEdit && editingEndpoint?.hasApiKey
                      ? canReuseSavedKeyOnTunnelRotation
                        ? "(leave blank to reuse saved key for the same machine)"
                        : "(required when changing URL)"
                      : tunnel
                        ? "(required for private access)"
                        : "(recommended)"}
                </label>
                <input
                  id="endpoint-key-input"
                  type="password"
                  autoComplete="off"
                  disabled={clearApiKey}
                  value={apiKey}
                  onChange={(e) => {
                    testSeqRef.current += 1;
                    setTesting(false);
                    if (isDiscoverWaitingForSignIn) {
                      handleCancelDiscoverWait();
                    }
                    setApiKey(e.target.value);
                    setTestResult(null);
                  }}
                  placeholder="Paste remote Admin API Key"
                  className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/20 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                />
                {mode === "edit" && editingEndpoint?.hasApiKey && (
                  <label className="mt-1 flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-400">
                    <input
                      type="checkbox"
                      checked={clearApiKey}
                      onChange={(e) => {
                        testSeqRef.current += 1;
                        setTesting(false);
                        if (isDiscoverWaitingForSignIn) {
                          handleCancelDiscoverWait();
                        }
                        setClearApiKey(e.target.checked);
                        setTestResult(null);
                        if (e.target.checked) {
                          setApiKey("");
                        }
                      }}
                      className="h-3.5 w-3.5 rounded border-slate-300"
                    />
                    <span>Clear saved Admin API Key</span>
                  </label>
                )}
                {showReconnectInEditOption && (
                  <label className="mt-1 flex cursor-pointer items-center gap-1.5 text-[11px] text-indigo-700 dark:text-indigo-300">
                    <input
                      type="checkbox"
                      data-testid="edit-reconnect-tunnel-checkbox"
                      checked={reconnectTunnelInEdit}
                      onChange={(e) => {
                        testSeqRef.current += 1;
                        setTesting(false);
                        if (isDiscoverWaitingForSignIn) {
                          handleCancelDiscoverWait();
                        }
                        setReconnectTunnelInEdit(e.target.checked);
                        setTestResult(null);
                      }}
                      className="h-3.5 w-3.5 rounded border-indigo-300"
                    />
                    <span>
                      Reconnect Private Dev Tunnel access using the host VS Code
                      GitHub account
                    </span>
                  </label>
                )}
              </div>

              {promptUnauthenticatedConfirm && (
                <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-[11px] text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-200">
                  <input
                    type="checkbox"
                    checked={allowUnauthenticatedRemote}
                    onChange={(e) =>
                      setAllowUnauthenticatedRemote(e.target.checked)
                    }
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded border-amber-400"
                  />
                  <span>
                    Allow connecting to this unauthenticated non-loopback
                    endpoint (recommended only on private LAN/Tailscale).
                  </span>
                </label>
              )}

              {testResult &&
                (isTestWaitingForSignIn ? (
                  <TunnelAuthWaitingCard
                    hostname={localNode?.hostname}
                    detail={testResult.ok ? "" : testResult.message}
                    timedOut={testWaitTimedOut}
                    retrying={testing}
                    onRetry={() =>
                      void handleTestForm({ keepWaitingCard: true })
                    }
                    onCancel={handleCancelTestWait}
                    testId="endpoint-tunnel-auth-waiting"
                  />
                ) : (
                  <div
                    role={testResult.ok ? "status" : "alert"}
                    data-testid="endpoint-test-result"
                    className={`flex items-start gap-2 rounded-lg border px-2.5 py-2 text-xs ${
                      testResult.ok
                        ? "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/50 dark:text-emerald-300"
                        : "border-red-200 bg-red-50 text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300"
                    }`}
                  >
                    {testResult.ok ? (
                      <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    ) : (
                      <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    )}
                    <span className="min-w-0 flex-1 break-words">
                      {testResult.ok
                        ? `Connected to ${testResult.node.hostname} (v${testResult.node.version} · ${testResult.latencyMs}ms)`
                        : testResult.message}
                    </span>
                  </div>
                ))}

              {formError && (
                <div
                  role="alert"
                  data-testid="endpoint-form-error"
                  className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-2.5 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300"
                >
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span className="min-w-0 flex-1 break-words">
                    {formError}
                  </span>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={testing || saving || invalidLink || !baseUrl.trim()}
                  onClick={() => void handleTestForm()}
                  data-testid="test-endpoint-button"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  {testing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>Test Connection</span>
                </button>
                <button
                  type="submit"
                  disabled={
                    saving ||
                    testing ||
                    invalidLink ||
                    !name.trim() ||
                    !baseUrl.trim()
                  }
                  data-testid="save-endpoint-button"
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-500 disabled:opacity-50"
                >
                  {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>Save</span>
                </button>
              </div>
            </form>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-slate-200/80 px-4 py-3 dark:border-slate-800">
          <span className="text-[11px] text-slate-500 dark:text-slate-400">
            Remote keys are stored in VS Code SecretStorage, never in browser
            storage.
          </span>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-8 shrink-0 items-center rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-700 transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );

  return createPortal(modalContent, document.body);
}
