import { isProgrammaticSource } from "../agentMeta";
import {
  type AgentId,
  type NotificationPreferences,
  type PushSubscriptionPublicView,
  type UnifiedSession,
  isConfirmedSubagentSession,
} from "../types";

export function isNotificationExcludedSession(
  session: Pick<UnifiedSession, "lineage" | "source"> | undefined,
): boolean {
  if (!session) {
    return false;
  }
  return (
    isConfirmedSubagentSession(session) || isProgrammaticSource(session.source)
  );
}

export const PUSH_SUBSCRIPTION_ID_KEY = "podium.pushSubscriptionId";
export const PUSH_LAST_SYNCED_ENDPOINT_KEY = "podium.pushLastSyncedEndpoint";
export const BROWSER_FALLBACK_ENABLED_KEY =
  "podium.browserFallbackNotifications";
export const BROWSER_FALLBACK_PREFS_KEY = "podium.browserFallbackPrefs";

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  approval: true,
  error: true,
  turnComplete: true,
  muted: false,
};

// Must stay aligned with `src/agents/drivers/pathSafety.ts` and `web/public/sw.js`.
const SAFE_AGENT_IDS = new Set<string>([
  "codex",
  "claude",
  "copilot",
  "antigravity",
]);
const SAFE_ENDPOINT_ID_PATTERN = /^[a-z0-9]{8,16}$/;
const SAFE_NATIVE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const LAST_SYNCED_CACHE = "podium-push-sync-v1";
const LAST_SYNCED_CACHE_KEY = "/podium/__push_last_synced__";
const WATCHER_KEEPALIVE_FRESHNESS_MS = 30 * 24 * 60 * 60 * 1000;

export type NotificationBellStatus = "off" | "active" | "muted" | "attention";

export type PodiumAlertKind =
  "approval" | "question" | "error" | "turn_complete";

const AGENT_LOCKSCREEN_LABELS: Record<AgentId, string> = {
  codex: "Codex",
  claude: "Claude Code",
  copilot: "Copilot",
  antigravity: "Antigravity",
};

const EVENT_LOCKSCREEN_LABELS: Record<PodiumAlertKind, string> = {
  approval: "Approval needed",
  question: "Input needed",
  error: "Run error",
  turn_complete: "Reply finished",
};

export function extractAgentIdFromSessionId(
  raw: string | undefined,
): AgentId | null {
  if (!raw) {
    return null;
  }
  let inner = raw;
  if (raw.startsWith("ep:")) {
    const secondColon = raw.indexOf(":", 3);
    if (secondColon === -1) {
      return null;
    }
    inner = raw.slice(secondColon + 1);
  }
  const sep = inner.indexOf(":");
  if (sep <= 0) {
    return null;
  }
  const candidate = inner.slice(0, sep);
  return SAFE_AGENT_IDS.has(candidate) ? (candidate as AgentId) : null;
}

/**
 * Client-side mirror of backend `isSafePodiumSessionId` validating both local
 * (`<agentId>:<nativeId>`) and 1-hop federated (`ep:<endpointId>:<agentId>:<nativeId>`)
 * IDs before navigating on Service Worker messages.
 */
export function isSafePodiumSessionId(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 260) {
    return false;
  }
  let inner = raw;
  if (raw.startsWith("ep:")) {
    const secondColon = raw.indexOf(":", 3);
    if (secondColon === -1) {
      return false;
    }
    const endpointId = raw.slice(3, secondColon);
    const remoteSessionId = raw.slice(secondColon + 1);
    if (
      !SAFE_ENDPOINT_ID_PATTERN.test(endpointId) ||
      remoteSessionId.startsWith("ep:")
    ) {
      return false;
    }
    inner = remoteSessionId;
  }
  const sep = inner.indexOf(":");
  if (sep <= 0 || sep === inner.length - 1) {
    return false;
  }
  const agentId = inner.slice(0, sep);
  const nativeId = inner.slice(sep + 1);
  return (
    SAFE_AGENT_IDS.has(agentId) &&
    SAFE_NATIVE_ID_PATTERN.test(nativeId) &&
    !nativeId.includes("..") &&
    nativeId !== "."
  );
}

/**
 * Synchronous SHA-256 over UTF-8 bytes so client fallback notification tags match
 * the backend's `createHash("sha256").update(sessionId, "utf8").digest("hex").slice(0, 16)`
 * byte-for-byte without requiring async `crypto.subtle` inside click/event paths.
 */
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Hex16(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^
        ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^
        (w[i - 15]! >>> 3);
      const s1 =
        ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^
        ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^
        (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 =
        ((e >>> 6) | (e << 26)) ^
        ((e >>> 11) | (e << 21)) ^
        ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 =
        ((a >>> 2) | (a << 30)) ^
        ((a >>> 13) | (a << 19)) ^
        ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return `${h0.toString(16).padStart(8, "0")}${h1.toString(16).padStart(8, "0")}`;
}

/** Deterministic SHA-256 16-hex redacted OS notification tag matching backend `computeNotificationTag`. */
export function computeRedactedNotificationTag(
  kind: PodiumAlertKind | "test",
  sessionId?: string,
): string {
  if (!sessionId) {
    return `podium-${kind}`;
  }
  return `podium-${kind}-${sha256Hex16(sessionId)}`;
}

export function buildRedactedNotificationContent(
  agentId: AgentId,
  kind: PodiumAlertKind,
  isRemote: boolean,
): { title: string; body: string } {
  const agentLabel = AGENT_LOCKSCREEN_LABELS[agentId] ?? "Agent";
  const eventLabel = EVENT_LOCKSCREEN_LABELS[kind];
  return {
    title: isRemote
      ? `Remote · ${agentLabel} · ${eventLabel}`
      : `${agentLabel} · ${eventLabel}`,
    body: "Tap to review in Podium.",
  };
}

export function base64UrlToUint8Array(
  base64Url: string,
): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64Url.length % 4)) % 4);
  const base64 = (base64Url + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = window.atob(base64);
  const buffer = new ArrayBuffer(raw.length);
  const out = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i += 1) {
    out[i] = raw.charCodeAt(i);
  }
  return out;
}

export function arrayBufferToBase64Url(buffer: ArrayBuffer | null): string {
  if (!buffer) {
    return "";
  }
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return window
    .btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function extractPushSubscriptionKeys(sub: PushSubscription): {
  p256dh: string;
  auth: string;
} | null {
  const p256dh = arrayBufferToBase64Url(sub.getKey("p256dh"));
  const auth = arrayBufferToBase64Url(sub.getKey("auth"));
  if (!p256dh || !auth) {
    return null;
  }
  return { p256dh, auth };
}

export function getSubscriptionApplicationServerKeyB64(
  sub: PushSubscription,
): string | null {
  const raw = sub.options?.applicationServerKey;
  if (!raw) {
    return null;
  }
  return arrayBufferToBase64Url(raw);
}

export interface BrowserNotificationCapabilities {
  isSecureContext: boolean;
  supportsServiceWorker: boolean;
  supportsPushManager: boolean;
  supportsNotificationApi: boolean;
  isIos: boolean;
  isStandalone: boolean;
  isIosNonStandalone: boolean;
  permission: NotificationPermission | "unsupported";
}

export function detectNotificationCapabilities(): BrowserNotificationCapabilities {
  const isSecureContext =
    typeof window !== "undefined" ? Boolean(window.isSecureContext) : false;
  const supportsServiceWorker =
    typeof navigator !== "undefined" && "serviceWorker" in navigator;
  const supportsPushManager =
    typeof window !== "undefined" && "PushManager" in window;
  const supportsNotificationApi =
    typeof window !== "undefined" && "Notification" in window;

  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const isIos =
    /iPad|iPhone|iPod/i.test(ua) ||
    (typeof navigator !== "undefined" &&
      navigator.platform === "MacIntel" &&
      navigator.maxTouchPoints > 1);
  const navWithStandalone =
    typeof navigator !== "undefined"
      ? (navigator as Navigator & { standalone?: boolean })
      : undefined;
  const isStandalone = Boolean(
    navWithStandalone?.standalone === true ||
    (typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(display-mode: standalone)").matches),
  );
  const permission: NotificationPermission | "unsupported" =
    supportsNotificationApi ? window.Notification.permission : "unsupported";

  return {
    isSecureContext,
    supportsServiceWorker,
    supportsPushManager,
    supportsNotificationApi,
    isIos,
    isStandalone,
    isIosNonStandalone: isIos && !isStandalone,
    permission,
  };
}

export function inferDefaultDeviceLabel(): string {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  let browser = "Browser";
  if (/Edg\//i.test(ua)) {
    browser = "Edge";
  } else if (/Firefox\//i.test(ua)) {
    browser = "Firefox";
  } else if (/Chrome\//i.test(ua) || /CriOS\//i.test(ua)) {
    browser = "Chrome";
  } else if (/Safari\//i.test(ua)) {
    browser = "Safari";
  }

  let os = "";
  if (/iPhone/i.test(ua)) {
    os = "iPhone";
  } else if (/iPad/i.test(ua)) {
    os = "iPad";
  } else if (/Android/i.test(ua)) {
    os = "Android";
  } else if (/Mac OS X|Macintosh/i.test(ua)) {
    os = "macOS";
  } else if (/Windows/i.test(ua)) {
    os = "Windows";
  } else if (/Linux/i.test(ua)) {
    os = "Linux";
  }

  return os ? `${browser} on ${os}` : browser;
}

export function readStoredPushSubscriptionId(): string | null {
  try {
    return window.localStorage.getItem(PUSH_SUBSCRIPTION_ID_KEY);
  } catch {
    return null;
  }
}

export function writeStoredPushSubscriptionId(id: string | null): void {
  try {
    if (id) {
      window.localStorage.setItem(PUSH_SUBSCRIPTION_ID_KEY, id);
    } else {
      window.localStorage.removeItem(PUSH_SUBSCRIPTION_ID_KEY);
    }
  } catch {
    // Ignore private-browsing storage errors.
  }
}

export function readLastSyncedEndpoint(): string | null {
  try {
    return window.localStorage.getItem(PUSH_LAST_SYNCED_ENDPOINT_KEY);
  } catch {
    return null;
  }
}

export function writeLastSyncedEndpoint(endpoint: string | null): void {
  try {
    if (endpoint) {
      window.localStorage.setItem(PUSH_LAST_SYNCED_ENDPOINT_KEY, endpoint);
    } else {
      window.localStorage.removeItem(PUSH_LAST_SYNCED_ENDPOINT_KEY);
    }
  } catch {
    // Ignore private-browsing storage errors.
  }
  if (typeof caches !== "undefined") {
    void caches
      .open(LAST_SYNCED_CACHE)
      .then(async (cache) => {
        if (endpoint) {
          await cache.put(
            LAST_SYNCED_CACHE_KEY,
            new Response(JSON.stringify({ endpoint }), {
              headers: { "Content-Type": "application/json" },
            }),
          );
        } else {
          await cache.delete(LAST_SYNCED_CACHE_KEY);
        }
      })
      .catch(() => undefined);
  }
}

/**
 * Reads the most recently server-acknowledged push endpoint across both the
 * SW-shared Cache Storage slot (updated by `sw.js` `pushsubscriptionchange`)
 * and `localStorage`, preventing stranded consecutive renewals.
 */
export async function readSharedLastSyncedEndpoint(): Promise<string | null> {
  if (typeof caches !== "undefined") {
    try {
      const cache = await caches.open(LAST_SYNCED_CACHE);
      const res = await cache.match(LAST_SYNCED_CACHE_KEY);
      if (res) {
        const data = (await res.json()) as { endpoint?: unknown };
        if (typeof data?.endpoint === "string" && data.endpoint.length > 0) {
          try {
            window.localStorage.setItem(
              PUSH_LAST_SYNCED_ENDPOINT_KEY,
              data.endpoint,
            );
          } catch {
            // Ignore localStorage sync errors.
          }
          return data.endpoint;
        }
      }
    } catch {
      // Fall back to localStorage below.
    }
  }
  return readLastSyncedEndpoint();
}

export function readBrowserFallbackEnabled(): boolean {
  try {
    return window.localStorage.getItem(BROWSER_FALLBACK_ENABLED_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeBrowserFallbackEnabled(enabled: boolean): void {
  try {
    if (enabled) {
      window.localStorage.setItem(BROWSER_FALLBACK_ENABLED_KEY, "1");
    } else {
      window.localStorage.removeItem(BROWSER_FALLBACK_ENABLED_KEY);
    }
  } catch {
    // Ignore storage errors.
  }
}

export function readBrowserFallbackPrefs(): NotificationPreferences {
  try {
    const raw = window.localStorage.getItem(BROWSER_FALLBACK_PREFS_KEY);
    if (!raw) {
      return { ...DEFAULT_NOTIFICATION_PREFERENCES };
    }
    const parsed = JSON.parse(raw) as Partial<NotificationPreferences>;
    return {
      // Approvals/questions and session errors are always active when unmuted;
      // normalize legacy stored `false` values so hidden toggles cannot strand a tab.
      approval: true,
      error: true,
      turnComplete:
        typeof parsed.turnComplete === "boolean"
          ? parsed.turnComplete
          : DEFAULT_NOTIFICATION_PREFERENCES.turnComplete,
      muted:
        typeof parsed.muted === "boolean"
          ? parsed.muted
          : DEFAULT_NOTIFICATION_PREFERENCES.muted,
    };
  } catch {
    return { ...DEFAULT_NOTIFICATION_PREFERENCES };
  }
}

export function writeBrowserFallbackPrefs(
  prefs: NotificationPreferences,
): void {
  try {
    window.localStorage.setItem(
      BROWSER_FALLBACK_PREFS_KEY,
      JSON.stringify(prefs),
    );
  } catch {
    // Ignore storage errors.
  }
}

/**
 * Registers the Podium Service Worker at `/podium/sw.js` with scope `/podium`
 * and resolves once active.
 */
export async function registerPodiumServiceWorker(): Promise<ServiceWorkerRegistration> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
    throw new Error("Service workers are not supported in this browser");
  }
  const reg = await navigator.serviceWorker.register("/podium/sw.js", {
    scope: "/podium",
  });
  await navigator.serviceWorker.ready;
  return reg;
}

function isPodiumOwnedRegistration(
  reg: ServiceWorkerRegistration | null | undefined,
): reg is ServiceWorkerRegistration {
  if (!reg) {
    return false;
  }
  try {
    const origin = window.location.origin;
    const scopeUrl = new URL(reg.scope);
    if (
      scopeUrl.origin !== origin ||
      (scopeUrl.pathname !== "/podium" && scopeUrl.pathname !== "/podium/")
    ) {
      return false;
    }
    const worker = reg.active ?? reg.waiting ?? reg.installing;
    if (worker?.scriptURL) {
      const scriptUrl = new URL(worker.scriptURL);
      if (
        scriptUrl.origin !== origin ||
        scriptUrl.pathname !== "/podium/sw.js"
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads an existing Podium-owned Service Worker registration WITHOUT registering one
 * (zero side-effects on unsubscribed cold page loads, and verifies scope/script so
 * a broader root-scoped SW from another app on the same origin is never touched).
 */
export async function getExistingPodiumSwRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
    return null;
  }
  try {
    const reg = await navigator.serviceWorker.getRegistration("/podium");
    return isPodiumOwnedRegistration(reg) ? reg : null;
  } catch {
    return null;
  }
}

export function isPushSubscriptionHealthyAndActive(
  sub: PushSubscriptionPublicView | null,
  vapidMismatch = false,
): boolean {
  if (!sub) {
    return false;
  }
  if (sub.watcherEligible === false) {
    return false;
  }
  const acceptedTs = sub.lastAcceptedAt ? Date.parse(sub.lastAcceptedAt) : NaN;
  const updatedTs = Date.parse(sub.updatedAt);
  const reference = Number.isFinite(acceptedTs)
    ? Math.max(acceptedTs, Number.isFinite(updatedTs) ? updatedTs : acceptedTs)
    : updatedTs;
  if (
    Number.isFinite(reference) &&
    Date.now() - reference > WATCHER_KEEPALIVE_FRESHNESS_MS
  ) {
    return false;
  }
  return (
    !sub.preferences.muted &&
    !sub.reauthRequired &&
    !vapidMismatch &&
    sub.consecutiveFailures < 5
  );
}

export function deriveNotificationBellStatus(params: {
  currentSub: PushSubscriptionPublicView | null;
  vapidMismatch: boolean;
  needsReSync: boolean;
  fallbackEnabled: boolean;
  fallbackPrefs: NotificationPreferences;
  permission: NotificationPermission | "unsupported";
}): NotificationBellStatus {
  const {
    currentSub,
    vapidMismatch,
    needsReSync,
    fallbackEnabled,
    fallbackPrefs,
    permission,
  } = params;

  if (currentSub) {
    // Check explicit auth/key/failure/permission problems first, then user-chosen Mute,
    // and finally server `watcherEligible === false` (e.g. >30d stale or corrupt/missing VAPID).
    if (
      currentSub.reauthRequired ||
      vapidMismatch ||
      currentSub.consecutiveFailures >= 5 ||
      permission === "denied"
    ) {
      return "attention";
    }
    if (currentSub.preferences.muted) {
      return "muted";
    }
    if (currentSub.watcherEligible === false) {
      return "attention";
    }
    return "active";
  }

  if (needsReSync) {
    return "attention";
  }

  if (fallbackEnabled) {
    if (permission === "denied") {
      return "attention";
    }
    if (fallbackPrefs.muted) {
      return "muted";
    }
    if (permission === "granted") {
      return "active";
    }
  }

  return "off";
}
