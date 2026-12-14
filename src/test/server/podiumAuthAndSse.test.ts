import { OpenAPIHono } from "@hono/zod-openapi";
import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

import type { AgentDriver } from "../../agents/driver";
import { SessionHub } from "../../agents/sessionHub";
import type { SessionStreamEvent, UnifiedSession } from "../../agents/types";
import { ProxyServer } from "../../server/ProxyServer";
import { SESSION_COOKIE_NAME } from "../../server/middleware/authMiddleware";

const ADMIN = "admin-key-0123456789";
const LLM = "llm-key-0123456789";

function createTestHub() {
  let emitEventCb:
    ((nativeId: string, ev: SessionStreamEvent) => void) | undefined;

  const session: UnifiedSession = {
    id: "codex:demo",
    agentId: "codex",
    nativeId: "demo",
    title: "Demo session",
    cwd: "/tmp/demo",
    source: "cli",
    controlMode: "discovered",
    status: "running",
    capabilities: {
      discoverSessions: true,
      liveTail: true,
      sendMessage: false,
      steerTurn: false,
      approveInteraction: false,
      interruptTurn: false,
      forkSession: false,
      renameSession: false,
      configureSession: false,
      createSession: false,
    },
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:01:00.000Z",
  };

  const driver: AgentDriver = {
    id: "codex",
    async probe() {
      return {
        id: "codex",
        displayName: "Codex",
        installed: true,
        storageReadable: true,
        sessionCount: 1,
        capabilities: session.capabilities,
        warnings: [],
      };
    },
    async listSessions() {
      return [session];
    },
    async getSession(nativeId) {
      return nativeId === "demo" ? session : undefined;
    },
    async getEvents(nativeId, afterSeq = 0) {
      if (nativeId !== "demo") {
        return [];
      }
      const all = [
        {
          seq: 1,
          ts: "2026-12-09T00:00:01.000Z",
          type: "user_message" as const,
          id: "u1",
          text: "Hi Podium",
        },
      ];
      return all.filter((e) => e.seq > afterSeq);
    },
    startWatching(_onSession, onEvent) {
      emitEventCb = onEvent;
    },
    stopWatching() {
      emitEventCb = undefined;
    },
  };

  return {
    hub: new SessionHub([driver], { idleGraceMs: 0 }),
    emitEvent(ev: SessionStreamEvent) {
      emitEventCb?.("demo", ev);
    },
  };
}

function createServer(webDistDir: string, hub?: SessionHub) {
  const proxy = new ProxyServer(
    23333,
    { extensionPath: process.cwd() } as vscode.ExtensionContext,
    { webDistDir, sessionHub: hub },
  );
  const app = (proxy as unknown as { app: OpenAPIHono }).app;
  return { proxy, app };
}

function extractCookiePair(setCookie: string | null): string {
  assert.ok(setCookie, "expected Set-Cookie header");
  return setCookie.split(";")[0];
}

suite("Podium Auth, Origin & SSE Test Suite", () => {
  let webDir: string;

  setup(async () => {
    webDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-podium-web-"));
    await fs.mkdir(path.join(webDir, "assets"), { recursive: true });
    await fs.writeFile(
      path.join(webDir, "index.html"),
      "<!doctype html><html><body>Podium SPA</body></html>",
      "utf8",
    );
    await fs.writeFile(
      path.join(webDir, "assets", "app.js"),
      "console.log('ok');",
      "utf8",
    );
  });

  teardown(async () => {
    await fs.rm(webDir, { recursive: true, force: true });
  });

  test("same-origin POST passes without CORS allowlist, including behind Dev Tunnel headers, while cross-origin stays 403", async () => {
    const { proxy, app } = createServer(webDir);
    proxy.setAdminApiKey(ADMIN);

    // Direct localhost same-origin POST.
    const sameOriginLocal = await app.request(
      "http://127.0.0.1:23333/api/v1/auth/session",
      {
        method: "POST",
        headers: {
          host: "127.0.0.1:23333",
          origin: "http://127.0.0.1:23333",
          "content-type": "application/json",
        },
        body: JSON.stringify({ apiKey: ADMIN }),
      },
    );
    assert.strictEqual(sameOriginLocal.status, 200);
    const localCookie = sameOriginLocal.headers.get("set-cookie") ?? "";
    assert.match(localCookie, new RegExp(`${SESSION_COOKIE_NAME}=`));
    assert.match(localCookie, /HttpOnly/i);
    assert.match(localCookie, /SameSite=Strict/i);
    assert.doesNotMatch(localCookie, /;\s*Secure/i);

    // Reverse-proxied Dev Tunnel HTTPS same-origin POST sets Secure attribute.
    const sameOriginTunnel = await app.request(
      "http://127.0.0.1:23333/api/v1/auth/session",
      {
        method: "POST",
        headers: {
          "x-forwarded-proto": "https",
          "x-forwarded-host": "abc-23333.asse.devtunnels.ms",
          origin: "https://abc-23333.asse.devtunnels.ms",
          "content-type": "application/json",
        },
        body: JSON.stringify({ apiKey: ADMIN }),
      },
    );
    assert.strictEqual(sameOriginTunnel.status, 200);
    const tunnelCookie = sameOriginTunnel.headers.get("set-cookie") ?? "";
    assert.match(tunnelCookie, /;\s*Secure/i);

    // Cross-origin POST remains blocked with 403.
    const crossOrigin = await app.request(
      "http://127.0.0.1:23333/api/v1/auth/session",
      {
        method: "POST",
        headers: {
          host: "127.0.0.1:23333",
          origin: "https://evil.example",
          "content-type": "application/json",
        },
        body: JSON.stringify({ apiKey: ADMIN }),
      },
    );
    assert.strictEqual(crossOrigin.status, 403);

    // DNS rebinding attempt (Origin matches attacker-controlled Host / X-Forwarded-Host)
    // must be rejected with 403 even in keyless mode.
    const { app: keylessApp } = createServer(webDir);
    const dnsRebindHost = await keylessApp.request(
      "http://evil.com:23333/api/v1/sessions",
      {
        method: "GET",
        headers: {
          host: "evil.com:23333",
          origin: "http://evil.com:23333",
        },
      },
    );
    assert.strictEqual(dnsRebindHost.status, 403);

    const dnsRebindForwarded = await keylessApp.request(
      "http://127.0.0.1:23333/api/v1/sessions",
      {
        method: "GET",
        headers: {
          host: "127.0.0.1:23333",
          "x-forwarded-proto": "http",
          "x-forwarded-host": "evil.com",
          origin: "http://evil.com",
        },
      },
    );
    assert.strictEqual(dnsRebindForwarded.status, 403);

    // HTTP (non-HTTPS) spoofed Dev Tunnel host must also be rejected.
    const httpTunnel = await keylessApp.request(
      "http://127.0.0.1:23333/api/v1/sessions",
      {
        method: "GET",
        headers: {
          "x-forwarded-proto": "http",
          "x-forwarded-host": "abc-23333.asse.devtunnels.ms",
          origin: "http://abc-23333.asse.devtunnels.ms",
        },
      },
    );
    assert.strictEqual(httpTunnel.status, 403);

    // Same-origin GET / EventSource carries NO Origin header; untrusted Host
    // (including attempts to spoof X-Forwarded-Host) must still be blocked with 403.
    const noOriginRebindApi = await keylessApp.request(
      "http://evil.com:23333/api/v1/sessions",
      {
        method: "GET",
        headers: { host: "evil.com:23333" },
      },
    );
    assert.strictEqual(noOriginRebindApi.status, 403);

    const noOriginRebindSpoofedFwd = await keylessApp.request(
      "http://evil.com:23333/api/v1/sessions",
      {
        method: "GET",
        headers: {
          host: "evil.com:23333",
          "x-forwarded-host": "localhost:23333",
          "x-forwarded-proto": "http",
        },
      },
    );
    assert.strictEqual(noOriginRebindSpoofedFwd.status, 403);

    const noOriginRebindPodium = await keylessApp.request(
      "http://evil.com:23333/podium",
      {
        method: "GET",
        headers: { host: "evil.com:23333" },
      },
    );
    assert.strictEqual(noOriginRebindPodium.status, 403);

    // Non-control routes (e.g. /health) remain accessible without Host restriction.
    const lanHealth = await keylessApp.request(
      "http://192.168.1.50:23333/health",
      {
        method: "GET",
        headers: { host: "192.168.1.50:23333" },
      },
    );
    assert.strictEqual(lanHealth.status, 200);
  });

  test("cookie session login, access, logout, and automatic invalidation on Admin Key change", async () => {
    const { hub } = createTestHub();
    const { proxy, app } = createServer(webDir, hub);

    // Keyless mode: authRequired=false, authenticated=true.
    const keylessStatus = await (
      await app.request("/api/v1/auth/status")
    ).json();
    assert.deepStrictEqual(keylessStatus, {
      authRequired: false,
      authenticated: true,
      adminKeyConfigured: false,
    });

    // LLM-only mode: /api/v1/sessions stays 403 and auth/session returns 403.
    proxy.setLlmApiKey(LLM);
    assert.strictEqual((await app.request("/api/v1/sessions")).status, 403);
    const llmOnlyLogin = await app.request("/api/v1/auth/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ apiKey: LLM }),
    });
    assert.strictEqual(llmOnlyLogin.status, 403);

    // Admin key set: unauthenticated -> 401; wrong key -> 401; right key -> cookie works.
    proxy.setAdminApiKey(ADMIN);
    assert.strictEqual((await app.request("/api/v1/sessions")).status, 401);
    const badLogin = await app.request("/api/v1/auth/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ apiKey: "wrong-key-value-000" }),
    });
    assert.strictEqual(badLogin.status, 401);

    const loginRes = await app.request("/api/v1/auth/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ apiKey: ADMIN }),
    });
    assert.strictEqual(loginRes.status, 200);
    const cookie = extractCookiePair(loginRes.headers.get("set-cookie"));

    const authedStatus = await (
      await app.request("/api/v1/auth/status", { headers: { cookie } })
    ).json();
    assert.deepStrictEqual(authedStatus, {
      authRequired: true,
      authenticated: true,
      adminKeyConfigured: true,
    });

    const sessionsRes = await app.request("/api/v1/sessions", {
      headers: { cookie },
    });
    assert.strictEqual(sessionsRes.status, 200);
    const sessions = await sessionsRes.json();
    assert.strictEqual(sessions.length, 1);
    assert.strictEqual(sessions[0].id, "codex:demo");

    // Rotating the Admin key immediately invalidates existing cookies.
    proxy.setAdminApiKey("new-admin-key-9876543210");
    assert.strictEqual(
      (await app.request("/api/v1/sessions", { headers: { cookie } })).status,
      401,
    );

    // Login again and verify DELETE /api/v1/auth/session revokes the cookie.
    const relogin = await app.request("/api/v1/auth/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ apiKey: "new-admin-key-9876543210" }),
    });
    const cookie2 = extractCookiePair(relogin.headers.get("set-cookie"));
    assert.strictEqual(
      (await app.request("/api/v1/sessions", { headers: { cookie: cookie2 } }))
        .status,
      200,
    );

    const logout = await app.request("/api/v1/auth/session", {
      method: "DELETE",
      headers: { cookie: cookie2 },
    });
    assert.strictEqual(logout.status, 200);
    assert.strictEqual(
      (await app.request("/api/v1/sessions", { headers: { cookie: cookie2 } }))
        .status,
      401,
    );
  });

  test("static routes redirect / to /podium, serve SPA fallback and assets", async () => {
    const { app } = createServer(webDir);

    const root = await app.request("/");
    assert.strictEqual(root.status, 302);
    assert.strictEqual(root.headers.get("location"), "/podium");

    const spa = await app.request("/podium");
    assert.strictEqual(spa.status, 200);
    assert.match(await spa.text(), /Podium SPA/);
    const spaCsp = spa.headers.get("content-security-policy") ?? "";
    assert.match(spaCsp, /default-src 'self'/);
    assert.match(spaCsp, /script-src 'self'/);
    assert.ok(
      !spaCsp.includes("'unsafe-inline'") ||
        !/script-src[^;]*'unsafe-inline'/.test(spaCsp),
    );
    assert.match(spaCsp, /img-src 'self' data: blob:/);
    assert.match(spaCsp, /object-src 'none'/);
    assert.strictEqual(spa.headers.get("x-content-type-options"), "nosniff");

    const deep = await app.request("/podium/sessions/codex:demo");
    assert.strictEqual(deep.status, 200);
    assert.match(await deep.text(), /Podium SPA/);
    assert.strictEqual(
      deep.headers.get("content-security-policy"),
      spaCsp,
      "SPA deep-link fallback must emit identical CSP",
    );
    assert.strictEqual(deep.headers.get("x-content-type-options"), "nosniff");

    // Static top-level script like theme-init.js serves JS with no-cache when present
    // and returns 404 (not 200 text/html SPA fallback) when missing.
    const missingThemeInit = await app.request("/podium/theme-init.js");
    assert.strictEqual(missingThemeInit.status, 404);
    assert.strictEqual(
      missingThemeInit.headers.get("x-content-type-options"),
      "nosniff",
    );

    await fs.writeFile(
      path.join(webDir, "theme-init.js"),
      "/* theme boot */",
      "utf8",
    );
    const themeInit = await app.request("/podium/theme-init.js");
    assert.strictEqual(themeInit.status, 200);
    assert.match(
      themeInit.headers.get("content-type") ?? "",
      /^application\/javascript/,
    );
    assert.strictEqual(themeInit.headers.get("cache-control"), "no-cache");
    assert.strictEqual(
      themeInit.headers.get("x-content-type-options"),
      "nosniff",
    );

    const asset = await app.request("/podium/assets/app.js");
    assert.strictEqual(asset.status, 200);
    assert.match(asset.headers.get("cache-control") ?? "", /immutable/);
    assert.strictEqual(asset.headers.get("x-content-type-options"), "nosniff");

    const missingAsset = await app.request("/podium/assets/missing.js");
    assert.strictEqual(missingAsset.status, 404);

    // HTML CSP must allow PWA manifest and Service Worker on 'self'
    assert.match(spaCsp, /manifest-src 'self'/);
    assert.match(spaCsp, /worker-src 'self'/);

    // /podium/sw.js returns 404 (NEVER SPA HTML fallback) when absent
    const missingSw = await app.request("/podium/sw.js");
    assert.strictEqual(missingSw.status, 404);

    // When sw.js, manifest.webmanifest, and PNG icons exist, verify PWA headers & MIME types
    await fs.writeFile(
      path.join(webDir, "sw.js"),
      "self.addEventListener('push', () => {});",
      "utf8",
    );
    await fs.writeFile(
      path.join(webDir, "manifest.webmanifest"),
      JSON.stringify({
        name: "Podium",
        start_url: "/podium",
        scope: "/podium",
      }),
      "utf8",
    );
    await fs.mkdir(path.join(webDir, "icons"), { recursive: true });
    await fs.writeFile(
      path.join(webDir, "icons", "icon-192.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    );

    const swRes = await app.request("/podium/sw.js");
    assert.strictEqual(swRes.status, 200);
    assert.match(swRes.headers.get("content-type") ?? "", /javascript/);
    assert.strictEqual(swRes.headers.get("cache-control"), "no-cache");
    assert.strictEqual(swRes.headers.get("service-worker-allowed"), "/podium");
    assert.strictEqual(swRes.headers.get("x-content-type-options"), "nosniff");
    assert.match(
      swRes.headers.get("content-security-policy") ?? "",
      /default-src 'self'/,
    );

    const manifestRes = await app.request("/podium/manifest.webmanifest");
    assert.strictEqual(manifestRes.status, 200);
    assert.match(
      manifestRes.headers.get("content-type") ?? "",
      /application\/manifest\+json/,
    );
    assert.strictEqual(manifestRes.headers.get("cache-control"), "no-cache");

    const iconRes = await app.request("/podium/icons/icon-192.png");
    assert.strictEqual(iconRes.status, 200);
    assert.strictEqual(iconRes.headers.get("content-type"), "image/png");

    // Missing dist/web build emits 503 HTML with the same CSP and nosniff headers.
    const { app: missingUiApp } = createServer(
      path.join(webDir, "nonexistent"),
    );
    const unavailable = await missingUiApp.request("/podium");
    assert.strictEqual(unavailable.status, 503);
    assert.strictEqual(
      unavailable.headers.get("content-security-policy"),
      spaCsp,
    );
    assert.strictEqual(
      unavailable.headers.get("x-content-type-options"),
      "nosniff",
    );
  });

  test("SSE session stream skips compression and streams initial + live events", async () => {
    const { hub, emitEvent } = createTestHub();
    const { app } = createServer(webDir, hub);

    const abortController = new AbortController();
    const res = await app.request(
      "/api/v1/sessions/codex:demo/events?stream=1",
      {
        headers: {
          accept: "text/event-stream",
          "accept-encoding": "gzip, deflate",
        },
        signal: abortController.signal,
      },
    );

    assert.strictEqual(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    assert.strictEqual(
      res.headers.get("content-encoding"),
      null,
      "SSE responses must bypass compress()",
    );

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const readUntil = async (needle: string) => {
      const deadline = Date.now() + 2000;
      while (!buffer.includes(needle) && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
      }
    };

    await readUntil("Hi Podium");
    assert.ok(buffer.includes("id: 1"));
    assert.ok(buffer.includes("Hi Podium"));

    emitEvent({
      kind: "event",
      event: {
        seq: 2,
        ts: "2026-12-09T00:00:02.000Z",
        type: "assistant_text",
        id: "a1",
        text: "Streamed reply",
      },
    });

    await readUntil("Streamed reply");
    assert.ok(buffer.includes("id: 2"));
    assert.ok(buffer.includes("Streamed reply"));

    abortController.abort();
    await reader.cancel().catch(() => undefined);
    hub.dispose();
  });
});
