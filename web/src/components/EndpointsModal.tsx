import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Edit3,
  Globe,
  Loader2,
  Plus,
  Power,
  RefreshCw,
  Server,
  ShieldAlert,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { devTunnelAddress, needsTunnelAttention } from "../../../src/devTunnel";
import { ApiError } from "../api";
import type {
  CreateEndpointInput,
  EndpointPublicView,
  EndpointStatus,
  EndpointTestResult,
  PodiumNodeInfo,
  UpdateEndpointInput,
} from "../types";
import { acquireAppRootInert } from "./modalRootInert";

export interface EndpointsModalProps {
  open: boolean;
  localNode: PodiumNodeInfo | null;
  endpoints: EndpointPublicView[];
  federationAllowed: boolean;
  onClose: () => void;
  onTestCandidate: (input: {
    baseUrl: string;
    apiKey?: string;
  }) => Promise<EndpointTestResult>;
  onTestSaved: (endpointId: string) => Promise<EndpointTestResult>;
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

function endpointStatusBadge(status: EndpointStatus): {
  label: string;
  dotClass: string;
  badgeClass: string;
} {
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
}: {
  hostname?: string;
  expanded?: boolean;
}) {
  return (
    <details
      open={expanded}
      className="text-xs leading-relaxed text-slate-600 dark:text-slate-300"
    >
      <summary className="cursor-pointer font-medium text-indigo-700 dark:text-indigo-300">
        Set up private access
      </summary>
      <p className="mt-1">
        In VS Code on{" "}
        <strong>{hostname || "the computer serving Podium"}</strong>, run{" "}
        <strong>Agent Maestro: Connect Private Dev Tunnel</strong>.
      </p>
      <p className="mt-1">
        Paste this address, sign in as the port owner, then test here with the
        remote Admin API Key.
      </p>
    </details>
  );
}

export function EndpointsModal({
  open,
  localNode,
  endpoints,
  federationAllowed,
  onClose,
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
  const [allowUnauthenticatedRemote, setAllowUnauthenticatedRemote] =
    useState(false);
  const [promptUnauthenticatedConfirm, setPromptUnauthenticatedConfirm] =
    useState(false);
  const [testResult, setTestResult] = useState<EndpointTestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [listNotice, setListNotice] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [busyEndpointId, setBusyEndpointId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  const testSeqRef = useRef(0);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const resetForm = () => {
    testSeqRef.current += 1;
    setMode("list");
    setEditingEndpoint(null);
    setName("");
    setBaseUrl("");
    setApiKey("");
    setClearApiKey(false);
    setAllowUnauthenticatedRemote(false);
    setPromptUnauthenticatedConfirm(false);
    setTestResult(null);
    setFormError(null);
  };

  useEffect(() => {
    if (!open) {
      resetForm();
      setListNotice(null);
      setListError(null);
      setBusyEndpointId(null);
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

  if (!open) {
    return null;
  }

  const startAdd = () => {
    setMode("add");
    setEditingEndpoint(null);
    setName("");
    setBaseUrl("");
    setApiKey("");
    setClearApiKey(false);
    setAllowUnauthenticatedRemote(false);
    setPromptUnauthenticatedConfirm(false);
    setTestResult(null);
    setFormError(null);
    setListError(null);
    setListNotice(null);
  };

  const startEdit = (ep: EndpointPublicView) => {
    setMode("edit");
    setEditingEndpoint(ep);
    setName(ep.name);
    setBaseUrl(ep.baseUrl);
    setApiKey("");
    setClearApiKey(false);
    setAllowUnauthenticatedRemote(false);
    setPromptUnauthenticatedConfirm(false);
    setTestResult(null);
    setFormError(null);
    setListError(null);
    setListNotice(null);
  };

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

  const handleTestForm = async () => {
    if (testing || invalidLink || !baseUrl.trim()) {
      return;
    }
    const seq = ++testSeqRef.current;
    setTesting(true);
    setFormError(null);
    setTestResult(null);
    try {
      const useSavedEndpointKey =
        mode === "edit" &&
        editingEndpoint !== null &&
        !urlChangedInEdit &&
        !apiKey.trim() &&
        !clearApiKey;
      const result = useSavedEndpointKey
        ? await onTestSaved(editingEndpoint.id)
        : await onTestCandidate({
            baseUrl: endpointUrl,
            ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
          });
      if (testSeqRef.current !== seq) {
        return;
      }
      setTestResult(result);
      if (result.ok) {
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
      setFormError(
        err instanceof Error ? err.message : "Failed to test connection",
      );
    } finally {
      if (testSeqRef.current === seq) {
        setTesting(false);
      }
    }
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

    setSaving(true);
    setFormError(null);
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
        };
        const updated = await onUpdateEndpoint(editingEndpoint.id, patch);
        resetForm();
        setListNotice(
          updated.replacedEndpointId
            ? `Updated "${updated.name}" (paired with a new machine identity).`
            : `Updated endpoint "${updated.name}".`,
        );
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === "remote_auth_recommended") {
        setPromptUnauthenticatedConfirm(true);
      }
      setFormError(
        err instanceof Error ? err.message : "Failed to save endpoint",
      );
    } finally {
      setSaving(false);
    }
  };

  const handleTestSaved = async (ep: EndpointPublicView) => {
    if (busyEndpointId) {
      return;
    }
    setBusyEndpointId(ep.id);
    setConfirmDeleteId(null);
    setListError(null);
    setListNotice(null);
    try {
      const result = await onTestSaved(ep.id);
      if (result.ok) {
        setListNotice(
          `${ep.name}: reachable (${result.latencyMs}ms · v${result.node.version})`,
        );
      } else {
        setListError(`${ep.name}: ${result.message}`);
      }
    } catch (err) {
      setListError(
        `${ep.name}: ${err instanceof Error ? err.message : "Test failed"}`,
      );
    } finally {
      setBusyEndpointId(null);
    }
  };

  const handleToggleEnabled = async (ep: EndpointPublicView) => {
    if (busyEndpointId) {
      return;
    }
    setBusyEndpointId(ep.id);
    setConfirmDeleteId(null);
    setListError(null);
    setListNotice(null);
    try {
      await onUpdateEndpoint(ep.id, { enabled: !ep.enabled });
    } catch (err) {
      setListError(
        err instanceof Error ? err.message : "Failed to update endpoint",
      );
    } finally {
      setBusyEndpointId(null);
    }
  };

  const handleDelete = async (ep: EndpointPublicView) => {
    if (busyEndpointId) {
      return;
    }
    setBusyEndpointId(ep.id);
    setConfirmDeleteId(null);
    setListError(null);
    setListNotice(null);
    try {
      const res = await onDeleteEndpoint(ep.id);
      setListNotice(
        res.warning
          ? `${ep.name} removed (${res.warning})`
          : `Removed "${ep.name}".`,
      );
    } catch (err) {
      setListError(
        err instanceof Error ? err.message : "Failed to remove endpoint",
      );
    } finally {
      setBusyEndpointId(null);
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

          {federationAllowed && mode === "list" && (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                  Remote Endpoints ({endpoints.length})
                </span>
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
                    const badge = endpointStatusBadge(ep.status);
                    const needsSetup =
                      ep.enabled && needsTunnelAttention(ep.lastErrorCode);
                    const busy = busyEndpointId === ep.id;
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
                                  disabled={busy}
                                  onClick={() => void handleDelete(ep)}
                                  data-testid={`confirm-remove-endpoint-${ep.id}`}
                                  className="inline-flex min-h-9 items-center rounded-lg bg-red-600 px-2.5 py-1 text-xs font-medium text-white transition hover:bg-red-700 disabled:opacity-50"
                                >
                                  Confirm
                                </button>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => setConfirmDeleteId(null)}
                                  className="inline-flex min-h-9 items-center rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                                >
                                  Cancel
                                </button>
                              </>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => void handleTestSaved(ep)}
                                  title="Test connection"
                                  aria-label={`Test ${ep.name}`}
                                  className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                                >
                                  {busy ? (
                                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                  ) : (
                                    <RefreshCw className="h-3.5 w-3.5" />
                                  )}
                                  <span>Test</span>
                                </button>
                                <button
                                  type="button"
                                  disabled={busy}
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
                                  disabled={busy}
                                  onClick={() => startEdit(ep)}
                                  title="Edit endpoint"
                                  aria-label={`Edit ${ep.name}`}
                                  className="grid size-9 place-items-center rounded-lg border border-slate-200 bg-slate-50 text-slate-600 transition hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
                                >
                                  <Edit3 className="h-3.5 w-3.5" />
                                </button>
                                <button
                                  type="button"
                                  disabled={busy}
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
                        {needsSetup && devTunnelAddress(ep.baseUrl) && (
                          <TunnelHelp hostname={localNode?.hostname} />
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
                <label
                  htmlFor="endpoint-url-input"
                  className="block text-[11px] font-medium text-slate-700 dark:text-slate-300"
                >
                  Endpoint URL
                </label>
                <input
                  id="endpoint-url-input"
                  type="url"
                  value={baseUrl}
                  onChange={(e) => {
                    testSeqRef.current += 1;
                    setTesting(false);
                    setBaseUrl(e.target.value);
                    setFormError(null);
                    setTestResult(null);
                    setAllowUnauthenticatedRemote(false);
                    setPromptUnauthenticatedConfirm(false);
                  }}
                  placeholder="https://abc-23333.usw2.devtunnels.ms"
                  className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/20 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                />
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
                      expanded={
                        !!testResult &&
                        !testResult.ok &&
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
                      ? "(required when changing URL)"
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

              {testResult && (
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
              )}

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
