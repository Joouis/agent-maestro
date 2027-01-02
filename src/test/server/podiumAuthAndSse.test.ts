import { createAdaptorServer } from "@hono/node-server";
import { OpenAPIHono } from "@hono/zod-openapi";
import * as assert from "assert";
import * as fs from "fs/promises";
import { EventEmitter, once } from "node:events";
import { mock } from "node:test";
import { runInNewContext } from "node:vm";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

import type { AgentDriver } from "../../agents/driver";
import { SessionHub } from "../../agents/sessionHub";
import { TurnJournal } from "../../agents/turnJournal";
import type {
  SessionDelta,
  SessionStreamEvent,
  UnifiedEvent,
  UnifiedSession,
} from "../../agents/types";
import { ProxyServer, type ProxyServerOptions } from "../../server/ProxyServer";
import { SESSION_COOKIE_NAME } from "../../server/middleware/authMiddleware";
import { getEffectiveBrowserOrigin } from "../../server/middleware/originMiddleware";
import { logger } from "../../utils/logger";
import { localRequest } from "./localRequest";

const ADMIN = "admin-key-0123456789";
const LLM = "llm-key-0123456789";

function createTestHub(history?: UnifiedEvent[]) {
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
      const all = history ?? [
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

function createServer(
  webDistDir: string,
  hub?: SessionHub,
  extraOptions?: ProxyServerOptions,
) {
  const proxy = new ProxyServer(
    23333,
    { extensionPath: process.cwd() } as vscode.ExtensionContext,
    { webDistDir, sessionHub: hub, ...extraOptions },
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

    // Real VS Code Dev Tunnels rewrites `Origin` to match the local `Host`
    // (`http://localhost:<port>`) while sending `X-Forwarded-Proto: https`,
    // `X-Forwarded-Host: <id>.<region>.devtunnels.ms`, and `Sec-Fetch-Site: same-origin`.
    // Same-origin module/CSS loads and POSTs must pass without 403, while
    // cross-site / missing Sec-Fetch-Site / spoofed / mismatched origins stay 403.
    const devTunnelRewrittenAsset = await app.request(
      "http://localhost:23333/podium/assets/app.js",
      {
        method: "GET",
        headers: {
          host: "localhost:23333",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "ms902300-23333.usw2.devtunnels.ms",
          "sec-fetch-site": "same-origin",
          origin: "http://localhost:23333",
        },
      },
    );
    assert.strictEqual(devTunnelRewrittenAsset.status, 200);

    const devTunnelRewrittenPost = await app.request(
      "http://localhost:23333/api/v1/auth/session",
      {
        method: "POST",
        headers: {
          host: "localhost:23333",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "ms902300-23333.usw2.devtunnels.ms",
          "sec-fetch-site": "same-origin",
          origin: "http://localhost:23333",
          "content-type": "application/json",
        },
        body: JSON.stringify({ apiKey: ADMIN }),
      },
    );
    assert.strictEqual(devTunnelRewrittenPost.status, 200);
    assert.match(
      devTunnelRewrittenPost.headers.get("set-cookie") ?? "",
      /;\s*Secure/i,
    );

    // Cross-site request from another machine's localhost:<port> (Sec-Fetch-Site: cross-site
    // or missing Sec-Fetch-Site) MUST be rejected with 403 even with matching loopback Origin.
    const devTunnelCrossSiteLocalhost = await app.request(
      "http://localhost:23333/api/v1/auth/session",
      {
        method: "POST",
        headers: {
          host: "localhost:23333",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "ms902300-23333.usw2.devtunnels.ms",
          "sec-fetch-site": "cross-site",
          origin: "http://localhost:23333",
          "content-type": "application/json",
        },
        body: JSON.stringify({ apiKey: ADMIN }),
      },
    );
    assert.strictEqual(devTunnelCrossSiteLocalhost.status, 403);

    const devTunnelMissingFetchSite = await app.request(
      "http://localhost:23333/api/v1/auth/session",
      {
        method: "POST",
        headers: {
          host: "localhost:23333",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "ms902300-23333.usw2.devtunnels.ms",
          origin: "http://localhost:23333",
          "content-type": "application/json",
        },
        body: JSON.stringify({ apiKey: ADMIN }),
      },
    );
    assert.strictEqual(devTunnelMissingFetchSite.status, 403);

    // Must reject mismatched port, mismatched loopback host, non-HTTPS tunnel,
    // loopback X-Forwarded-Host, or untrusted X-Forwarded-Host.
    const devTunnelWrongPortOrigin = await app.request(
      "http://localhost:23333/api/v1/auth/session",
      {
        method: "POST",
        headers: {
          host: "localhost:23333",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "ms902300-23333.usw2.devtunnels.ms",
          "sec-fetch-site": "same-origin",
          origin: "http://localhost:9999",
          "content-type": "application/json",
        },
        body: JSON.stringify({ apiKey: ADMIN }),
      },
    );
    assert.strictEqual(devTunnelWrongPortOrigin.status, 403);

    const devTunnelWrongLoopbackHost = await app.request(
      "http://localhost:23333/api/v1/auth/session",
      {
        method: "POST",
        headers: {
          host: "localhost:23333",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "ms902300-23333.usw2.devtunnels.ms",
          "sec-fetch-site": "same-origin",
          origin: "http://127.0.0.1:23333",
          "content-type": "application/json",
        },
        body: JSON.stringify({ apiKey: ADMIN }),
      },
    );
    assert.strictEqual(devTunnelWrongLoopbackHost.status, 403);

    const devTunnelHttpProto = await app.request(
      "http://localhost:23333/api/v1/auth/session",
      {
        method: "POST",
        headers: {
          host: "localhost:23333",
          "x-forwarded-proto": "http",
          "x-forwarded-host": "ms902300-23333.usw2.devtunnels.ms",
          "sec-fetch-site": "same-origin",
          origin: "http://localhost:23333",
          "content-type": "application/json",
        },
        body: JSON.stringify({ apiKey: ADMIN }),
      },
    );
    assert.strictEqual(devTunnelHttpProto.status, 403);

    const devTunnelLoopbackForwardedHost = await app.request(
      "http://localhost:23333/api/v1/auth/session",
      {
        method: "POST",
        headers: {
          host: "localhost:23333",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "localhost:9999",
          "sec-fetch-site": "same-origin",
          origin: "http://localhost:23333",
          "content-type": "application/json",
        },
        body: JSON.stringify({ apiKey: ADMIN }),
      },
    );
    assert.strictEqual(devTunnelLoopbackForwardedHost.status, 403);

    const devTunnelUntrustedForwardedHost = await app.request(
      "http://localhost:23333/api/v1/auth/session",
      {
        method: "POST",
        headers: {
          host: "localhost:23333",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "evil.example",
          "sec-fetch-site": "same-origin",
          origin: "http://localhost:23333",
          "content-type": "application/json",
        },
        body: JSON.stringify({ apiKey: ADMIN }),
      },
    );
    assert.strictEqual(devTunnelUntrustedForwardedHost.status, 403);

    // Effective browser origin resolution preserves CORS/Vite origins and substitutes
    // the public forwarded HTTPS origin only on verified Dev Tunnel rewrites.
    const originCheckApp = new OpenAPIHono();
    originCheckApp.get("/effective-origin", (c) =>
      c.json({ origin: getEffectiveBrowserOrigin(c) }),
    );
    const tunnelEffective = (await (
      await originCheckApp.request("http://localhost:23333/effective-origin", {
        headers: {
          host: "localhost:23333",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "ms902300-23333.usw2.devtunnels.ms",
          "sec-fetch-site": "same-origin",
          origin: "http://localhost:23333",
        },
      })
    ).json()) as { origin?: string };
    assert.strictEqual(
      tunnelEffective.origin,
      "https://ms902300-23333.usw2.devtunnels.ms",
    );

    // Explicit default port (:443 for https, :80 for http) must canonicalize
    // cleanly so Dev Tunnels / reverse proxies sending `:443` pass both
    // originless GET /podium and rewritten same-origin requests.
    const defaultPortPodiumGet = await app.request(
      "http://localhost:23333/podium",
      {
        method: "GET",
        headers: {
          host: "localhost:23333",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "ms902300-23333.usw2.devtunnels.ms:443",
        },
      },
    );
    assert.strictEqual(defaultPortPodiumGet.status, 200);

    const defaultPortRewrittenPost = await app.request(
      "http://localhost:23333/api/v1/auth/session",
      {
        method: "POST",
        headers: {
          host: "localhost:23333",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "ms902300-23333.usw2.devtunnels.ms:443",
          "sec-fetch-site": "same-origin",
          origin: "http://localhost:23333",
          "content-type": "application/json",
        },
        body: JSON.stringify({ apiKey: ADMIN }),
      },
    );
    assert.strictEqual(defaultPortRewrittenPost.status, 200);

    const defaultPortEffective = (await (
      await originCheckApp.request("http://localhost:23333/effective-origin", {
        headers: {
          host: "localhost:23333",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "ms902300-23333.usw2.devtunnels.ms:443",
          "sec-fetch-site": "same-origin",
          origin: "http://localhost:23333",
        },
      })
    ).json()) as { origin?: string };
    assert.strictEqual(
      defaultPortEffective.origin,
      "https://ms902300-23333.usw2.devtunnels.ms",
    );

    // Malformed authority (path/userinfo/non-default port mismatch) must still reject.
    const spoofedPathTunnel = await app.request(
      "http://localhost:23333/podium",
      {
        method: "GET",
        headers: {
          host: "localhost:23333",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "ms902300-23333.usw2.devtunnels.ms:443/evil",
        },
      },
    );
    assert.strictEqual(spoofedPathTunnel.status, 403);

    const corsEffective = (await (
      await originCheckApp.request("http://127.0.0.1:23333/effective-origin", {
        headers: {
          host: "127.0.0.1:23333",
          origin: "http://localhost:5173",
        },
      })
    ).json()) as { origin?: string };
    assert.strictEqual(corsEffective.origin, "http://localhost:5173");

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

  test("logout closes only streams for the signed-out browser session", async () => {
    const { hub } = createTestHub();
    const { app, proxy } = createServer(webDir, hub);
    proxy.setAdminApiKey(ADMIN);
    const login = async (cookie?: string) =>
      extractCookiePair(
        (
          await app.request("/api/v1/auth/session", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(cookie ? { cookie } : {}),
            },
            body: JSON.stringify({ apiKey: ADMIN }),
          })
        ).headers.get("set-cookie"),
      );
    const first = await login(),
      second = await login();
    const controller = new AbortController();
    try {
      for (const cookie of [first, first, second]) {
        const stream = await app.request("/api/v1/events", {
          headers: { cookie },
          signal: controller.signal,
        });
        assert.strictEqual(stream.status, 200);
      }
      assert.strictEqual(hub.globalClientCount, 3);
      // Another tab can still have a sign-in form open from before the first login.
      const repeated = await login(first);
      await app.request("/api/v1/auth/session", {
        method: "DELETE",
        headers: { cookie: repeated },
      });
      assert.strictEqual(hub.globalClientCount, 1);
      proxy.setAdminApiKey(null);
      assert.strictEqual(hub.globalClientCount, 0);
    } finally {
      controller.abort();
      await proxy.stop();
    }
  });

  test("a session lookup spanning Admin rotation cannot start an old stream", async () => {
    const { hub } = createTestHub();
    const { app, proxy } = createServer(webDir, hub);
    proxy.setAdminApiKey(ADMIN);
    const original = hub.getSession.bind(hub);
    hub.getSession = async (id) => {
      const session = await original(id);
      proxy.setAdminApiKey("replacement-admin-test-key");
      return session;
    };
    const ctrl = new AbortController();
    try {
      const res = await app.request(
        "/api/v1/sessions/codex:demo/events?stream=1",
        { headers: { "x-api-key": ADMIN }, signal: ctrl.signal },
      );
      assert.strictEqual((await res.body!.getReader().read()).done, true);
    } finally {
      ctrl.abort();
      await proxy.stop();
    }
  });

  test("workspace reload requires control API access and runs once after the 202 response finishes", async () => {
    const { proxy, app } = createServer(webDir);
    const url = "/api/v1/workspace/reloadWindow";
    const execute = mock.method(
      vscode.commands,
      "executeCommand",
      async () => {},
    );
    try {
      assert.strictEqual(
        (await app.request(url, { method: "POST" })).status,
        403,
      );
      proxy.setAdminApiKey(ADMIN);
      proxy.setLlmApiKey(LLM);
      assert.strictEqual(
        (await localRequest(app, url, { method: "POST" })).status,
        401,
      );
      const denied = await localRequest(app, url, {
        method: "POST",
        headers: { authorization: `Bearer ${LLM}` },
      });
      assert.strictEqual(denied.status, 401);
      const headers = { authorization: `Bearer ${ADMIN}` };
      assert.strictEqual((await app.request(url, { headers })).status, 404);

      const outgoing = Object.assign(new EventEmitter(), { statusCode: 202 });
      const res = await app.request(
        url,
        { method: "POST", headers },
        { outgoing },
      );
      assert.strictEqual(res.status, 202);
      assert.deepStrictEqual(await res.json(), {
        message: "VS Code window reload requested.",
      });
      assert.strictEqual(execute.mock.callCount(), 0);
      outgoing.emit("finish");
      await new Promise<void>((resolve) => setImmediate(resolve));
      outgoing.emit("finish");
      assert.deepStrictEqual(
        execute.mock.calls.map((call) => call.arguments),
        [["workbench.action.reloadWindow"]],
      );
    } finally {
      execute.mock.restore();
      await proxy.stop();
    }
  });

  test("workspace reload coalesces HTTP requests while the command is pending and allows a later retry", async () => {
    const { proxy, app } = createServer(webDir);
    const server = createAdaptorServer({
      fetch: app.fetch,
      overrideGlobalObjects: false,
    });
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const execute = mock.method(
      vscode.commands,
      "executeCommand",
      () => pending,
    );
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const url = `http://127.0.0.1:${address.port}/api/v1/workspace/reloadWindow`;
      const post = async () => {
        const res = await fetch(url, {
          method: "POST",
          headers: { "accept-encoding": "gzip" },
        });
        assert.strictEqual(res.status, 202);
        assert.deepStrictEqual(await res.json(), {
          message: "VS Code window reload requested.",
        });
      };
      await post();
      await post();
      assert.strictEqual(execute.mock.callCount(), 1);
      release();
      await post();
      assert.strictEqual(execute.mock.callCount(), 2);
    } finally {
      release();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      execute.mock.restore();
      await proxy.stop();
    }
  });

  test("workspace reload skips a failed response and allows retries after a rejected command", async () => {
    const { proxy, app } = createServer(webDir);
    const failure = new Error("Reload failed");
    const execute = mock.method(vscode.commands, "executeCommand", async () => {
      throw failure;
    });
    const log = mock.method(logger, "error", () => {});
    try {
      for (const [statusCode, expectedCalls] of [
        [500, 0],
        [202, 1],
        [202, 2],
      ]) {
        const outgoing = Object.assign(new EventEmitter(), { statusCode });
        const res = await app.request(
          "http://localhost/api/v1/workspace/reloadWindow",
          {
            method: "POST",
            headers: { host: "localhost" },
          },
          { incoming: { socket: { remoteAddress: "127.0.0.1" } }, outgoing },
        );
        assert.strictEqual(res.status, 202);
        outgoing.emit("finish");
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.strictEqual(execute.mock.callCount(), expectedCalls);
      }
      assert.strictEqual(log.mock.calls[0].arguments[1], failure);
    } finally {
      log.mock.restore();
      execute.mock.restore();
      await proxy.stop();
    }
  });

  test("cookie session login, access, logout, and automatic invalidation on Admin Key change", async () => {
    const { hub } = createTestHub();
    const { proxy, app } = createServer(webDir, hub);

    // Keyless mode: authRequired=false, authenticated=true.
    const keylessStatus = await (
      await localRequest(app, "/api/v1/auth/status")
    ).json();
    assert.deepStrictEqual(keylessStatus, {
      authRequired: false,
      authenticated: true,
      adminKeyConfigured: false,
    });

    // An LLM key alone leaves direct local control open. An unknown caller still needs Admin.
    proxy.setLlmApiKey(LLM);
    assert.strictEqual(
      (await localRequest(app, "/api/v1/sessions")).status,
      200,
    );
    assert.deepStrictEqual(
      await (await localRequest(app, "/api/v1/auth/status")).json(),
      { authRequired: false, authenticated: true, adminKeyConfigured: false },
    );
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

  test("the built Podium page includes its Apple touch icon without a second request", async () => {
    const extension = vscode.extensions.getExtension("Joouis.agent-maestro");
    assert.ok(extension);
    const { app } = createServer(
      path.join(extension.extensionPath, "dist/web"),
    );
    const page = await app.request("/podium");
    assert.equal(page.status, 200);
    const html = await page.text();
    const links = html.match(/<link\b[^>]*rel="apple-touch-icon"[^>]*>/g);
    assert.equal(links?.length, 1);
    const link = links![0];
    assert.match(link, /sizes="180x180"/);
    const png = /href="data:image\/png;base64,([\w+/=]+)"/.exec(link);
    assert.ok(
      png,
      "Home Screen installation must not require a tunnel cookie to fetch the icon",
    );
    const expected = await fs.readFile(
      path.join(
        extension.extensionPath,
        "web/public/icons/apple-touch-icon.png",
      ),
    );
    assert.deepStrictEqual(Buffer.from(png[1], "base64"), expected);
  });

  test("the visualization frame waits for enforced isolation and for later Escape handlers", async () => {
    const { app } = createServer(webDir);
    const html = await (await app.request("/podium/visualization")).text();
    const script = html.match(/<script>([\s\S]+)<\/script>/)![1];
    const messages: string[] = [];
    const postMessage = (message: string) => messages.push(message);
    const port = {
      postMessage,
      onmessage: null as
        null | ((event: { data: { content: string } }) => void),
    };
    let keydown!: (event: Partial<KeyboardEvent>) => void;
    const frame = {
      window: {
        origin: "null",
        addEventListener: (_: string, fn: typeof keydown) => {
          keydown = fn;
        },
      },
      parent: { postMessage },
      location: { origin: "http://localhost" },
      document: {
        open() {},
        write() {},
        close() {},
        querySelector: () => null,
      },
      MessageChannel: class {
        port1 = port;
      },
      RTCPeerConnection: class {
        close() {}
      },
      setTimeout,
    };
    runInNewContext(script, frame);
    assert.deepStrictEqual(messages, ["podium-visualization-static"]);

    const body = { connection: "webrtc", disposition: "report", allowlist: [] };
    const ReportingObserver = class {
      observe() {}
      disconnect() {}
      takeRecords() {
        return [{ body }];
      }
    };
    runInNewContext(script, { ...frame, ReportingObserver });
    assert.strictEqual(messages.at(-1), "podium-visualization-static");
    body.disposition = "enforce";
    runInNewContext(script, { ...frame, ReportingObserver });
    assert.strictEqual(messages.at(-1), "podium-visualization-ready");
    port.onmessage!({ data: { content: "<button>Chart</button>" } });
    const event = { isTrusted: true, key: "Escape", defaultPrevented: false };
    keydown(event);
    event.defaultPrevented = true;
    keydown({ ...event, defaultPrevented: false });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.strictEqual(
      messages.filter((message) => message === "escape").length,
      1,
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
    assert.match(spaCsp, /frame-src 'self';/);
    assert.strictEqual(spa.headers.get("x-content-type-options"), "nosniff");

    const frame = await app.request("/podium/visualization");
    assert.strictEqual(frame.status, 200);
    assert.strictEqual(frame.headers.get("connection-allowlist"), "()");
    assert.strictEqual(spa.headers.get("connection-allowlist"), null);
    const frameCsp = frame.headers.get("content-security-policy") ?? "";
    assert.match(frameCsp, /sandbox allow-scripts;/);
    assert.match(frameCsp, /default-src 'none'/);
    assert.match(frameCsp, /connect-src 'none'/);
    assert.match(frameCsp, /form-action 'none'/);
    assert.match(frameCsp, /frame-ancestors 'self'/);
    assert.match(await frame.text(), /podium-visualization-ready/);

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

    await fs.writeFile(path.join(webDir, "assets", "text.woff2"), "wOF2");
    const font = await app.request("/podium/assets/text.woff2");
    assert.strictEqual(font.status, 200);
    assert.strictEqual(font.headers.get("content-type"), "font/woff2");
    assert.match(spaCsp, /font-src 'self' data:/);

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

  test("history windows keep whole turns, include the active turn and honor exclusive cursors", async () => {
    const events: UnifiedEvent[] = [];
    const ts = "2026-12-10T10:00:00.000Z";
    for (let index = 1; index <= 17; index++) {
      const turnId = "t" + index;
      const base = () => ({ seq: events.length + 1, ts, turnId });
      events.push({ ...base(), type: "turn_status", status: "running" });
      events.push({
        ...base(),
        type: "user_message",
        id: turnId,
        text: "message",
      });
      events.push({
        ...base(),
        type: "tool_call",
        name: "read",
        callId: turnId,
        kind: "file_read",
        status: "running",
      });
      if (index === 13) {
        events.push({
          ...base(),
          type: "user_message",
          id: "steer",
          text: "one more thing",
        });
      }
      if (index < 17) {
        events.push({
          ...base(),
          type: "tool_result",
          callId: turnId,
          output: "ok",
          isError: false,
        });
        events.push({
          ...base(),
          type: "turn_status",
          status: "idle",
          ...(index === 3 ? { error: "413 request too large" } : {}),
        });
      }
    }
    const { hub } = createTestHub(events);
    const { app } = createServer(webDir, hub);
    const url = "/api/v1/sessions/codex:demo/events?";
    const get = async (query: string) => {
      const result = await localRequest(app, url + query);
      assert.equal(result.status, 200);
      return (await result.json()) as UnifiedEvent[];
    };
    try {
      const latest = await get("turnLimit=5");
      assert.equal(latest[0].turnId, "t13");
      assert.equal(latest[0].type, "turn_status");
      assert.equal(latest.at(-1)?.turnId, "t17");
      const older = await get("turnLimit=10&beforeSeq=" + latest[0].seq);
      assert.equal(older[0].turnId, "t3");
      const first = await get("turnLimit=10&beforeSeq=" + older[0].seq);
      assert.deepStrictEqual([...first, ...older, ...latest], events);
      assert.deepStrictEqual(
        await get("turnLimit=5&includeSeq=" + older[2].seq),
        [...older, ...latest],
      );
      assert.deepStrictEqual(await get("turnLimit=5&beforeSeq=1"), []);
      assert.deepEqual(
        await get("turnLimit=5&includeSeq=80&anchorKey=user%3At3"),
        [...older, ...latest],
      );
      assert.deepEqual(
        await get("turnLimit=5&includeSeq=80&anchorKey=result%3At3"),
        [...older, ...latest],
      );
      assert.deepEqual(
        await get("turnLimit=5&includeSeq=80&anchorKey=error%3At3"),
        [...older, ...latest],
      );
      assert.deepEqual(
        await get("turnLimit=5&includeSeq=2&anchorKey=tool%3Aremoved"),
        latest,
      );
      assert.deepStrictEqual(await get("afterSeq=0"), events);
      assert.deepStrictEqual(
        await get("turnLimit=5&afterSeq=2"),
        events.slice(2),
      );
      for (const invalid of [
        "turnLimit=0",
        "turnLimit=51",
        "beforeSeq=7",
        "beforeSeq=1&turnLimit=2&stream=1",
        "turnLimit=1&includeSeq=7&beforeSeq=9",
        "turnLimit=1&beforeSeq=5&afterSeq=1",
      ]) {
        assert.equal(
          (await localRequest(app, url + invalid)).status,
          400,
          invalid,
        );
      }
    } finally {
      hub.dispose();
    }
  });

  test("a result without its original tool call can anchor an older turn", async () => {
    const ts = new Date().toISOString();
    const { hub } = createTestHub([
      { seq: 1, ts, type: "user_message", text: "first", id: "one" },
      { seq: 2, ts, type: "tool_result", callId: "lost", output: "ok" },
      { seq: 3, ts, type: "user_message", text: "second", id: "two" },
    ]);
    try {
      const { app } = createServer(webDir, hub);
      const res = await localRequest(
        app,
        "/api/v1/sessions/codex:demo/events?turnLimit=1&includeSeq=42&anchorKey=tool%3Alost",
      );
      assert.equal(res.status, 200);
      assert.equal(((await res.json()) as UnifiedEvent[]).length, 3);
    } finally {
      hub.dispose();
    }
  });

  test("unnumbered outcomes survive a fixed cursor, snapshot buffering and negotiated history", async () => {
    const events: UnifiedEvent[] = Array.from({ length: 55 }, (_, i) => ({
      seq: i + 1,
      ts: new Date().toISOString(),
      type: "user_message",
      id: "u" + i,
      text: "prompt",
    }));
    const { hub, emitEvent } = createTestHub(events);
    const journal = new TurnJournal((outcome) =>
      emitEvent({ kind: "turn_outcome", outcome }),
    );
    hub.getTurnJournal = () => journal;
    for (let i = 1; i < 55; i++) {
      journal.interrupt({ seq: i, id: "u" + (i - 1) });
    }
    const { app } = createServer(webDir, hub);
    const base = "/api/v1/sessions/codex:demo/events?";
    const page = "turnLimit=2&beforeSeq=3&includeOutcomes=1&generation=";
    const old = await localRequest(app, base + page + journal.generation);
    assert.deepEqual(
      await old.json(),
      JSON.parse(
        JSON.stringify({
          generation: journal.generation,
          events: events.slice(0, 2),
          outcomes: journal.snapshot(1, 2),
        }),
      ),
    );
    assert.equal((await localRequest(app, base + page + "stale")).status, 409);
    const original = hub.getEvents.bind(hub);
    hub.getEvents = async (...args) => {
      journal.interrupt({ seq: 55, id: "u54" });
      return original(...args);
    };
    const ctrl = new AbortController();
    const res = await localRequest(
      app,
      base + "stream=1&afterSeq=55&outcomeFrom=54",
      { signal: ctrl.signal },
    );
    const reader = res.body!.getReader();
    try {
      const decoder = new TextDecoder();
      let frames = "";
      while (!frames.includes("replay_complete")) {
        const part = await reader.read();
        assert.ok(!part.done);
        frames += decoder.decode(part.value);
      }
      assert.equal(frames.match(/event: turn_outcome/g)?.length, 2);
      assert.ok(
        frames.includes('"outcomePages":true') &&
          frames.includes(journal.generation),
      );
      assert.doesNotMatch(frames, /^id:/m);
    } finally {
      ctrl.abort();
      await reader.cancel().catch(() => {});
      hub.dispose();
    }
  });

  for (const mode of [
    "cold reset",
    "buffered reset",
    "overlapping reset",
    "offline revision",
    "normal resume",
  ]) {
    test(`SSE history window on ${mode} keeps live updates`, async () => {
      const events: UnifiedEvent[] = Array.from({ length: 8 }, (_, i) => ({
        seq: i + 1,
        type: "user_message",
        ts: new Date().toISOString(),
        id: "u" + i,
        text: "hello",
      }));
      const { hub, emitEvent } = createTestHub(events);
      if (mode === "offline revision") {
        hub.getDriver("codex")!.requiresReplayOnResume = (id) => id === "demo";
      }
      const buffered =
        mode === "buffered reset" || mode === "overlapping reset";
      if (buffered) {
        // Eight small records stay below the overflow threshold. The cursor
        // can overlap the replacement, so frame order matters as well as IDs.
        hub.getPendingInteractions = () => [
          {
            requestId: "waiting",
            sessionId: "codex:demo",
            kind: "command_approval",
            title: "Review",
            ts: events[0].ts,
          },
        ];
        const original = hub.getEvents.bind(hub);
        hub.getEvents = async (...args) => {
          hub.getEvents = original;
          emitEvent({ kind: "reset" });
          for (const event of events) {
            emitEvent({ kind: "event", event });
          }
          return original(...args);
        };
      }
      const { app } = createServer(webDir, hub);
      const ctrl = new AbortController();
      const res = await localRequest(
        app,
        "/api/v1/sessions/codex:demo/events?stream=1&turnLimit=5",
        {
          signal: ctrl.signal,
          headers: {
            "Last-Event-ID":
              mode === "normal resume" ||
              mode === "overlapping reset" ||
              mode === "offline revision"
                ? "1"
                : "100",
          },
        },
      );
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let frames = "";
      const read = async (needle: string) => {
        while (!frames.includes(needle)) {
          const part = await reader.read();
          assert.ok(!part.done);
          frames += decoder.decode(part.value, { stream: true });
        }
      };
      try {
        await read("replay_complete");
        if (buffered) {
          const order = Array.from(
            frames.matchAll(/^event: (.+)$/gm),
            (match) => match[1],
          );
          assert.deepEqual(order, [
            "reset",
            ...Array(5).fill("event"),
            "interaction_request",
            "queue_state",
            "replay_complete",
          ]);
        }
        assert.match(frames, /"headSeq":8[}]/);
        assert.equal(frames.includes("event: reset"), mode !== "normal resume");
        assert.deepEqual(
          Array.from(frames.matchAll(/^id: ([0-9]+)$/gm), (m) => Number(m[1])),
          mode === "normal resume" ? [2, 3, 4, 5, 6, 7, 8] : [4, 5, 6, 7, 8],
        );
        emitEvent({
          kind: "event",
          event: {
            type: "user_message",
            seq: 9,
            ts: new Date().toISOString(),
            id: "next",
            text: "after restart",
          },
        });
        await read("after restart");
        assert.equal(frames.match(/id: 9\n/g)?.length, 1);
      } finally {
        ctrl.abort();
        await reader.cancel().catch(() => {});
        hub.dispose();
      }
    });
  }

  test("a live Codex revision replays the requested window without flooding the SSE queue", async () => {
    const prompt = (seq: number, text: string): UnifiedEvent => ({
      type: "user_message",
      ts: new Date().toISOString(),
      seq,
      id: "msg" + seq,
      text,
    });
    const events = [prompt(1, "stopped")];
    const { hub, emitEvent } = createTestHub(events);
    const { app } = createServer(webDir, hub);
    const ctrl = new AbortController();
    const res = await localRequest(
      app,
      "/api/v1/sessions/codex:demo/events?stream=1&turnLimit=2",
      { signal: ctrl.signal },
    );
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let frames = "";
    const readThrough = async (needle: string) => {
      while (!frames.includes(needle)) {
        const part = await reader.read();
        assert.ok(!part.done);
        frames += decoder.decode(part.value, { stream: true });
      }
    };
    try {
      await readThrough("replay_complete");
      await new Promise<void>((resolve) => setImmediate(resolve));
      frames = "";
      hub.getDriver("codex")!.requiresReplayOnResume = () => true;
      events.splice(
        0,
        events.length,
        prompt(1, "x".repeat(4 * 1024 * 1024)),
        prompt(2, "kept"),
        prompt(3, "edited"),
      );
      emitEvent({ kind: "reset" });
      for (const event of events) {
        emitEvent({ kind: "event", event });
      }
      await readThrough("edited");
      emitEvent({ kind: "event", event: prompt(4, "live append") });
      await readThrough("live append");
      assert.match(frames, /event: reset/);
      assert.deepStrictEqual(
        Array.from(frames.matchAll(/^id: (\d+)$/gm), (m) => Number(m[1])),
        [2, 3, 4],
      );
      frames = "";
      // A second reset arrives during the first snapshot. Only the final
      // generation should remain, including the append before its fetch.
      hub.getDriver("codex")!.requiresReplayOnResume = () => false;
      emitEvent({ kind: "reset" });
      for (const event of events) {
        emitEvent({ kind: "event", event });
      }
      events.splice(1, 2, prompt(2, "restored"));
      emitEvent({ kind: "reset" });
      for (const event of events) {
        emitEvent({ kind: "event", event });
      }
      events.push(prompt(3, "immediate append"));
      emitEvent({ kind: "event", event: events[2] });
      while (
        frames.split("event: reset").length < 3 ||
        !frames.split("event: reset").at(-1)?.includes("immediate append")
      ) {
        const part = await reader.read();
        assert.ok(!part.done);
        frames += decoder.decode(part.value, { stream: true });
      }
      emitEvent({ kind: "event", event: prompt(4, "final marker") });
      await readThrough("final marker");
      const latest = frames.split("event: reset").at(-1)!;
      assert.match(latest, /restored/);
      assert.doesNotMatch(latest, /edited/);
      assert.equal(latest.match(/immediate append/g)?.length, 1);

      // Supersede a snapshot mid-read, then delay the replacement burst as
      // the tailer does when it needs to load a sidecar before publishing.
      frames = "";
      events[2] = prompt(3, "obsolete snapshot");
      const readEvents = hub.getEvents.bind(hub);
      let superseded = false;
      hub.getEvents = async (...args) => {
        const snapshot = await readEvents(...args);
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (!superseded) {
          superseded = true;
          events[2] = prompt(3, "replacement snapshot");
          emitEvent({ kind: "reset" });
          return snapshot;
        }
        hub.getEvents = readEvents;
        for (const event of events) {
          emitEvent({ kind: "event", event });
        }
        const append = prompt(4, "during fetch");
        events.push(append);
        emitEvent({ kind: "event", event: append });
        return snapshot;
      };
      emitEvent({ kind: "reset" });
      await readThrough("during fetch");
      emitEvent({ kind: "event", event: prompt(5, "end marker") });
      await readThrough("end marker");
      assert.equal(frames.match(/event: reset/g)?.length, 2);
      assert.doesNotMatch(frames, /obsolete snapshot/);
      assert.match(frames, /replacement snapshot/);
      assert.deepStrictEqual(
        Array.from(frames.matchAll(/^id: (\d+)$/gm), (m) => Number(m[1])),
        [2, 3, 4, 5],
      );
    } finally {
      ctrl.abort();
      await reader.cancel().catch(() => {});
      hub.dispose();
    }
  });

  test("SSE session stream skips compression and streams initial + live events", async () => {
    const { hub, emitEvent } = createTestHub();
    const { app } = createServer(webDir, hub);

    const abortController = new AbortController();
    const res = await localRequest(
      app,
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

  test("SSE session stream replays >4 MiB history cleanly via cooperative backpressure without evicting active reader", async () => {
    const largeChunkText = "x".repeat(64 * 1024);
    const totalEvents = 80; // ~5.2 MiB > 4 MiB MAX_SSE_QUEUED_BYTES
    const largeEvents = Array.from({ length: totalEvents }, (_, idx) => ({
      seq: idx + 1,
      ts: "2026-12-09T00:00:01.000Z",
      type: "assistant_text" as const,
      id: `a-${idx + 1}`,
      text: largeChunkText,
    }));
    const session: UnifiedSession = {
      id: "codex:large",
      agentId: "codex",
      nativeId: "large",
      title: "Large session",
      cwd: "/tmp/large",
      source: "cli",
      controlMode: "discovered",
      status: "idle",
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
        return nativeId === "large" ? session : undefined;
      },
      async getEvents(nativeId, afterSeq = 0) {
        return nativeId === "large"
          ? largeEvents.filter((e) => e.seq > afterSeq)
          : [];
      },
      startWatching() {},
      stopWatching() {},
    };
    const hub = new SessionHub([driver], { idleGraceMs: 0 });
    const { app } = createServer(webDir, hub);

    const abortController = new AbortController();
    const res = await localRequest(
      app,
      "/api/v1/sessions/codex:large/events?stream=1",
      {
        headers: { accept: "text/event-stream" },
        signal: abortController.signal,
      },
    );
    assert.strictEqual(res.status, 200);

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let sawReplayComplete = false;
    let totalReadBytes = 0;
    let tailWindow = "";
    const deadline = Date.now() + 5000;
    while (!sawReplayComplete && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      totalReadBytes += value.byteLength;
      tailWindow = (tailWindow + decoder.decode(value, { stream: true })).slice(
        -256,
      );
      if (tailWindow.includes("event: replay_complete")) {
        sawReplayComplete = true;
      }
    }

    assert.strictEqual(
      sawReplayComplete,
      true,
      `Expected replay_complete for >4 MiB session, read ${totalReadBytes} bytes`,
    );
    assert.ok(totalReadBytes > 4 * 1024 * 1024);

    abortController.abort();
    await reader.cancel().catch(() => undefined);
    hub.dispose();
  });

  test("SSE local session replay preserves strict liveBuffer ordering across async drain, slices >4 MiB single frames, and evicts stalled readers", async () => {
    // 1) Ordering across async liveBuffer drain + >4 MiB single frame slicing
    //    with supplementary Unicode (surrogate-pair emoji) spanning slice boundaries
    let emitEventCb:
      ((nativeId: string, ev: SessionStreamEvent) => void) | undefined;
    // Place surrogate-pair emoji across multiple 87_381-code-unit slice boundaries
    const hugeSingleText = "🚀z".repeat(1_600_000); // ~4.8M UTF-16 code units, ~8 MiB UTF-8
    const initialEvents = [
      {
        seq: 1,
        ts: "2026-12-14T00:00:01.000Z",
        type: "assistant_text" as const,
        id: "huge-1",
        text: hugeSingleText,
      },
    ];
    const session: UnifiedSession = {
      id: "codex:ordered",
      agentId: "codex",
      nativeId: "ordered",
      title: "Ordered replay",
      cwd: "/tmp/ordered",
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
      createdAt: "2026-12-14T00:00:00.000Z",
      updatedAt: "2026-12-14T00:00:01.000Z",
    };

    let releaseGetEvents!: () => void;
    const getEventsGate = new Promise<void>((resolve) => {
      releaseGetEvents = resolve;
    });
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
        return nativeId === "ordered" ? session : undefined;
      },
      async getEvents(nativeId, afterSeq = 0) {
        if (nativeId !== "ordered") {
          return [];
        }
        await getEventsGate;
        return initialEvents.filter((e) => e.seq > afterSeq);
      },
      startWatching(_onSession, onEvent) {
        emitEventCb = onEvent;
      },
      stopWatching() {
        emitEventCb = undefined;
      },
    };

    const hub = new SessionHub([driver], { idleGraceMs: 0 });
    const { app } = createServer(webDir, hub, {
      podiumSseStallTimeoutMs: 5_000,
    });
    const abortController = new AbortController();
    const resPromise = localRequest(
      app,
      "/api/v1/sessions/codex:ordered/events?stream=1",
      {
        headers: { accept: "text/event-stream" },
        signal: abortController.signal,
      },
    );

    // Wait briefly so subscribeSession is active while getEvents is pending,
    // then buffer several large events (~2.5 MiB) that force an async liveBuffer drain.
    await new Promise((r) => setTimeout(r, 20));
    const medText = "m".repeat(700 * 1024);
    for (const seq of [2, 3, 4]) {
      emitEventCb?.("ordered", {
        kind: "event",
        event: {
          seq,
          ts: "2026-12-14T00:00:02.000Z",
          type: "assistant_text",
          id: `buf-${seq}`,
          text: medText,
        },
      });
    }
    releaseGetEvents();
    // Emit seq 5 & 6 right after releasing so they arrive while liveBuffer is draining.
    setTimeout(() => {
      for (const seq of [5, 6]) {
        emitEventCb?.("ordered", {
          kind: "event",
          event: {
            seq,
            ts: "2026-12-14T00:00:03.000Z",
            type: "assistant_text",
            id: `live-${seq}`,
            text: `live-${seq}`,
          },
        });
      }
    }, 5);

    const res = await resPromise;
    assert.strictEqual(res.status, 200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let seenSeqs: number[] = [];
    let decodedHugeText: string | undefined;
    let partial = "";
    const deadline = Date.now() + 8_000;
    while (seenSeqs.length < 6 && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      partial += decoder.decode(value, { stream: true });
      let idx = partial.indexOf("\n\n");
      while (idx !== -1) {
        const frame = partial.slice(0, idx);
        partial = partial.slice(idx + 2);
        const idMatch = frame.match(/^id:\s*(\d+)/m);
        if (idMatch && frame.includes("event: event")) {
          const seqNum = Number(idMatch[1]);
          seenSeqs.push(seqNum);
          if (seqNum === 1) {
            const dataMatch = frame.match(/^data:\s*(.+)$/m);
            if (dataMatch) {
              decodedHugeText = (JSON.parse(dataMatch[1]) as { text: string })
                .text;
            }
          }
        }
        idx = partial.indexOf("\n\n");
      }
    }

    assert.deepStrictEqual(
      seenSeqs,
      [1, 2, 3, 4, 5, 6],
      "Buffered and live events must arrive strictly in order with zero drops, including >4 MiB single frames",
    );
    assert.strictEqual(
      decodedHugeText,
      hugeSingleText,
      "Oversized single frame with surrogate-pair emoji across slice boundaries must decode intact without replacement characters",
    );
    abortController.abort();
    await reader.cancel().catch(() => undefined);
    hub.dispose();

    // 2) Stalled local reader that never consumes is evicted by sseStallTimeoutMs
    const stallEvents = Array.from({ length: 40 }, (_, idx) => ({
      seq: idx + 1,
      ts: "2026-12-14T00:00:01.000Z",
      type: "assistant_text" as const,
      id: `s-${idx + 1}`,
      text: "s".repeat(128 * 1024),
    }));
    const stallDriver: AgentDriver = {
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
        return [{ ...session, id: "codex:stall", nativeId: "stall" }];
      },
      async getSession(nativeId) {
        return nativeId === "stall"
          ? { ...session, id: "codex:stall", nativeId: "stall" }
          : undefined;
      },
      async getEvents(nativeId) {
        return nativeId === "stall" ? stallEvents : [];
      },
      startWatching() {},
      stopWatching() {},
    };
    const stallHub = new SessionHub([stallDriver], { idleGraceMs: 0 });
    const { app: stallApp } = createServer(webDir, stallHub, {
      podiumSseStallTimeoutMs: 120,
    });
    const stallRes = await localRequest(
      stallApp,
      "/api/v1/sessions/codex:stall/events?stream=1",
      { headers: { accept: "text/event-stream" } },
    );
    assert.strictEqual(stallRes.status, 200);
    // Intentionally do NOT read for 300ms so sseStream.write() stalls past 120ms timeout.
    await new Promise((r) => setTimeout(r, 350));
    const stallReader = stallRes.body!.getReader();
    let ended = false;
    const endDeadline = Date.now() + 2_000;
    while (!ended && Date.now() < endDeadline) {
      const chunk = await stallReader.read().catch(() => ({ done: true }));
      if (chunk.done) {
        ended = true;
      }
    }
    assert.strictEqual(
      ended,
      true,
      "Stalled local replay stream must close after sseStallTimeoutMs",
    );
    stallHub.dispose();

    // 3) Stalled global SSE (/api/v1/events) reader that never consumes is evicted by sseStallTimeoutMs
    let emitGlobalDelta: ((delta: SessionDelta) => void) | undefined;
    const globalStallDriver: AgentDriver = {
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
        return [
          { ...session, id: "codex:global-stall", nativeId: "global-stall" },
        ];
      },
      async getSession(nativeId) {
        return nativeId === "global-stall"
          ? { ...session, id: "codex:global-stall", nativeId: "global-stall" }
          : undefined;
      },
      async getEvents() {
        return [];
      },
      startWatching(onSession) {
        emitGlobalDelta = onSession;
      },
      stopWatching() {
        emitGlobalDelta = undefined;
      },
    };
    const globalStallHub = new SessionHub([globalStallDriver], {
      idleGraceMs: 0,
    });
    const { app: globalStallApp } = createServer(webDir, globalStallHub, {
      podiumSseStallTimeoutMs: 120,
    });
    const warnSpy = mock.method(logger, "warn");
    try {
      const globalStallRes = await localRequest(
        globalStallApp,
        "/api/v1/events",
        { headers: { accept: "text/event-stream" } },
      );
      assert.strictEqual(globalStallRes.status, 200);
      // Queue enough global deltas to fill the stream write buffer without exceeding MAX_SSE_QUEUED_BYTES (4 MiB),
      // then intentionally do NOT consume so write drain stalls past 120ms.
      const paddedTitle = "g".repeat(64 * 1024);
      for (let idx = 0; idx < 16; idx++) {
        emitGlobalDelta?.({
          type: "session_upsert",
          sessionId: "codex:global-stall",
          session: {
            ...session,
            id: "codex:global-stall",
            nativeId: "global-stall",
            title: `${paddedTitle}-${idx}`,
          },
        });
      }
      await new Promise((r) => setTimeout(r, 350));
      const globalStallReader = globalStallRes.body!.getReader();
      let globalEnded = false;
      try {
        const globalEndDeadline = Date.now() + 2_000;
        while (!globalEnded && Date.now() < globalEndDeadline) {
          const remainingMs = Math.max(1, globalEndDeadline - Date.now());
          const chunk = await Promise.race([
            globalStallReader.read().catch(() => ({ done: true as const })),
            new Promise<{ done: false; timedOut: true }>((resolve) =>
              setTimeout(
                () => resolve({ done: false, timedOut: true }),
                remainingMs,
              ),
            ),
          ]);
          if (chunk.done) {
            globalEnded = true;
          } else if ("timedOut" in chunk) {
            break;
          }
        }
      } finally {
        await globalStallReader.cancel().catch(() => undefined);
      }
      assert.strictEqual(
        globalEnded,
        true,
        "Stalled global SSE stream must close after sseStallTimeoutMs",
      );
      assert.ok(
        warnSpy.mock.calls.some((call) =>
          String(call.arguments[0] ?? "").includes(
            "Closing stalled global SSE client after write drain timeout",
          ),
        ),
        "Expected global SSE eviction to be triggered by write drain timeout rather than queue overflow",
      );
    } finally {
      warnSpy.mock.restore();
      globalStallHub.dispose();
    }
  });

  test("SSE cold driver emitting >4 MiB initial history during watchSession does not evict reader and preserves concurrent live events", async function () {
    this.timeout(10_000);
    // Reproduces Codex/Claude/Copilot/Agy cold `watchSession({ emitInitial: true })`
    // emitting >4 MiB of existing history via `onEvent` while `getEvents()` is pending,
    // plus a genuine new event (`seq: 61`) appended before snapshot catch-up finishes.
    let emitEventCb:
      ((nativeId: string, ev: SessionStreamEvent) => void) | undefined;
    const chunkText = "h".repeat(100 * 1024); // ~100 KiB per event -> 60 events ≈ 6 MiB (> 4 MiB cap)
    const historyEvents = Array.from({ length: 60 }, (_, idx) => ({
      seq: idx + 1,
      ts: "2026-12-14T00:00:01.000Z",
      type: "assistant_text" as const,
      id: `hist-${idx + 1}`,
      text: chunkText,
    }));
    const liveEvent61 = {
      seq: 61,
      ts: "2026-12-14T00:00:02.000Z",
      type: "turn_status" as const,
      status: "running" as const,
    };
    const liveEvent62 = {
      seq: 62,
      ts: "2026-12-14T00:00:03.000Z",
      type: "assistant_text" as const,
      id: "live-62",
      text: "l".repeat(120 * 1024),
    };
    const allDiskEvents: Array<
      (typeof historyEvents)[number] | typeof liveEvent61
    > = [...historyEvents];
    let getEventsCalls = 0;

    const coldSession: UnifiedSession = {
      id: "codex:cold-big",
      agentId: "codex",
      nativeId: "cold-big",
      title: "Cold large transcript",
      cwd: "/tmp/cold-big",
      source: "cli",
      controlMode: "discovered",
      status: "idle",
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
      createdAt: "2026-12-14T00:00:00.000Z",
      updatedAt: "2026-12-14T00:00:01.000Z",
    };

    const coldDriver: AgentDriver = {
      id: "codex",
      async probe() {
        return {
          id: "codex",
          displayName: "Codex",
          installed: true,
          storageReadable: true,
          sessionCount: 1,
          capabilities: coldSession.capabilities,
          warnings: [],
        };
      },
      async listSessions() {
        return [coldSession];
      },
      async getSession(nativeId) {
        return nativeId === "cold-big" ? coldSession : undefined;
      },
      async getEvents(nativeId, afterSeq = 0) {
        if (nativeId !== "cold-big") {
          return [];
        }
        getEventsCalls++;
        if (getEventsCalls === 1) {
          // Simulate slow initial snapshot read while watchSession floods onEvent.
          await new Promise((r) => setTimeout(r, 40));
          // Return initial 60 events; liveEvent61 lands right after initial snapshot read
          // so only catch-up or liveBuffer can deliver it.
          const snapshot = allDiskEvents.slice(0, 60);
          allDiskEvents.push(liveEvent61);
          return snapshot.filter((e) => e.seq > afterSeq);
        }
        return allDiskEvents.filter((e) => e.seq > afterSeq);
      },
      watchSession(nativeId) {
        if (nativeId !== "cold-big") {
          return;
        }
        // Emit >6 MiB of existing history + a live event while getEvents() is pending.
        setTimeout(() => {
          for (const ev of historyEvents) {
            emitEventCb?.("cold-big", { kind: "event", event: ev });
          }
          emitEventCb?.("cold-big", { kind: "event", event: liveEvent61 });
        }, 5);
      },
      startWatching(_onSession, onEvent) {
        emitEventCb = onEvent;
      },
      stopWatching() {
        emitEventCb = undefined;
      },
    };

    const hub = new SessionHub([coldDriver], { idleGraceMs: 0 });
    const { app } = createServer(webDir, hub, {
      podiumSseStallTimeoutMs: 5_000,
    });
    const abortController = new AbortController();
    const res = await localRequest(
      app,
      "/api/v1/sessions/codex:cold-big/events?stream=1",
      {
        headers: { accept: "text/event-stream" },
        signal: abortController.signal,
      },
    );
    assert.strictEqual(res.status, 200);

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const seenSeqs: number[] = [];
    const seqsBeforeReplayComplete: number[] = [];
    const seqsAfterReplayComplete: number[] = [];
    let sawReplayComplete = false;
    let emittedDuringReplay = false;
    let partial = "";
    const deadline = Date.now() + 8_000;
    while (
      (!sawReplayComplete || seenSeqs.length < 62) &&
      Date.now() < deadline
    ) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      partial += decoder.decode(value, { stream: true });
      let idx = partial.indexOf("\n\n");
      while (idx !== -1) {
        const frame = partial.slice(0, idx);
        partial = partial.slice(idx + 2);
        if (frame.includes("event: replay_complete")) {
          sawReplayComplete = true;
        } else {
          const idMatch = frame.match(/^id:\s*(\d+)/m);
          if (idMatch && frame.includes("event: event")) {
            const seqNum = Number(idMatch[1]);
            seenSeqs.push(seqNum);
            if (sawReplayComplete) {
              seqsAfterReplayComplete.push(seqNum);
            } else {
              seqsBeforeReplayComplete.push(seqNum);
            }
            // Mid-replay, emit a trailing duplicate (seq 10) AND a brand-new 120 KiB
            // live event (seq 62): previously a near-full snapshot liveBuffer would
            // immediately evict the reader here.
            if (!emittedDuringReplay && seqNum === 10) {
              emittedDuringReplay = true;
              emitEventCb?.("cold-big", {
                kind: "event",
                event: historyEvents[9],
              });
              allDiskEvents.push(liveEvent62);
              emitEventCb?.("cold-big", {
                kind: "event",
                event: liveEvent62,
              });
            }
          }
        }
        idx = partial.indexOf("\n\n");
      }
    }

    assert.strictEqual(sawReplayComplete, true);
    assert.deepStrictEqual(
      seenSeqs,
      Array.from({ length: 62 }, (_, i) => i + 1),
      "Cold driver emitting >4 MiB initial history must not evict reader or drop live events",
    );
    assert.strictEqual(
      seqsBeforeReplayComplete[seqsBeforeReplayComplete.length - 1],
      60,
      "Snapshot replay_complete boundary must remain at initial snapshot head (seq 60)",
    );
    assert.deepStrictEqual(
      seqsAfterReplayComplete,
      [61, 62],
      "Post-snapshot live turn_status (61) and mid-replay live event (62) must arrive after replay_complete",
    );
    assert.ok(
      getEventsCalls >= 2,
      "Expected post-snapshot catch-up getEvents() call after snapshotPhase overflow",
    );

    abortController.abort();
    await reader.cancel().catch(() => undefined);
    hub.dispose();

    // 2) Buffered reset + >4 MiB replacement transcript during snapshotPhase must
    //    replay the complete replacement transcript from seq 1 after emitting reset.
    let resetEmitCb:
      ((nativeId: string, ev: SessionStreamEvent) => void) | undefined;
    const replacementEvents = Array.from({ length: 60 }, (_, idx) => ({
      seq: idx + 1,
      ts: "2026-12-14T00:00:05.000Z",
      type: "assistant_text" as const,
      id: `rep-${idx + 1}`,
      text: chunkText,
    }));
    const resetSession: UnifiedSession = {
      ...coldSession,
      id: "codex:cold-reset",
      nativeId: "cold-reset",
    };
    const resetDriver: AgentDriver = {
      id: "codex",
      async probe() {
        return {
          id: "codex",
          displayName: "Codex",
          installed: true,
          storageReadable: true,
          sessionCount: 1,
          capabilities: resetSession.capabilities,
          warnings: [],
        };
      },
      async listSessions() {
        return [resetSession];
      },
      async getSession(nativeId) {
        return nativeId === "cold-reset" ? resetSession : undefined;
      },
      async getEvents(nativeId, afterSeq = 0) {
        if (nativeId !== "cold-reset") {
          return [];
        }
        if (afterSeq > 0) {
          // Resuming at afterSeq=100 while file was truncated and replaced with 1..60.
          await new Promise((r) => setTimeout(r, 40));
          return [];
        }
        return replacementEvents;
      },
      watchSession(nativeId) {
        if (nativeId !== "cold-reset") {
          return;
        }
        setTimeout(() => {
          resetEmitCb?.("cold-reset", { kind: "reset" });
          for (const ev of replacementEvents) {
            resetEmitCb?.("cold-reset", { kind: "event", event: ev });
          }
        }, 5);
      },
      startWatching(_onSession, onEvent) {
        resetEmitCb = onEvent;
      },
      stopWatching() {
        resetEmitCb = undefined;
      },
    };

    const resetHub = new SessionHub([resetDriver], { idleGraceMs: 0 });
    const { app: resetApp } = createServer(webDir, resetHub, {
      podiumSseStallTimeoutMs: 5_000,
    });
    const resetAbort = new AbortController();
    const resetRes = await localRequest(
      resetApp,
      "/api/v1/sessions/codex:cold-reset/events?stream=1&afterSeq=100",
      {
        headers: { accept: "text/event-stream" },
        signal: resetAbort.signal,
      },
    );
    assert.strictEqual(resetRes.status, 200);
    const resetReader = resetRes.body!.getReader();
    const resetDecoder = new TextDecoder();
    let sawResetFrame = false;
    const postResetSeqs: number[] = [];
    let resetPartial = "";
    const resetDeadline = Date.now() + 8_000;
    while (postResetSeqs.length < 60 && Date.now() < resetDeadline) {
      const { value, done } = await resetReader.read();
      if (done) {
        break;
      }
      resetPartial += resetDecoder.decode(value, { stream: true });
      let idx = resetPartial.indexOf("\n\n");
      while (idx !== -1) {
        const frame = resetPartial.slice(0, idx);
        resetPartial = resetPartial.slice(idx + 2);
        if (frame.includes("event: reset")) {
          sawResetFrame = true;
        } else if (sawResetFrame && frame.includes("event: event")) {
          const idMatch = frame.match(/^id:\s*(\d+)/m);
          if (idMatch) {
            postResetSeqs.push(Number(idMatch[1]));
          }
        }
        idx = resetPartial.indexOf("\n\n");
      }
    }

    assert.strictEqual(sawResetFrame, true);
    assert.deepStrictEqual(
      postResetSeqs,
      Array.from({ length: 60 }, (_, i) => i + 1),
      "Buffered reset with >4 MiB replacement transcript must replay seq 1..60 without gaps",
    );
    resetAbort.abort();
    await resetReader.cancel().catch(() => undefined);
    resetHub.dispose();
  });
});
