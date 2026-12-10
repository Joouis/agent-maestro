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
import { useEffect, useState } from "react";

import type { ClaudeHookState, PodiumSettings } from "../types";

interface RemoteApprovalModalProps {
  open: boolean;
  settings: PodiumSettings | null;
  onClose: () => void;
  onInstallHook: () => Promise<void>;
  onUninstallHook: () => Promise<void>;
  onToggleAwayMode: (awayMode: boolean) => Promise<void>;
}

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
          "bg-zinc-100 text-zinc-700 border-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:border-zinc-700",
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

  // Reset transient feedback whenever the modal is closed/reopened, and allow
  // closing via Escape when no install/uninstall/toggle request is in flight.
  useEffect(() => {
    if (!open) {
      setError(null);
      setJustInstalled(false);
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && busyAction === null) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, busyAction, onClose]);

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

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="remote-approvals-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && busyAction === null) {
          onClose();
        }
      }}
    >
      <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white shadow-xl dark:border-slate-800 dark:bg-slate-900">
        <div className="flex items-center justify-between border-b border-slate-200/80 px-4 py-3 dark:border-slate-800">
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
            type="button"
            disabled={busyAction !== null}
            onClick={onClose}
            aria-label="Close remote approvals settings"
            className="rounded-lg p-1 text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-50 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3.5 px-4 py-4 text-xs text-zinc-600 dark:text-zinc-300">
          <div className="space-y-1.5 leading-relaxed">
            <p>
              When <strong>Away Mode is OFF</strong> (or no Podium browser is
              connected), external Claude Code CLI and Desktop sessions behave
              normally on your desktop.
            </p>
            <p>
              When <strong>Away Mode is ON</strong>, blocked permission prompts
              and questions from external Claude sessions appear here for remote
              approval.
            </p>
          </div>

          <div className="rounded-xl border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-zinc-950/70">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-zinc-800 dark:text-zinc-200">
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
              <div className="mt-2 space-y-1 text-[11px] text-zinc-500 dark:text-zinc-400">
                <div>
                  <span className="font-medium text-zinc-600 dark:text-zinc-300">
                    Settings file:{" "}
                  </span>
                  <code className="break-all font-mono text-[11px]">
                    {hook.settingsPath}
                  </code>
                </div>
                <div>
                  <span className="font-medium text-zinc-600 dark:text-zinc-300">
                    Hook URL:{" "}
                  </span>
                  <code className="break-all font-mono text-[11px]">
                    {hook.configuredUrl ?? hook.expectedUrl}
                  </code>
                </div>
                <p className="pt-0.5 text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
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
            <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-[11px] leading-relaxed text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/50 dark:text-emerald-200">
              Hook saved to{" "}
              <code className="font-mono">{hook?.settingsPath}</code>. Restart
              or start a new Claude Code session for the hook to load (sessions
              started earlier won&apos;t call it).
            </div>
          )}

          {state === "installed" && (
            <div className="flex items-center justify-between gap-3 rounded-xl border border-zinc-200 px-3 py-2.5 dark:border-zinc-800">
              <div>
                <div className="font-medium text-zinc-900 dark:text-zinc-100">
                  Away Mode
                </div>
                <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                  {awayEffective
                    ? "Active — external prompts are forwarded here"
                    : awayMode
                      ? "Saved ON — activates while Podium is connected"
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
                className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-3 text-xs font-medium transition disabled:opacity-50 ${
                  awayMode
                    ? "bg-amber-500 text-zinc-950 hover:bg-amber-400"
                    : "border border-zinc-300 bg-white text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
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
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300">
              {error}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-zinc-200 px-4 py-3 dark:border-zinc-800">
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
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-indigo-600 px-3 text-xs font-medium text-white shadow-2xs transition hover:bg-indigo-500 disabled:opacity-50 dark:bg-indigo-500 dark:hover:bg-indigo-400"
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
            type="button"
            disabled={busyAction !== null}
            onClick={onClose}
            className="inline-flex h-8 items-center rounded-lg border border-zinc-300 bg-white px-3 text-xs font-medium text-zinc-700 transition hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
