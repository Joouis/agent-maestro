import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Shield,
  ShieldAlert,
  ShieldOff,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { ClaudeHookState, PodiumSettings } from "../types";
import { acquireAppRootInert } from "./modalRootInert";

interface RemoteApprovalModalProps {
  open: boolean;
  settings: PodiumSettings | null;
  /** Preferred fallback focus selector when the original trigger element unmounted (e.g. opened from Doctor). */
  returnFocusSelector?: string;
  onClose: () => void;
  onInstallHook: () => Promise<void>;
  onUninstallHook: () => Promise<void>;
  onToggleAwayMode: (awayMode: boolean) => Promise<void>;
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
  returnFocusSelector,
  onClose,
  onInstallHook,
  onUninstallHook,
  onToggleAwayMode,
}: RemoteApprovalModalProps) {
  const [busyAction, setBusyAction] = useState<
    "install" | "uninstall" | "toggle" | null
  >(null);
  const [error, setError] = useState<string | null>(null);
  const [justInstalled, setJustInstalled] = useState(false);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const doneButtonRef = useRef<HTMLButtonElement | null>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  const busyActionRef = useRef(busyAction);
  busyActionRef.current = busyAction;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // Snapshot the preferred fallback selector while open so clearing the prop
  // alongside `open={false}` does not erase it before close cleanup runs.
  const openReturnFocusSelectorRef = useRef<string | undefined>(undefined);
  if (open) {
    openReturnFocusSelectorRef.current = returnFocusSelector;
  }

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
        if (busyActionRef.current === null) {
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
  }, [open, busyAction, settings?.claudeHook.state]);

  if (!open) {
    return null;
  }

  const hook = settings?.claudeHook;
  const state: ClaudeHookState = hook?.state ?? "not_installed";
  const badge = statusBadge(state);
  const BadgeIcon = badge.Icon;

  const canInstall =
    settings !== null &&
    (state === "not_installed" ||
      state === "port_mismatch" ||
      state === "secret_mismatch" ||
      state === "secret_locked");
  const isRepair = state !== "not_installed";
  const canUninstall =
    settings !== null &&
    (state === "installed" ||
      state === "port_mismatch" ||
      state === "secret_mismatch" ||
      state === "secret_locked");
  const awayMode = Boolean(settings?.awayMode);
  const awayEffective = Boolean(settings?.awayModeEffective);

  const runAction = async (
    kind: "install" | "uninstall" | "toggle",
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

          {state === "installed" && (
            <div className="flex items-center justify-between gap-3 rounded-xl border border-slate-200/90 px-3 py-2.5 dark:border-slate-800">
              <div>
                <div className="font-medium text-slate-900 dark:text-slate-100">
                  Away Mode
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                  {awayEffective
                    ? settings?.pushResponderActive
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
                disabled={busyAction !== null}
                onClick={() =>
                  void runAction("toggle", () => onToggleAwayMode(!awayMode))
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
              onClick={() => void runAction("uninstall", onUninstallHook)}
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
              onClick={() => void runAction("install", onInstallHook)}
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
