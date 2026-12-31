/* Agent Maestro Podium Service Worker
 * Scope: /podium (served with Service-Worker-Allowed: /podium).
 * Intentionally registers NO fetch handler so SSE streams, auth cookies, CSP
 * headers, and extension updates never suffer stale-cache interference.
 */

const DEFAULT_TITLE = "Agent Maestro Podium";
const DEFAULT_BODY = "New activity in Podium.";
const DEFAULT_URL = "/podium";
const DEFAULT_ICON = "/podium/icons/icon-192.png";
const LAST_SYNCED_CACHE = "podium-push-sync-v1";
const LAST_SYNCED_CACHE_KEY = "/podium/__push_last_synced__";
// Must stay aligned with `src/agents/drivers/pathSafety.ts` and `web/src/utils/notifications.ts`.
const SAFE_AGENT_IDS = new Set(["codex", "claude", "copilot", "antigravity"]);
const SAFE_ENDPOINT_ID_RE = /^[a-z0-9]{8,16}$/;
const SAFE_NATIVE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

async function persistLastSyncedEndpointInCache(endpoint) {
  if (typeof caches === "undefined" || !endpoint) {
    return;
  }
  try {
    const cache = await caches.open(LAST_SYNCED_CACHE);
    await cache.put(
      LAST_SYNCED_CACHE_KEY,
      new Response(JSON.stringify({ endpoint }), {
        headers: { "Content-Type": "application/json" },
      }),
    );
  } catch {
    // Ignore storage quota or private-mode cache errors.
  }
}

function isSafeNativeId(nativeId) {
  return (
    typeof nativeId === "string" &&
    SAFE_NATIVE_ID_RE.test(nativeId) &&
    !nativeId.includes("..") &&
    nativeId !== "."
  );
}

function isSafePodiumSessionId(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 260) {
    return false;
  }
  let target = raw;
  if (raw.startsWith("ep:")) {
    const secondColon = raw.indexOf(":", 3);
    if (secondColon === -1) {
      return false;
    }
    const endpointId = raw.slice(3, secondColon);
    const remoteSessionId = raw.slice(secondColon + 1);
    if (
      !SAFE_ENDPOINT_ID_RE.test(endpointId) ||
      remoteSessionId.startsWith("ep:")
    ) {
      return false;
    }
    target = remoteSessionId;
  }
  const sep = target.indexOf(":");
  if (sep <= 0 || sep === target.length - 1) {
    return false;
  }
  const agentId = target.slice(0, sep);
  const nativeId = target.slice(sep + 1);
  return SAFE_AGENT_IDS.has(agentId) && isSafeNativeId(nativeId);
}

function sanitizePodiumUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) {
    return DEFAULT_URL;
  }
  try {
    const parsed = new URL(rawUrl, self.location.origin);
    if (
      parsed.origin !== self.location.origin ||
      (parsed.pathname !== "/podium" && parsed.pathname !== "/podium/")
    ) {
      return DEFAULT_URL;
    }
    const session = parsed.searchParams.get("session");
    if (session && isSafePodiumSessionId(session)) {
      return `/podium?session=${encodeURIComponent(session)}`;
    }
    return DEFAULT_URL;
  } catch {
    return DEFAULT_URL;
  }
}

function isPodiumWindowUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.origin === self.location.origin &&
      (parsed.pathname === "/podium" || parsed.pathname === "/podium/")
    );
  } catch {
    return false;
  }
}

function bytesToBase64Url(buffer) {
  if (!buffer) {
    return "";
  }
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  const showPromise = (async () => {
    let payload = null;
    try {
      if (event.data) {
        payload = event.data.json();
      }
    } catch {
      payload = null;
    }

    const VALID_KINDS = new Set([
      "approval",
      "question",
      "error",
      "turn_complete",
      "test",
    ]);
    const isValidPayload = Boolean(
      payload &&
      typeof payload === "object" &&
      payload.v === 1 &&
      typeof payload.kind === "string" &&
      VALID_KINDS.has(payload.kind) &&
      typeof payload.title === "string" &&
      payload.title.trim().length > 0 &&
      typeof payload.body === "string" &&
      payload.body.trim().length > 0,
    );

    const title = isValidPayload
      ? payload.title.trim().slice(0, 120)
      : DEFAULT_TITLE;
    const body = isValidPayload
      ? payload.body.trim().slice(0, 240)
      : DEFAULT_BODY;
    const safeSessionId =
      isValidPayload && isSafePodiumSessionId(payload.sessionId)
        ? payload.sessionId
        : null;
    const safeUrl = isValidPayload
      ? sanitizePodiumUrl(
          typeof payload.url === "string"
            ? payload.url
            : safeSessionId
              ? `/podium?session=${encodeURIComponent(safeSessionId)}`
              : DEFAULT_URL,
        )
      : DEFAULT_URL;
    const tag =
      isValidPayload &&
      typeof payload.tag === "string" &&
      /^[A-Za-z0-9._:-]{1,64}$/.test(payload.tag)
        ? payload.tag
        : "podium-general";

    const options = {
      body,
      tag,
      icon: DEFAULT_ICON,
      badge: DEFAULT_ICON,
      requireInteraction: isValidPayload && Boolean(payload.requireInteraction),
      renotify: isValidPayload && Boolean(payload.renotify),
      data: {
        url: safeUrl,
        sessionId: safeSessionId,
        id:
          isValidPayload && typeof payload.id === "string"
            ? payload.id.slice(0, 64)
            : undefined,
        kind: isValidPayload ? payload.kind : "general",
      },
    };

    // Always invoke showNotification inside event.waitUntil to comply with
    // WebKit 3-strike & Chromium userVisibleOnly requirements, with a minimal
    // fallback if a browser rejects any optional notification field.
    try {
      await self.registration.showNotification(title, options);
    } catch {
      await self.registration.showNotification(DEFAULT_TITLE, {
        body: DEFAULT_BODY,
        data: { url: DEFAULT_URL, sessionId: null, kind: "general" },
      });
    }
  })();

  event.waitUntil(showPromise);
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();

  const data = event.notification.data || {};
  const safeSessionId = isSafePodiumSessionId(data.sessionId)
    ? data.sessionId
    : null;
  const targetUrl = sanitizePodiumUrl(
    typeof data.url === "string"
      ? data.url
      : safeSessionId
        ? `/podium?session=${encodeURIComponent(safeSessionId)}`
        : DEFAULT_URL,
  );

  event.waitUntil(
    (async () => {
      const windowClients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      const podiumClients = windowClients.filter((c) =>
        isPodiumWindowUrl(c.url),
      );
      const targetClient =
        podiumClients.find((c) => c.focused) ||
        podiumClients.find((c) => c.visibilityState === "visible") ||
        podiumClients[0];

      if (targetClient) {
        try {
          await targetClient.focus();
        } catch {
          // Focusing may fail on some mobile standalone engines; still post message.
        }
        try {
          targetClient.postMessage({
            type: "podium:open-session",
            sessionId: safeSessionId,
            url: targetUrl,
          });
          return;
        } catch {
          // Fall through to openWindow if messaging fails.
        }
      }

      if (typeof self.clients.openWindow === "function") {
        await self.clients.openWindow(targetUrl);
      }
    })(),
  );
});

self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      try {
        const oldSub = event.oldSubscription;
        const previousEndpoint =
          oldSub && typeof oldSub.endpoint === "string"
            ? oldSub.endpoint
            : null;
        if (!previousEndpoint) {
          return;
        }

        let nextSub = event.newSubscription || null;
        if (!nextSub) {
          const appServerKey =
            oldSub.options && oldSub.options.applicationServerKey;
          if (!appServerKey || !self.registration.pushManager) {
            return;
          }
          nextSub = await self.registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: appServerKey,
          });
        }

        const p256dh = bytesToBase64Url(
          nextSub.getKey && nextSub.getKey("p256dh"),
        );
        const auth = bytesToBase64Url(nextSub.getKey && nextSub.getKey("auth"));
        if (!nextSub.endpoint || !p256dh || !auth) {
          return;
        }

        // Conditional in-place replacement: preserves preferences/muted/authRevisionId
        // and never resurrects a deleted or reauth-required device.
        const resp = await fetch("/api/v1/notifications/subscriptions", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            endpoint: nextSub.endpoint,
            previousEndpoint,
            replaceOnly: true,
            keys: { p256dh, auth },
          }),
        });
        if (resp.ok) {
          // Persist the server-acknowledged endpoint in Cache Storage so consecutive
          // rotations (where the second fails while signed out) still have the
          // accurate `previousEndpoint` when the page later reconciles.
          await persistLastSyncedEndpointInCache(nextSub.endpoint);
          const clientsList = await self.clients.matchAll({
            type: "window",
            includeUncontrolled: true,
          });
          for (const client of clientsList) {
            if (isPodiumWindowUrl(client.url)) {
              try {
                client.postMessage({
                  type: "podium:push-endpoint-synced",
                  endpoint: nextSub.endpoint,
                });
              } catch {
                // Ignore client messaging errors.
              }
            }
          }
        }
      } catch {
        // Ignore network/401 failures; the next authenticated page open reconciles cleanly.
      }
    })(),
  );
});
