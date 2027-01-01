import { useSyncExternalStore } from "react";

const ELAPSED_TICK_INTERVAL_MS = 15_000;

let currentNow = Date.now();
let timerId: number | undefined;
let visibilityBound = false;
const listeners = new Set<() => void>();

function notifyListeners() {
  currentNow = Date.now();
  for (const listener of listeners) {
    listener();
  }
}

function startInterval() {
  if (timerId !== undefined || typeof window === "undefined") {
    return;
  }
  if (
    typeof document !== "undefined" &&
    document.visibilityState === "hidden"
  ) {
    return;
  }
  timerId = window.setInterval(notifyListeners, ELAPSED_TICK_INTERVAL_MS);
}

function stopInterval() {
  if (timerId !== undefined && typeof window !== "undefined") {
    window.clearInterval(timerId);
    timerId = undefined;
  }
}

function handleVisibilityChange() {
  if (typeof document === "undefined") {
    return;
  }
  if (document.visibilityState === "hidden") {
    stopInterval();
    return;
  }
  if (listeners.size > 0) {
    notifyListeners();
    startInterval();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    currentNow = Date.now();
    if (!visibilityBound && typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
      visibilityBound = true;
    }
    startInterval();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      stopInterval();
      if (visibilityBound && typeof document !== "undefined") {
        document.removeEventListener(
          "visibilitychange",
          handleVisibilityChange,
        );
        visibilityBound = false;
      }
    }
  };
}

function noopSubscribe(): () => void {
  return () => undefined;
}

function getSnapshot(): number {
  return currentNow;
}

/**
 * Shared low-frequency (15s) elapsed-time clock for live running tasks.
 * Pauses automatically while the tab is hidden, refreshes immediately when
 * returning to visible, and tears down its interval when no consumers subscribe.
 */
export function useElapsedNow(enabled: boolean): number {
  return useSyncExternalStore(
    enabled ? subscribe : noopSubscribe,
    getSnapshot,
    getSnapshot,
  );
}

/**
 * Formats an elapsed duration in milliseconds for live or finished tasks.
 * - Live (`live: true`): `<1m`, `2m`, `1h 5m` (matches 15s cadence, avoids per-second churn)
 * - Finished (`live: false`): `<1s`, `12s`, `2m 15s`, `1h 5m`
 */
export function formatElapsedDuration(
  ms: number,
  options?: { live?: boolean },
): string {
  const safeMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  const totalSeconds = Math.floor(safeMs / 1000);
  const totalMinutes = Math.floor(totalSeconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  const seconds = totalSeconds % 60;

  if (options?.live) {
    if (hours > 0) {
      return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
    }
    if (totalMinutes > 0) {
      return `${totalMinutes}m`;
    }
    return "<1m";
  }

  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  if (totalMinutes > 0) {
    return seconds > 0 ? `${totalMinutes}m ${seconds}s` : `${totalMinutes}m`;
  }
  if (totalSeconds > 0) {
    return `${totalSeconds}s`;
  }
  return "<1s";
}

export function formatCompactTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) {
    return "0";
  }
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${m >= 10 ? Math.round(m) : m.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (tokens >= 1_000) {
    const k = tokens / 1_000;
    return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(Math.floor(tokens));
}

export function __getElapsedTickerSubscriberCountForTests(): number {
  return listeners.size;
}
