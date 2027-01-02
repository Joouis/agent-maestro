import {
  AlertCircle,
  AlertTriangle,
  Bell,
  BellOff,
  BellRing,
  CheckCircle2,
  Loader2,
  Send,
  ShieldAlert,
  Smartphone,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import {
  clearAllPushSubscriptions,
  deletePushSubscription,
  ensureVapidKey,
  fetchNotificationsConfig,
  isAuthOrOriginError,
  lookupPushSubscription,
  testPushSubscription,
  updatePushSubscription,
  upsertPushSubscription,
} from "../api";
import type {
  NotificationPreferences,
  NotificationsConfigResponse,
  PushSubscriptionPublicView,
  PushTestResult,
} from "../types";
import {
  base64UrlToUint8Array,
  detectNotificationCapabilities,
  extractPushSubscriptionKeys,
  getSubscriptionApplicationServerKeyB64,
  inferDefaultDeviceLabel,
  isPushSubscriptionHealthyAndActive,
  readSharedLastSyncedEndpoint,
  registerPodiumServiceWorker,
  writeLastSyncedEndpoint,
  writeStoredPushSubscriptionId,
} from "../utils/notifications";
import { acquireAppRootInert } from "./modalRootInert";

export interface NotificationsModalProps {
  open: boolean;
  onClose: () => void;
  fallbackEnabled: boolean;
  fallbackPrefs: NotificationPreferences;
  onUpdateFallback: (enabled: boolean, prefs: NotificationPreferences) => void;
  onSyncComplete: (state: {
    currentSub: PushSubscriptionPublicView | null;
    vapidMismatch: boolean;
    needsReSync: boolean;
    permission: NotificationPermission | "unsupported";
  }) => void;
  onAuthError: (err: unknown) => void;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

const TRIGGER_PREFERENCE_ITEMS = [
  { key: "turnComplete", label: "Reply finished" },
] as const;

function formatPermissionRejectedMessage(
  permission: NotificationPermission,
  standalone: boolean,
  forFallback: boolean,
): string {
  if (permission === "denied") {
    return standalone
      ? "Notification permission is blocked. Enable notifications for Podium in your device Settings (Notifications > Podium) and try again."
      : "Notification permission is blocked in browser settings. Click the site info icon next to the URL, allow Notifications for this site, and try again.";
  }
  if (standalone) {
    return forFallback
      ? "Allow notifications for Podium in your device Settings to use foreground alerts."
      : "Notification permission was dismissed. Try again or enable notifications for Podium in your device Settings.";
  }
  return forFallback
    ? "Allow browser notifications to use foreground desktop alerts. If no prompt appeared, check the address bar for a quiet notification icon."
    : "Notification permission was dismissed. If no prompt appeared, check the address bar for a quiet notification icon or allow Notifications in site permissions.";
}

function NotificationPreferenceControls({
  preferences,
  disabled,
  testIdPrefix,
  pausedHintTestId,
  pausedHintId,
  surfaceClass,
  headerLabel,
  onToggle,
}: {
  preferences: NotificationPreferences;
  disabled: boolean;
  testIdPrefix: string;
  pausedHintTestId: string;
  pausedHintId: string;
  surfaceClass: string;
  headerLabel: string;
  onToggle: (key: keyof NotificationPreferences) => void;
}) {
  const muted = preferences.muted;
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="text-[11px] font-medium text-slate-700 dark:text-slate-300">
          {headerLabel}
        </div>
        {muted && (
          <span
            id={pausedHintId}
            data-testid={pausedHintTestId}
            className="text-[10.5px] font-medium text-amber-700 dark:text-amber-300"
          >
            Paused while muted
          </span>
        )}
      </div>
      <label
        className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 transition ${
          disabled ? "cursor-not-allowed opacity-70" : "cursor-pointer"
        } ${
          muted
            ? "border-amber-200 bg-amber-50/80 dark:border-amber-800/70 dark:bg-amber-950/50"
            : surfaceClass
        }`}
      >
        <span
          className={`text-[11.5px] font-medium ${
            muted
              ? "text-amber-900 dark:text-amber-200"
              : "text-slate-700 dark:text-slate-200"
          }`}
        >
          Mute (Do Not Disturb)
        </span>
        <input
          type="checkbox"
          data-testid={`${testIdPrefix}-muted`}
          checked={muted}
          disabled={disabled}
          onChange={() => onToggle("muted")}
          className="h-3.5 w-3.5 rounded accent-amber-600 disabled:cursor-not-allowed"
        />
      </label>
      <div className="space-y-1.5">
        {TRIGGER_PREFERENCE_ITEMS.map(({ key, label }) => {
          const itemDisabled = disabled || muted;
          return (
            <label
              key={key}
              className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 transition ${
                itemDisabled
                  ? "cursor-not-allowed border-slate-200/60 bg-slate-100/70 opacity-50 dark:border-slate-800/60 dark:bg-slate-900/40"
                  : `cursor-pointer ${surfaceClass}`
              }`}
            >
              <span className="text-[11.5px] text-slate-700 dark:text-slate-200">
                {label}
              </span>
              <input
                type="checkbox"
                data-testid={`${testIdPrefix}-${key}`}
                checked={preferences[key]}
                disabled={itemDisabled}
                aria-describedby={muted ? pausedHintId : undefined}
                onChange={() => onToggle(key)}
                className="h-3.5 w-3.5 rounded accent-indigo-600 disabled:cursor-not-allowed"
              />
            </label>
          );
        })}
        <p className="text-[10.5px] text-slate-500 dark:text-slate-400">
          Approvals, questions, and run errors are always sent while unmuted.
        </p>
      </div>
    </div>
  );
}

function formatShortTime(iso: string | undefined): string {
  if (!iso) {
    return "";
  }
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) {
    return "";
  }
  return new Date(ts).toLocaleString();
}

export function NotificationsModal({
  open,
  onClose,
  fallbackEnabled,
  fallbackPrefs,
  onUpdateFallback,
  onSyncComplete,
  onAuthError,
}: NotificationsModalProps) {
  const [loading, setLoading] = useState(false);
  const [config, setConfig] = useState<NotificationsConfigResponse | null>(
    null,
  );
  const [currentSubId, setCurrentSubId] = useState<string | null>(null);
  const [vapidMismatch, setVapidMismatch] = useState(false);
  const [needsReSync, setNeedsReSync] = useState(false);
  const [deviceLabel, setDeviceLabel] = useState(() =>
    inferDefaultDeviceLabel(),
  );
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmingRemove, setConfirmingRemove] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(fallbackEnabled);
  const fallbackEnabledRef = useRef(fallbackEnabled);
  fallbackEnabledRef.current = fallbackEnabled;
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<
    Record<string, PushTestResult>
  >({});
  const [caps, setCaps] = useState(() => detectNotificationCapabilities());

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  const swReadyRef = useRef<Promise<ServiceWorkerRegistration> | null>(null);
  const loadEpochRef = useRef(0);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onSyncCompleteRef = useRef(onSyncComplete);
  onSyncCompleteRef.current = onSyncComplete;
  const onAuthErrorRef = useRef(onAuthError);
  onAuthErrorRef.current = onAuthError;

  const refreshState = useCallback(async () => {
    const epoch = ++loadEpochRef.current;
    setLoading(true);
    setError(null);
    const nextCaps = detectNotificationCapabilities();
    setCaps(nextCaps);

    try {
      const cfg = await fetchNotificationsConfig();
      if (loadEpochRef.current !== epoch) {
        return;
      }
      setConfig(cfg);

      // Pre-warm Service Worker registration while modal is open so the
      // Enable click never loses iOS user activation waiting for SW install.
      let swReg: ServiceWorkerRegistration | null = null;
      if (
        nextCaps.isSecureContext &&
        nextCaps.supportsServiceWorker &&
        nextCaps.supportsPushManager &&
        !nextCaps.isIosNonStandalone
      ) {
        try {
          const regPromise = registerPodiumServiceWorker();
          swReadyRef.current = regPromise;
          swReg = await regPromise;
        } catch {
          swReadyRef.current = null;
        }
      }

      if (loadEpochRef.current !== epoch) {
        return;
      }

      let matchedSub: PushSubscriptionPublicView | null = null;
      let keyMismatch = false;
      let staleLocal = false;

      if (cfg.notificationsAllowed && swReg?.pushManager) {
        try {
          const localSub = await swReg.pushManager.getSubscription();
          if (localSub && loadEpochRef.current === epoch) {
            const subAppKey = getSubscriptionApplicationServerKeyB64(localSub);
            if (
              !cfg.vapidReady ||
              cfg.secretCorrupt ||
              (cfg.vapidPublicKey &&
                subAppKey &&
                subAppKey !== cfg.vapidPublicKey)
            ) {
              keyMismatch = true;
            }
            const lookup = await lookupPushSubscription(localSub.endpoint);
            if (loadEpochRef.current !== epoch) {
              return;
            }
            if (lookup.subscription) {
              matchedSub = lookup.subscription;
              setDeviceLabel(lookup.subscription.label);
              writeStoredPushSubscriptionId(lookup.subscription.id);
              writeLastSyncedEndpoint(localSub.endpoint);
            } else {
              const lastSynced = await readSharedLastSyncedEndpoint();
              if (loadEpochRef.current !== epoch) {
                return;
              }
              if (lastSynced && lastSynced !== localSub.endpoint) {
                staleLocal = true;
              } else {
                writeStoredPushSubscriptionId(null);
              }
            }
          }
        } catch {
          // Ignore lookup failures; user can still enable explicitly.
        }
      }

      if (loadEpochRef.current !== epoch) {
        return;
      }
      setCurrentSubId(matchedSub ? matchedSub.id : null);
      setVapidMismatch(keyMismatch);
      setNeedsReSync(staleLocal);
      onSyncCompleteRef.current({
        currentSub: matchedSub,
        vapidMismatch: keyMismatch,
        needsReSync: staleLocal,
        permission: nextCaps.permission,
      });
    } catch (err) {
      if (loadEpochRef.current !== epoch) {
        return;
      }
      if (isAuthOrOriginError(err)) {
        onAuthErrorRef.current(err);
      }
      setError(
        err instanceof Error
          ? err.message
          : "Failed to load notification settings",
      );
    } finally {
      if (loadEpochRef.current === epoch) {
        setLoading(false);
      }
    }
  }, []);

  // Accessibility: #root inert, initial focus, Tab trap, Escape close + focus restore.
  useEffect(() => {
    if (!open) {
      loadEpochRef.current += 1;
      setError(null);
      setNotice(null);
      setTestResults({});
      setBusyAction(null);
      setConfirmingRemove(null);
      setAdvancedOpen(fallbackEnabledRef.current);
      return;
    }

    setAdvancedOpen(fallbackEnabledRef.current);
    previouslyFocusedRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;

    const releaseInert = acquireAppRootInert();

    const focusTarget = closeButtonRef.current ?? dialogRef.current;
    focusTarget?.focus();

    void refreshState();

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
      ).filter((el) => {
        const closedDetails = el.closest("details:not([open])");
        if (!closedDetails) return true;
        return (
          el.closest("summary") ===
          closedDetails.querySelector(":scope > summary")
        );
      });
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
          "[data-notifications-trigger], [data-modal-focus-fallback]",
        );
        fallback?.focus();
      }
      previouslyFocusedRef.current = null;
    };
  }, [open, refreshState]);

  if (!open) {
    return null;
  }

  const subscriptions = config?.subscriptions ?? [];
  const currentSub = subscriptions.find((s) => s.id === currentSubId) ?? null;
  const currentOrigin =
    typeof window !== "undefined" ? window.location.origin : "";
  const canUseWebPush =
    caps.isSecureContext &&
    caps.supportsServiceWorker &&
    caps.supportsPushManager &&
    caps.supportsNotificationApi &&
    !caps.isIosNonStandalone;
  const pushHealthyAndActive = isPushSubscriptionHealthyAndActive(
    currentSub,
    vapidMismatch,
  );

  // Ordered gesture-safe click handler:
  // 1. Notification.requestPermission() FIRST (preserves iOS user activation)
  // 2. POST /vapid-key if needed
  // 3. Await active SW registration
  // 4. Unsubscribe mismatched applicationServerKey before pushManager.subscribe()
  // 5. POST /subscriptions + persist local ID & endpoint
  const handleEnablePush = async () => {
    setBusyAction("enable");
    setConfirmingRemove(null);
    setError(null);
    setNotice(null);
    try {
      // Step 1: Request permission immediately inside user tap.
      const permission =
        window.Notification.permission === "granted"
          ? "granted"
          : await window.Notification.requestPermission();
      const updatedCaps = detectNotificationCapabilities();
      setCaps({ ...updatedCaps, permission });
      if (permission !== "granted") {
        onSyncCompleteRef.current({
          currentSub,
          vapidMismatch,
          needsReSync,
          permission,
        });
        setError(
          formatPermissionRejectedMessage(
            permission,
            updatedCaps.isStandalone,
            false,
          ),
        );
        return;
      }

      // Step 2: Ensure VAPID public key.
      let vapidPublicKey = config?.vapidPublicKey ?? null;
      if (!vapidPublicKey) {
        const res = await ensureVapidKey();
        vapidPublicKey = res.vapidPublicKey;
      }

      // Step 3: Await active Service Worker.
      const swReg = await (swReadyRef.current ?? registerPodiumServiceWorker());

      // Step 4: Unsubscribe existing subscription if its applicationServerKey differs
      // (prevents W3C Push API InvalidStateError on VAPID reset).
      let browserSub = await swReg.pushManager.getSubscription();
      const lastSynced = await readSharedLastSyncedEndpoint();
      const previousEndpoint = lastSynced ?? browserSub?.endpoint ?? undefined;
      if (browserSub) {
        const existingKey = getSubscriptionApplicationServerKeyB64(browserSub);
        if (existingKey && existingKey !== vapidPublicKey) {
          await browserSub.unsubscribe().catch(() => undefined);
          browserSub = null;
        }
      }

      // Step 5: Subscribe with VAPID key.
      if (!browserSub) {
        browserSub = await swReg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: base64UrlToUint8Array(vapidPublicKey),
        });
      }

      const keys = extractPushSubscriptionKeys(browserSub);
      if (!keys) {
        throw new Error(
          "Browser did not return valid P-256 push encryption keys.",
        );
      }

      // Step 6: Save on Agent Maestro. Always pass first-enrollment defaults (`label` / `fallbackPrefs`)
      // for new devices; on the server, if `endpoint` or `previousEndpoint` matches an existing
      // subscription record, the server strictly preserves that device's saved label and
      // preferences (including Do Not Disturb / `muted`) unless modified via PATCH.
      const hasPreviousEndpoint = Boolean(
        previousEndpoint && previousEndpoint !== browserSub.endpoint,
      );
      const saved = await upsertPushSubscription({
        endpoint: browserSub.endpoint,
        ...(hasPreviousEndpoint ? { previousEndpoint } : {}),
        keys,
        ...(!currentSub
          ? {
              label: deviceLabel.trim() || inferDefaultDeviceLabel(),
              preferences: fallbackPrefs,
            }
          : {}),
      });

      writeStoredPushSubscriptionId(saved.id);
      writeLastSyncedEndpoint(browserSub.endpoint);
      setCurrentSubId(saved.id);
      setVapidMismatch(false);
      setNeedsReSync(false);
      setTestResults((prev) => {
        if (!(saved.id in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[saved.id];
        return next;
      });
      setNotice(
        "Push notifications enabled on this device. Send a test notification below to verify delivery (and keep Claude Away Mode active while locked).",
      );
      await refreshState();
    } catch (err) {
      if (isAuthOrOriginError(err)) {
        onAuthErrorRef.current(err);
      }
      setError(
        err instanceof Error
          ? err.message
          : "Failed to enable push notifications",
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleDisableCurrentDevice = async () => {
    if (!currentSub) {
      return;
    }
    setBusyAction(`delete:${currentSub.id}`);
    setConfirmingRemove(null);
    setError(null);
    setNotice(null);
    try {
      await deletePushSubscription(currentSub.id);
      try {
        const swReg = await swReadyRef.current;
        const localSub = await swReg?.pushManager?.getSubscription();
        await localSub?.unsubscribe();
      } catch {
        // Ignore browser-side unsubscribe errors after server removal.
      }
      writeStoredPushSubscriptionId(null);
      writeLastSyncedEndpoint(null);
      setCurrentSubId(null);
      setVapidMismatch(false);
      setNeedsReSync(false);
      setNotice("Push notifications disabled on this device.");
      await refreshState();
    } catch (err) {
      if (isAuthOrOriginError(err)) {
        onAuthErrorRef.current(err);
      }
      setError(
        err instanceof Error
          ? err.message
          : "Failed to disable push notifications",
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleTogglePref = async (
    sub: PushSubscriptionPublicView,
    key: keyof NotificationPreferences,
  ) => {
    if (key !== "muted" && sub.preferences.muted) {
      return;
    }
    setBusyAction(`pref:${sub.id}:${key}`);
    setConfirmingRemove(null);
    setError(null);
    try {
      const nextVal = !sub.preferences[key];
      const updated = await updatePushSubscription(sub.id, {
        preferences: { [key]: nextVal },
      });
      setConfig((prev) =>
        prev
          ? {
              ...prev,
              subscriptions: prev.subscriptions.map((item) =>
                item.id === updated.id ? updated : item,
              ),
            }
          : prev,
      );
      if (updated.id === currentSubId) {
        onSyncCompleteRef.current({
          currentSub: updated,
          vapidMismatch,
          needsReSync,
          permission: caps.permission,
        });
      }
    } catch (err) {
      if (isAuthOrOriginError(err)) {
        onAuthErrorRef.current(err);
      }
      setError(
        err instanceof Error ? err.message : "Failed to update preference",
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveLabel = async () => {
    if (!currentSub || busyAction !== null) {
      return;
    }
    const trimmed = deviceLabel.trim();
    if (!trimmed || trimmed === currentSub.label) {
      return;
    }
    setBusyAction("label");
    setConfirmingRemove(null);
    setError(null);
    try {
      const updated = await updatePushSubscription(currentSub.id, {
        label: trimmed,
      });
      setConfig((prev) =>
        prev
          ? {
              ...prev,
              subscriptions: prev.subscriptions.map((item) =>
                item.id === updated.id ? updated : item,
              ),
            }
          : prev,
      );
      if (updated.id === currentSubId) {
        onSyncCompleteRef.current({
          currentSub: updated,
          vapidMismatch,
          needsReSync,
          permission: caps.permission,
        });
      }
      setNotice("Device name updated.");
    } catch (err) {
      if (isAuthOrOriginError(err)) {
        onAuthErrorRef.current(err);
      }
      setError(err instanceof Error ? err.message : "Failed to rename device");
    } finally {
      setBusyAction(null);
    }
  };

  const handleTestSubscription = async (subId: string) => {
    setBusyAction(`test:${subId}`);
    setConfirmingRemove(null);
    setError(null);
    setNotice(null);
    try {
      const result = await testPushSubscription(subId);
      setTestResults((prev) => ({ ...prev, [subId]: result }));
      // Always refresh after a test push (success, removal, vapid_mismatch, or failure count bump)
      // so both the modal and App.tsx bell/fallback suppression reflect server delivery health.
      await refreshState();
    } catch (err) {
      if (isAuthOrOriginError(err)) {
        onAuthErrorRef.current(err);
      }
      setError(
        err instanceof Error ? err.message : "Failed to send test notification",
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteSubscription = async (subId: string) => {
    if (subId === currentSubId) {
      await handleDisableCurrentDevice();
      return;
    }
    setBusyAction(`delete:${subId}`);
    setError(null);
    try {
      await deletePushSubscription(subId);
      await refreshState();
    } catch (err) {
      if (isAuthOrOriginError(err)) {
        onAuthErrorRef.current(err);
      }
      setError(err instanceof Error ? err.message : "Failed to remove device");
    } finally {
      setBusyAction(null);
    }
  };

  const handleRevokeAll = async () => {
    setBusyAction("revoke-all");
    setConfirmingRemove(null);
    setError(null);
    setNotice(null);
    try {
      const res = await clearAllPushSubscriptions();
      try {
        const swReg = await swReadyRef.current;
        const localSub = await swReg?.pushManager?.getSubscription();
        await localSub?.unsubscribe();
      } catch {
        // Ignore browser-side cleanup failures.
      }
      writeStoredPushSubscriptionId(null);
      writeLastSyncedEndpoint(null);
      setCurrentSubId(null);
      setVapidMismatch(false);
      setNeedsReSync(false);
      setNotice(
        `Revoked ${res.deletedCount} enrolled device${res.deletedCount === 1 ? "" : "s"}.`,
      );
      await refreshState();
    } catch (err) {
      if (isAuthOrOriginError(err)) {
        onAuthErrorRef.current(err);
      }
      setError(
        err instanceof Error ? err.message : "Failed to revoke all devices",
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleFallback = async () => {
    setConfirmingRemove(null);
    if (!fallbackEnabled) {
      if (!caps.supportsNotificationApi) {
        setError("Browser Notification API is not supported on this device.");
        return;
      }
      const perm =
        window.Notification.permission === "granted"
          ? "granted"
          : await window.Notification.requestPermission();
      setCaps((prev) => ({ ...prev, permission: perm }));
      onSyncCompleteRef.current({
        currentSub,
        vapidMismatch,
        needsReSync,
        permission: perm,
      });
      if (perm !== "granted") {
        setError(
          formatPermissionRejectedMessage(perm, caps.isStandalone, true),
        );
        return;
      }
      onUpdateFallback(true, fallbackPrefs);
      setNotice("Foreground browser alerts enabled for open Podium tabs.");
    } else {
      onUpdateFallback(false, fallbackPrefs);
      setNotice("Foreground browser alerts disabled.");
    }
  };

  const handleToggleFallbackPref = (key: keyof NotificationPreferences) => {
    if (key !== "muted" && fallbackPrefs.muted) {
      return;
    }
    setConfirmingRemove(null);
    const nextPrefs: NotificationPreferences = {
      ...fallbackPrefs,
      [key]: !fallbackPrefs[key],
    };
    onUpdateFallback(fallbackEnabled, nextPrefs);
  };

  const modalContent = (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/55 p-3 backdrop-blur-xs sm:p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget && busyAction === null) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        data-testid="notifications-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="notifications-modal-title"
        tabIndex={-1}
        className="flex max-h-[calc(100dvh-1.5rem)] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xl outline-none sm:max-h-[calc(100dvh-2rem)] dark:border-slate-800 dark:bg-slate-900 dark:shadow-2xl dark:shadow-black/50 dark:ring-1 dark:ring-white/10"
      >
        <div className="flex shrink-0 items-center justify-between border-b border-slate-200/80 px-4 py-3 dark:border-slate-800">
          <div className="flex items-center gap-2">
            <Bell className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
            <h2
              id="notifications-modal-title"
              className="text-sm font-semibold text-slate-900 dark:text-slate-100"
            >
              Remote Notifications &amp; PWA
            </h2>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            disabled={busyAction !== null}
            onClick={onClose}
            aria-label="Close notifications settings"
            className="-mr-1.5 grid size-11 shrink-0 place-items-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4 text-xs text-slate-600 dark:text-slate-300">
          {loading && !config ? (
            <div className="flex items-center justify-center gap-2 py-8 text-slate-500">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>Loading notification settings...</span>
            </div>
          ) : config && !config.notificationsAllowed ? (
            <div
              data-testid="notifications-admin-key-required"
              className="rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-200"
            >
              <div className="flex items-start gap-2.5">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
                <div className="space-y-1.5">
                  <p className="font-semibold">
                    Admin API Key required over remote tunnels
                  </p>
                  <p className="leading-relaxed">
                    Run{" "}
                    <code className="rounded bg-amber-100 px-1 py-0.5 font-mono text-[11px] dark:bg-amber-900/60">
                      Agent Maestro: Set Admin API Key
                    </code>{" "}
                    in VS Code before enrolling push devices over a Dev Tunnel
                    or LAN.
                  </p>
                </div>
              </div>
            </div>
          ) : (
            <>
              {error && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-red-800 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-200"
                >
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{error}</span>
                </div>
              )}

              {notice && (
                <div
                  role="status"
                  className="flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/50 dark:text-emerald-200"
                >
                  <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{notice}</span>
                </div>
              )}

              {config?.secretLocked && (
                <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-200">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>
                    VS Code SecretStorage is locked. Unlock keychain access in
                    VS Code to enable or send Web Push notifications.
                  </span>
                </div>
              )}

              {config?.secretCorrupt && (
                <div className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-red-800 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-200">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>
                    Stored VAPID keypair is corrupt. Run{" "}
                    <code className="font-mono">
                      Agent Maestro: Clear Podium Push Subscriptions
                    </code>{" "}
                    and choose &ldquo;Clear &amp; Reset VAPID Key&rdquo; to
                    recover.
                  </span>
                </div>
              )}

              {config && !config.authRequired && (
                <div className="flex items-start gap-2 rounded-xl border border-amber-200/80 bg-amber-50/70 px-3 py-2 text-[11px] text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-200">
                  <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>
                    No Admin API Key is configured. Fine for localhost testing —
                    set an Admin API Key in VS Code before exposing Podium over
                    a Dev Tunnel.
                  </span>
                </div>
              )}

              {/* This Device Card */}
              <section className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/80 p-3.5 dark:border-slate-800 dark:bg-slate-950/60">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Smartphone className="h-4 w-4 text-slate-500 dark:text-slate-400" />
                    <span className="font-semibold text-slate-900 dark:text-slate-100">
                      This Device (Web Push)
                    </span>
                  </div>
                  {currentSub ? (
                    currentSub.reauthRequired ||
                    vapidMismatch ||
                    currentSub.consecutiveFailures >= 5 ||
                    (!currentSub.preferences.muted &&
                      currentSub.watcherEligible === false) ? (
                      <span className="rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:border-amber-800/70 dark:bg-amber-950/60 dark:text-amber-300">
                        Re-enable required
                      </span>
                    ) : currentSub.preferences.muted ? (
                      <span className="rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                        Muted
                      </span>
                    ) : (
                      <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:border-emerald-800/70 dark:bg-emerald-950/60 dark:text-emerald-300">
                        Enabled
                      </span>
                    )
                  ) : (
                    <span className="rounded-full border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400">
                      Off
                    </span>
                  )}
                </div>

                {caps.isIosNonStandalone ? (
                  <div
                    data-testid="ios-standalone-guide"
                    className="space-y-1.5 rounded-lg border border-indigo-200/80 bg-indigo-50/70 p-2.5 text-[11.5px] leading-relaxed text-indigo-950 dark:border-indigo-900/60 dark:bg-indigo-950/40 dark:text-indigo-200"
                  >
                    <p className="font-semibold">
                      Install Podium on your Home Screen to enable iOS push
                      alerts:
                    </p>
                    <ol className="list-decimal space-y-0.5 pl-4">
                      <li>
                        Tap Safari&apos;s <strong>Share</strong> button, then{" "}
                        <strong>Add to Home Screen</strong>.
                      </li>
                      <li>
                        Open <strong>Podium</strong> from your Home Screen icon.
                      </li>
                      <li>
                        Sign in once inside the Home Screen app (iOS standalone
                        apps use a separate cookie jar from Safari), then enable
                        notifications here.
                      </li>
                    </ol>
                  </div>
                ) : !caps.isSecureContext ? (
                  <p className="text-[11.5px] text-amber-800 dark:text-amber-300">
                    Web Push requires HTTPS (such as a VS Code Dev Tunnel) or{" "}
                    <code className="font-mono">localhost</code>.
                  </p>
                ) : !canUseWebPush ? (
                  <p className="text-[11.5px] text-slate-500 dark:text-slate-400">
                    This browser does not support standard Service Worker Web
                    Push.
                  </p>
                ) : (
                  <>
                    {(currentSub?.reauthRequired ||
                      vapidMismatch ||
                      needsReSync ||
                      (currentSub && currentSub.consecutiveFailures >= 5) ||
                      (currentSub &&
                        !currentSub.preferences.muted &&
                        currentSub.watcherEligible === false)) && (
                      <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11.5px] text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/60 dark:text-amber-200">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>
                          {currentSub?.reauthRequired
                            ? "Paused after an Admin API Key change. Click Re-enable to resume alerts on this device."
                            : vapidMismatch ||
                                currentSub?.lastErrorCode === "vapid_mismatch"
                              ? "Server push key changed or rejected by push gateway. Click Re-enable to refresh this browser's subscription."
                              : currentSub?.lastErrorCode === "missing_secret"
                                ? "Push encryption keys are missing from VS Code SecretStorage. Click Re-enable to re-register this device."
                                : currentSub &&
                                    currentSub.consecutiveFailures >= 5
                                  ? "Background delivery paused after repeated push gateway failures. Click Re-enable to refresh this device."
                                  : currentSub &&
                                      !currentSub.preferences.muted &&
                                      currentSub.watcherEligible === false
                                    ? "Background delivery is currently inactive (expired or server key unavailable). Click Re-enable to resume."
                                    : "Browser push token rotated while signed out. Click Re-enable to re-sync."}
                        </span>
                      </div>
                    )}

                    <div className="flex flex-wrap items-end gap-2">
                      <label className="flex min-w-0 basis-full flex-col gap-1 text-xs font-medium text-slate-700 sm:flex-1 dark:text-slate-200">
                        Device name
                        <input
                          type="text"
                          value={deviceLabel}
                          disabled={busyAction !== null}
                          onChange={(e) => setDeviceLabel(e.target.value)}
                          onBlur={(e) => {
                            const nextFocus =
                              e.relatedTarget as HTMLElement | null;
                            if (
                              nextFocus?.closest(
                                '[data-testid="disable-push-button"], [data-testid="revoke-all-push-button"], [aria-label="Close notifications settings"]',
                              )
                            ) {
                              return;
                            }
                            void handleSaveLabel();
                          }}
                          maxLength={60}
                          aria-label="Device name"
                          placeholder="Device name (e.g. iPhone Safari)"
                          className="min-w-0 w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-sm font-normal text-slate-900 outline-none placeholder:text-slate-600 focus:border-indigo-500 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:placeholder:text-slate-400"
                        />
                      </label>

                      {!currentSub ||
                      currentSub.reauthRequired ||
                      vapidMismatch ||
                      needsReSync ||
                      currentSub.consecutiveFailures >= 5 ||
                      (!currentSub.preferences.muted &&
                        currentSub.watcherEligible === false) ? (
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            data-testid="enable-push-button"
                            disabled={
                              busyAction !== null ||
                              Boolean(config?.secretLocked) ||
                              Boolean(config?.secretCorrupt)
                            }
                            onClick={() => void handleEnablePush()}
                            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-700 disabled:opacity-50 dark:bg-indigo-500 dark:hover:bg-indigo-400"
                          >
                            {busyAction === "enable" ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <BellRing className="h-3.5 w-3.5" />
                            )}
                            <span>
                              {currentSub || vapidMismatch || needsReSync
                                ? "Re-enable Push"
                                : "Enable Push Notifications"}
                            </span>
                          </button>
                          {currentSub &&
                            !currentSub.reauthRequired &&
                            !vapidMismatch &&
                            !needsReSync && (
                              <button
                                type="button"
                                data-testid="send-test-push-button"
                                disabled={
                                  busyAction !== null ||
                                  Boolean(config?.secretLocked) ||
                                  Boolean(config?.secretCorrupt)
                                }
                                onClick={() =>
                                  void handleTestSubscription(currentSub.id)
                                }
                                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                              >
                                {busyAction === `test:${currentSub.id}` ? (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                ) : (
                                  <Send className="h-3.5 w-3.5" />
                                )}
                                <span>Send test</span>
                              </button>
                            )}
                        </div>
                      ) : (
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            data-testid="send-test-push-button"
                            disabled={busyAction !== null}
                            onClick={() =>
                              void handleTestSubscription(currentSub.id)
                            }
                            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                          >
                            {busyAction === `test:${currentSub.id}` ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Send className="h-3.5 w-3.5" />
                            )}
                            <span>Send test</span>
                          </button>
                          <button
                            type="button"
                            data-testid="disable-push-button"
                            disabled={busyAction !== null}
                            onClick={() => void handleDisableCurrentDevice()}
                            className="inline-flex items-center gap-1 rounded-lg border border-red-200 bg-white px-2.5 py-1.5 text-xs font-medium text-red-700 transition hover:bg-red-50 disabled:opacity-50 dark:border-red-900/60 dark:bg-slate-900 dark:text-red-300 dark:hover:bg-red-950/40"
                          >
                            Disable
                          </button>
                        </div>
                      )}
                    </div>

                    {currentSub && testResults[currentSub.id] && (
                      <div
                        data-testid="test-push-result"
                        className={`rounded-lg border px-2.5 py-1.5 text-[11px] ${
                          testResults[currentSub.id]!.ok
                            ? "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/50 dark:text-emerald-200"
                            : "border-red-200 bg-red-50 text-red-800 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-200"
                        }`}
                      >
                        {testResults[currentSub.id]!.ok
                          ? `Test notification accepted by push gateway (${(testResults[currentSub.id] as { ok: true; latencyMs: number }).latencyMs}ms).`
                          : (
                              testResults[currentSub.id] as {
                                ok: false;
                                message: string;
                              }
                            ).message}
                      </div>
                    )}

                    {currentSub && (
                      <div className="border-t border-slate-200/80 pt-2.5 dark:border-slate-800">
                        <NotificationPreferenceControls
                          preferences={currentSub.preferences}
                          disabled={busyAction !== null}
                          testIdPrefix="pref"
                          pausedHintTestId="push-muted-paused-hint"
                          pausedHintId="push-muted-paused-hint"
                          surfaceClass="border-slate-200/80 bg-white dark:border-slate-800 dark:bg-slate-900"
                          headerLabel="Alert triggers for this device"
                          onToggle={(key) =>
                            void handleTogglePref(currentSub, key)
                          }
                        />
                      </div>
                    )}
                  </>
                )}
              </section>

              {/* Advanced fallback & privacy details */}
              <details
                open={advancedOpen}
                onToggle={(e) => setAdvancedOpen(e.currentTarget.open)}
                className="group rounded-xl border border-slate-200/90 bg-slate-50/80 dark:border-slate-800 dark:bg-slate-950/50"
              >
                <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3.5 py-2.5 text-xs font-medium text-slate-700 select-none hover:text-slate-950 dark:text-slate-300 dark:hover:text-white [&::-webkit-details-marker]:hidden">
                  <span>Advanced &amp; privacy details</span>
                  <span className="text-[11px] font-normal text-slate-500 dark:text-slate-400">
                    {fallbackEnabled
                      ? "Browser fallback on"
                      : "Lock-screen privacy · browser fallback"}
                  </span>
                </summary>
                <div className="space-y-3 border-t border-slate-200/80 px-3.5 py-3 dark:border-slate-800">
                  {caps.supportsNotificationApi && (
                    <section className="space-y-2.5 rounded-xl border border-slate-200/90 bg-white p-3 dark:border-slate-800 dark:bg-slate-900/70">
                      <div className="flex items-center justify-between gap-2">
                        <div>
                          <div className="font-semibold text-slate-900 dark:text-slate-100">
                            Foreground Browser Fallback
                          </div>
                          <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                            Uses browser notifications while a Podium tab is
                            open if push delivery is unavailable. Suppressed
                            while Web Push is healthy.
                          </p>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={fallbackEnabled}
                          data-testid="fallback-notifications-toggle"
                          onClick={() => void handleToggleFallback()}
                          className={`inline-flex shrink-0 items-center rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                            fallbackEnabled
                              ? "border-indigo-300 bg-indigo-50 text-indigo-700 dark:border-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300"
                              : "border-slate-200 bg-slate-50 text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                          }`}
                        >
                          {fallbackEnabled ? "On" : "Off"}
                        </button>
                      </div>

                      {fallbackEnabled && pushHealthyAndActive && (
                        <p className="text-xs text-slate-500 dark:text-slate-400">
                          Standby: Web Push is active on this device so
                          duplicate foreground popups are suppressed.
                        </p>
                      )}

                      {fallbackEnabled && !currentSub && (
                        <NotificationPreferenceControls
                          preferences={fallbackPrefs}
                          disabled={false}
                          testIdPrefix="fallback-pref"
                          pausedHintTestId="fallback-muted-paused-hint"
                          pausedHintId="fallback-muted-paused-hint"
                          surfaceClass="border-slate-200/80 bg-slate-50 dark:border-slate-800 dark:bg-slate-950/60"
                          headerLabel="Alert triggers for this tab"
                          onToggle={handleToggleFallbackPref}
                        />
                      )}
                    </section>
                  )}

                  <div className="text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                    <strong className="text-slate-800 dark:text-slate-200">
                      Lock-screen privacy &amp; background relay:
                    </strong>{" "}
                    Notifications show only the agent and status (never shell
                    commands, paths, or prompts). While any device is subscribed
                    and unmuted, this host stays connected to enabled remote
                    endpoints to push alerts; when all devices are removed or
                    muted, background watchers stop automatically.
                  </div>
                </div>
              </details>

              {/* Enrolled Devices List */}
              <section className="space-y-2">
                <div className="flex items-center justify-between">
                  <h3 className="font-semibold text-slate-900 dark:text-slate-100">
                    Enrolled Devices ({subscriptions.length})
                  </h3>
                  {subscriptions.length > 0 &&
                    (confirmingRemove === "all" ? (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          data-testid="confirm-revoke-all-push-button"
                          disabled={busyAction !== null}
                          onClick={() => void handleRevokeAll()}
                          className="min-h-10 rounded-lg bg-red-600 px-2.5 py-1 text-xs font-medium text-white transition hover:bg-red-700 disabled:opacity-50 sm:min-h-0"
                        >
                          Confirm revoke all
                        </button>
                        <button
                          type="button"
                          disabled={busyAction !== null}
                          onClick={() => setConfirmingRemove(null)}
                          className="min-h-10 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-50 sm:min-h-0 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        data-testid="revoke-all-push-button"
                        disabled={busyAction !== null}
                        onClick={() => setConfirmingRemove("all")}
                        className="text-xs font-medium text-red-600 transition hover:underline disabled:opacity-50 dark:text-red-400"
                      >
                        Revoke all devices
                      </button>
                    ))}
                </div>

                {subscriptions.length === 0 ? (
                  <p className="rounded-xl border border-dashed border-slate-200 px-3 py-4 text-center text-[11.5px] text-slate-500 dark:border-slate-800 dark:text-slate-400">
                    No push devices enrolled on this host (zero background
                    watchers when Podium is closed).
                  </p>
                ) : (
                  <ul className="space-y-2">
                    {subscriptions.map((sub) => {
                      const isThisDevice = sub.id === currentSubId;
                      const originMismatch = Boolean(
                        sub.registeredOrigin &&
                        currentOrigin &&
                        sub.registeredOrigin !== currentOrigin,
                      );
                      const testRes = testResults[sub.id];
                      return (
                        <li
                          key={sub.id}
                          data-testid={`push-device-row-${sub.id}`}
                          className="rounded-xl border border-slate-200 bg-white p-2.5 dark:border-slate-800 dark:bg-slate-900/70"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="truncate font-medium text-slate-900 dark:text-slate-100">
                                  {sub.label}
                                </span>
                                {isThisDevice && (
                                  <span className="rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300">
                                    This device
                                  </span>
                                )}
                                {sub.preferences.muted && (
                                  <span className="inline-flex items-center gap-0.5 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                                    <BellOff className="h-2.5 w-2.5" />
                                    Muted
                                  </span>
                                )}
                                {sub.reauthRequired && (
                                  <span className="rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
                                    Re-auth required
                                  </span>
                                )}
                                {originMismatch && (
                                  <span
                                    data-testid="origin-mismatch-badge"
                                    title={`Registered at ${sub.registeredOrigin}`}
                                    className="rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-950/60 dark:text-amber-300"
                                  >
                                    Different URL
                                  </span>
                                )}
                              </div>
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-slate-500 dark:text-slate-400">
                                <span className="font-mono">
                                  {sub.endpointHost}
                                </span>
                                {sub.lastAcceptedAt ? (
                                  <span>
                                    Verified{" "}
                                    {formatShortTime(sub.lastAcceptedAt)}
                                  </span>
                                ) : (
                                  <span>Not yet tested</span>
                                )}
                                {sub.lastErrorCode && (
                                  <span className="text-red-600 dark:text-red-400">
                                    Error: {sub.lastErrorCode}
                                  </span>
                                )}
                              </div>
                            </div>

                            <div className="flex shrink-0 items-center gap-1">
                              {confirmingRemove === sub.id ? (
                                <>
                                  <button
                                    type="button"
                                    disabled={busyAction !== null}
                                    onClick={() => {
                                      setConfirmingRemove(null);
                                      void handleDeleteSubscription(sub.id);
                                    }}
                                    className="min-h-10 rounded-lg bg-red-600 px-2 py-1 text-xs font-medium text-white transition hover:bg-red-700 disabled:opacity-50 sm:min-h-0"
                                  >
                                    Remove
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busyAction !== null}
                                    onClick={() => setConfirmingRemove(null)}
                                    className="min-h-10 rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-50 sm:min-h-0 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                                  >
                                    Cancel
                                  </button>
                                </>
                              ) : (
                                <>
                                  {!isThisDevice && !sub.reauthRequired && (
                                    <button
                                      type="button"
                                      disabled={busyAction !== null}
                                      onClick={() =>
                                        void handleTestSubscription(sub.id)
                                      }
                                      title="Send test notification"
                                      aria-label={`Send test notification to ${sub.label}`}
                                      className="grid size-9 place-items-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                                    >
                                      {busyAction === `test:${sub.id}` ? (
                                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                      ) : (
                                        <Send className="h-3.5 w-3.5" />
                                      )}
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    disabled={busyAction !== null}
                                    onClick={() => setConfirmingRemove(sub.id)}
                                    title="Remove device"
                                    aria-label={`Remove ${sub.label}`}
                                    className="grid size-9 place-items-center rounded-lg text-slate-500 transition hover:bg-red-50 hover:text-red-600 disabled:opacity-50 dark:text-slate-400 dark:hover:bg-red-950/50 dark:hover:text-red-400"
                                  >
                                    <Trash2 className="h-3.5 w-3.5" />
                                  </button>
                                </>
                              )}
                            </div>
                          </div>

                          {!isThisDevice && testRes && (
                            <div
                              className={`mt-1.5 rounded-md px-2 py-1 text-[10.5px] ${
                                testRes.ok
                                  ? "bg-emerald-50 text-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-200"
                                  : "bg-red-50 text-red-800 dark:bg-red-950/50 dark:text-red-200"
                              }`}
                            >
                              {testRes.ok
                                ? `Accepted by gateway (${testRes.latencyMs}ms)`
                                : testRes.message}
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );

  return createPortal(modalContent, document.body);
}
