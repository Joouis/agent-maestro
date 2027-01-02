import { OpenAPIHono } from "@hono/zod-openapi";
import * as assert from "assert";
import * as fs from "fs/promises";
import * as http from "node:http";
import * as net from "node:net";
import { mock } from "node:test";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

import type { AgentDriver } from "../../agents/driver";
import { SessionHub } from "../../agents/sessionHub";
import {
  AgentControlError,
  type SessionDelta,
  type SessionStreamEvent,
  type UnifiedEvent,
  type UnifiedSession,
  makeFederatedSessionId,
  parseFederatedSessionId,
} from "../../agents/types";
import { registerFleetBundleCommands } from "../../commands/fleetBundleCommands";
import { registerPrivateTunnelCommands } from "../../commands/privateTunnelCommands";
import { devTunnelAddress } from "../../devTunnel";
import { ProxyServer } from "../../server/ProxyServer";
import {
  DevTunnelAccess,
  TunnelAccessError,
  VSCodeTunnelProvider,
} from "../../server/endpoints/devTunnelAccess";
import {
  EndpointManager,
  EndpointOperationError,
  computeNodeIdHash,
  federateSession,
  tunnelProblem,
} from "../../server/endpoints/endpointManager";
import * as transport from "../../server/endpoints/safePeerTransport";
import {
  PeerSseStatusError,
  PeerTransportError,
  safePeerJsonRequest,
  safePeerSseRequest,
} from "../../server/endpoints/safePeerTransport";
import {
  EndpointUrlValidationError,
  PeerSsrfError,
  hasApplicableEnvProxy,
  isBlockedPeerIp,
  isLoopbackHostname,
  normalizeAndValidateEndpointUrl,
} from "../../server/endpoints/urlSafety";
import { isSameOrigin } from "../../server/middleware/originMiddleware";
import * as config from "../../utils/config";
import {
  ENDPOINT_API_KEY_SECRET_PREFIX,
  PODIUM_ENDPOINTS_STATE_KEY,
} from "../../utils/constant";
import { logger } from "../../utils/logger";

const PEER_B_KEY = "peer-b-admin-key-secret-0123456789";
const PRIMARY_KEY = "primary-admin-key-secret-9876543210";

async function findFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to get free port")));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

function createFakeContext(initialNodeId: string) {
  const globalStore = new Map<string, unknown>([
    ["agent-maestro.podiumNodeId", initialNodeId],
  ]);
  const secretStore = new Map<string, string>();
  const listeners = new Set<(e: { key: string }) => void>();
  let secretLocked = false;

  const context = {
    extensionPath: process.cwd(),
    extension: { packageJSON: { version: "3.0.0-test" } },
    subscriptions: [],
    globalState: {
      get: <T>(key: string, defaultValue?: T) =>
        globalStore.has(key) ? (globalStore.get(key) as T) : defaultValue,
      update: async (key: string, value: unknown) => {
        globalStore.set(key, value);
      },
      keys: () => Array.from(globalStore.keys()),
    },
    secrets: {
      get: async (key: string) => {
        if (secretLocked) {
          throw new Error("Keychain locked");
        }
        return secretStore.get(key);
      },
      store: async (key: string, value: string) => {
        if (secretLocked) {
          throw new Error("Keychain locked");
        }
        secretStore.set(key, value);
        for (const cb of listeners) {
          cb({ key });
        }
      },
      delete: async (key: string) => {
        secretStore.delete(key);
        for (const cb of listeners) {
          cb({ key });
        }
      },
      onDidChange: (cb: (e: { key: string }) => void) => {
        listeners.add(cb);
        return { dispose: () => listeners.delete(cb) };
      },
    },
  } as unknown as vscode.ExtensionContext;

  return {
    context,
    globalStore,
    secretStore,
    setSecretLocked(locked: boolean) {
      secretLocked = locked;
    },
  };
}

function createMockDriver(options: {
  workspaceDir: string;
  initialSessions: UnifiedSession[];
  onFork?: (nativeId: string, title?: string) => Promise<UnifiedSession>;
}) {
  const sessions = new Map<string, UnifiedSession>();
  for (const s of options.initialSessions) {
    sessions.set(s.nativeId, { ...s });
  }
  const eventsByNative = new Map<string, UnifiedEvent[]>();
  for (const s of options.initialSessions) {
    eventsByNative.set(s.nativeId, [
      {
        seq: 1,
        ts: "2026-12-11T00:00:01.000Z",
        type: "user_message",
        id: `u-${s.nativeId}`,
        text: `Hello from ${s.title}`,
      },
    ]);
  }
  let onGlobalDelta: ((d: SessionDelta) => void) | undefined;
  let onSessionEv:
    ((nativeId: string, ev: SessionStreamEvent) => void) | undefined;
  let watching = false;

  const driver: AgentDriver = {
    id: "codex",
    async probe() {
      return {
        id: "codex",
        displayName: "Codex",
        installed: true,
        cliAvailable: true,
        cliVersion: "0.175.0",
        storagePath: options.workspaceDir,
        storageReadable: true,
        sessionCount: sessions.size,
        capabilities: {
          discoverSessions: true,
          liveTail: true,
          sendMessage: true,
          steerTurn: true,
          approveInteraction: true,
          interruptTurn: true,
          forkSession: true,
          renameSession: true,
          configureSession: true,
          createSession: true,
        },
        warnings: [],
      };
    },
    async listSessions() {
      return Array.from(sessions.values()).sort((a, b) =>
        b.updatedAt.localeCompare(a.updatedAt),
      );
    },
    async getSession(nativeId) {
      return sessions.get(nativeId);
    },
    async getEvents(nativeId, afterSeq = 0) {
      return (eventsByNative.get(nativeId) ?? []).filter(
        (e) => e.seq > afterSeq,
      );
    },
    async renameSession(nativeId, title) {
      const existing = sessions.get(nativeId);
      if (!existing) {
        throw new AgentControlError("session_not_found", "Session not found");
      }
      const updated = {
        ...existing,
        title,
        updatedAt: new Date().toISOString(),
      };
      sessions.set(nativeId, updated);
      onGlobalDelta?.({
        type: "session_upsert",
        sessionId: updated.id,
        session: updated,
      });
      return updated;
    },
    async forkSession(nativeId, input) {
      if (options.onFork) {
        return options.onFork(nativeId, input.title);
      }
      const source = sessions.get(nativeId);
      if (!source) {
        throw new AgentControlError("session_not_found", "Session not found");
      }
      const forkNativeId = `${nativeId}-fork`;
      const now = new Date().toISOString();
      const forked: UnifiedSession = {
        ...source,
        id: `codex:${forkNativeId}`,
        nativeId: forkNativeId,
        title: input.title ?? `${source.title} (fork)`,
        forkedFrom: source.id,
        createdAt: now,
        updatedAt: now,
      };
      sessions.set(forkNativeId, forked);
      eventsByNative.set(forkNativeId, []);
      onGlobalDelta?.({
        type: "session_upsert",
        sessionId: forked.id,
        session: forked,
      });
      return forked;
    },
    async deleteSession(nativeId) {
      if (!sessions.has(nativeId)) {
        throw new AgentControlError("session_not_found", "Session not found");
      }
      sessions.delete(nativeId);
      eventsByNative.delete(nativeId);
    },
    startWatching(onDelta, onEvent) {
      watching = true;
      onGlobalDelta = onDelta;
      onSessionEv = onEvent;
    },
    stopWatching() {
      watching = false;
      onGlobalDelta = undefined;
      onSessionEv = undefined;
    },
  };

  return {
    driver,
    isWatching: () => watching,
    emitGlobalDelta(delta: SessionDelta) {
      if (delta.type === "session_removed") {
        const native = delta.sessionId.slice("codex:".length);
        sessions.delete(native);
      } else if (delta.session) {
        sessions.set(delta.session.nativeId, delta.session);
      }
      onGlobalDelta?.(delta);
    },
    emitSessionEvent(nativeId: string, ev: SessionStreamEvent) {
      if (ev.kind === "event") {
        const list = eventsByNative.get(nativeId) ?? [];
        list.push(ev.event);
        eventsByNative.set(nativeId, list);
      }
      onSessionEv?.(nativeId, ev);
    },
  };
}

function makeBaseSession(
  nativeId: string,
  title: string,
  cwd: string,
  extra?: Partial<UnifiedSession>,
): UnifiedSession {
  return {
    id: `codex:${nativeId}`,
    agentId: "codex",
    nativeId,
    title,
    cwd,
    source: "cli",
    controlMode: "discovered",
    status: "idle",
    capabilities: {
      discoverSessions: true,
      liveTail: true,
      sendMessage: true,
      steerTurn: true,
      approveInteraction: true,
      interruptTurn: true,
      forkSession: true,
      renameSession: true,
      configureSession: true,
      createSession: true,
    },
    createdAt: "2026-12-11T00:00:00.000Z",
    updatedAt: "2026-12-11T00:01:00.000Z",
    ...extra,
  };
}

async function waitForCondition(
  check: () => boolean,
  timeoutMs = 5_000,
  intervalMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) {
      return;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  assert.fail(`Condition was not satisfied within ${timeoutMs}ms`);
}

suite("Podium Multi-AM Endpoints Test Suite", () => {
  suite("Private Dev Tunnels", () => {
    const origin = "https://preview-33482.usw2.devtunnels.ms";
    const tunnelId = "my-test-123.usw2";
    const auth = "https://global.rel.tunnels.api.visualstudio.com/auth/github";
    const node = {
      nodeId: "22222222-2222-4222-8222-222222222222",
      hostname: "peer",
      version: "3.0.0",
      platform: "darwin",
      pathSeparator: "/",
      protocolVersion: 1,
      authRequired: true,
    };
    test("a server restart waits for an admitted pairing before reloading the peer list", async function () {
      this.timeout(10000);
      const fake = createFakeContext("11111111-1111-4111-8111-111111111111");
      const existing = {
        id: "peer1234",
        name: "Saved",
        baseUrl: "https://saved.example.com",
        enabled: false,
        hasApiKey: true,
      };
      fake.globalStore.set(PODIUM_ENDPOINTS_STATE_KEY, [existing]);
      const port = await findFreePort();
      const queueHome = await fs.mkdtemp(
        path.join(os.tmpdir(), "am-ep-restart-q-"),
      );
      const proxy = new ProxyServer(port, fake.context, {
        hostname: "127.0.0.1",
        queueHome,
      });
      const manager = proxy.getEndpointManager();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let inFlight = false;
      const json = mock.method(
        transport,
        "safePeerJsonRequest",
        async (input: transport.PeerJsonRequestInput) => {
          inFlight = true;
          await gate;
          return {
            target: normalizeAndValidateEndpointUrl(input.baseUrl),
            status: 200,
            headers: { "content-type": "application/json" },
            bodyText: JSON.stringify(
              input.path === "/health" ? { name: "Agent Maestro" } : node,
            ),
          };
        },
      );
      try {
        assert.ok((await proxy.start()).started);
        const add = manager.createEndpoint({
          name: "Added",
          baseUrl: origin,
          apiKey: PEER_B_KEY,
        });
        await waitForCondition(() => inFlight);
        const restart = proxy.restart();
        const denied = assert.rejects(
          manager.deleteEndpoint(existing.id),
          /unavailable/,
        );
        // The owner must retain the port and report 503 while draining rather than an empty list.
        const draining = await fetch(
          "http://127.0.0.1:" + port + "/api/v1/endpoints",
          { headers: { Connection: "close" } },
        );
        assert.strictEqual(draining.status, 503);
        await draining.text();
        release();
        const [created, result] = await Promise.all([add, restart, denied]);
        assert.ok(result.started);
        const persisted = fake.globalStore.get(PODIUM_ENDPOINTS_STATE_KEY) as {
          id: string;
        }[];
        assert.deepStrictEqual(
          persisted.map((peer) => peer.id).sort(),
          [existing.id, created.id].sort(),
        );
        assert.deepStrictEqual(
          manager
            .listPublicEndpoints()
            .map((p) => p.id)
            .sort(),
          [existing.id, created.id].sort(),
        );
      } finally {
        release();
        await proxy.stop();
        json.mock.restore();
        await fs.rm(queueHome, { recursive: true, force: true });
      }
    });

    test("an old discovery probe stops after stop() even if its health response arrives late", async () => {
      const fake = createFakeContext("11111111-1111-4111-8111-111111111111");
      fake.globalStore.set(PODIUM_ENDPOINTS_STATE_KEY, [
        {
          id: "peer1234",
          name: "Remote",
          baseUrl: "http://127.0.0.1:33487",
          enabled: true,
        },
      ]);
      const manager = new EndpointManager({
        context: fake.context,
        getAuthRequired: () => true,
      });
      manager.resume();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const paths: string[] = [];
      let signal: AbortSignal | undefined;
      const json = mock.method(
        transport,
        "safePeerJsonRequest",
        async (input: transport.PeerJsonRequestInput) => {
          paths.push(input.path);
          signal = input.signal;
          await gate;
          return {
            target: normalizeAndValidateEndpointUrl(input.baseUrl),
            status: 200,
            headers: { "content-type": "application/json" },
            bodyText: JSON.stringify(
              input.path === "/health" ? { name: "Agent Maestro" } : node,
            ),
          };
        },
      );
      try {
        const refresh = manager.listAllRemoteSessionsNonBlocking();
        await waitForCondition(() => paths.length > 0);
        await manager.stop();
        release();
        await refresh;
        assert.deepStrictEqual(paths, ["/health"]);
        assert.strictEqual(signal?.aborted, true);
      } finally {
        release();
        await manager.stop();
        json.mock.restore();
      }
    });

    test("recognizes only the forwarded origin or its Podium link, and separates sign-in from HTML and AM errors", () => {
      assert.deepStrictEqual(devTunnelAddress(origin + "/podium/"), {
        origin,
        cluster: "usw2",
        port: 33482,
      });
      for (const url of [
        origin + "?t=1",
        origin + "/podium#fragment",
        origin + "/../podium",
        origin + ".example.com",
        origin.replace("https", "http"),
        origin.replace("33482", "65536"),
        origin.replace("preview", "user@preview"),
        origin + "/other",
      ]) {
        assert.strictEqual(devTunnelAddress(url), undefined);
      }
      const target = normalizeAndValidateEndpointUrl(origin);
      assert.strictEqual(
        tunnelProblem({ target, status: 302, headers: { location: auth } })
          ?.code,
        "tunnel_auth_required",
      );
      assert.strictEqual(
        tunnelProblem({
          target,
          status: 302,
          headers: { location: "/unrelated" },
        }),
        undefined,
      );
      assert.strictEqual(
        tunnelProblem({
          target,
          status: 200,
          headers: { "content-type": "text/html;charset=utf-8" },
        })?.code,
        "tunnel_page",
      );
      assert.strictEqual(
        tunnelProblem({ target, status: 401, headers: {} }, true)?.code,
        "tunnel_auth_required",
      );
      assert.strictEqual(
        tunnelProblem({ target, status: 401, headers: {} }),
        undefined,
      );
      assert.strictEqual(
        tunnelProblem({
          target: normalizeAndValidateEndpointUrl("https://example.org"),
          status: 302,
          headers: { location: auth },
        }),
        undefined,
      );
    });
    test("uses VS Code sign-in only on the management service and requests a single port silently for renewal", async () => {
      const prompts: boolean[] = [];
      const requests: string[] = [];
      let signedIn = true;
      let port = 33482;
      let uri = "https://preview-{port}.usw2.devtunnels.ms/";
      let grantedPort = 33482;
      const tunnel = () => ({
        clusterId: "usw2",
        tunnelId: "my-test-123",
        ports: [{ portNumber: port }],
        endpoints: [{ portUriFormat: uri }],
      });
      const provider = new VSCodeTunnelProvider(
        async (interactive) => {
          prompts.push(interactive);
          return signedIn ? { accessToken: "test-account" } : undefined;
        },
        async (input, opts) => {
          const url = new URL(String(input));
          requests.push(String(url));
          assert.strictEqual(url.protocol, "https:");
          assert.ok(
            [
              "global.rel.tunnels.api.visualstudio.com",
              "usw2.rel.tunnels.api.visualstudio.com",
            ].includes(url.host),
          );
          assert.strictEqual(opts?.redirect, "error");
          assert.strictEqual(
            new Headers(opts?.headers).get("Authorization"),
            "github test-account",
          );
          if (url.pathname === "/tunnels") {
            return Response.json({ value: [{ value: [tunnel()] }] });
          }
          if (url.pathname.includes("/ports/")) {
            assert.strictEqual(
              url.pathname,
              "/tunnels/my-test-123/ports/33482",
            );
            assert.strictEqual(url.searchParams.get("tokenScopes"), "connect");
            return Response.json({
              tunnelId: "my-test-123",
              portNumber: grantedPort,
              accessTokens: { connect: "demo-connect" },
            });
          }
          return Response.json(tunnel());
        },
      );
      const issue = () =>
        provider.issue(origin, tunnelId, new AbortController().signal);
      assert.strictEqual(await provider.find(origin), tunnelId);
      assert.strictEqual((await issue()).token, "demo-connect");
      assert.deepStrictEqual(prompts, [true, false]);
      grantedPort = 9999;
      await assert.rejects(issue, /verify/);
      const grants = () =>
        requests.filter((r) => r.includes("tokenScopes")).length;
      port = 1;
      await assert.rejects(issue, /No active/);
      port = 33482;
      uri = "https://unrelated-{port}.usw2.devtunnels.ms/";
      await assert.rejects(issue, /No active/);
      assert.strictEqual(grants(), 2);
      signedIn = false;
      await assert.rejects(issue, /Sign in or allow Dev Tunnels access/);
      assert.strictEqual(prompts.at(-1), false);
      assert.ok(!requests.some((r) => r.includes("test-account")));
    });
    test("coalesces refresh, ignores late issuance, expires temporary grants and removes rejected grants", async () => {
      let now = 100;
      let count = 0;
      let unblock: (() => void) | undefined;
      const access = new DevTunnelAccess(
        {
          issue: async () => {
            count++;
            if (count === 3) {
              await new Promise<void>((r) => {
                unblock = r;
              });
            }
            return { token: "demo-" + count, expiresAt: now + 120000 };
          },
        },
        () => now,
      );
      access.bind(origin, tunnelId, true);
      const first = await access.ticket(origin);
      assert.ok(first);
      await Promise.all([
        access.ticket(origin, first),
        access.ticket(origin, first),
        access.ticket(origin),
      ]);
      assert.strictEqual(count, 2);
      now += 61000;
      const pending = access.ticket(origin);
      access.remove(origin);
      unblock?.();
      await assert.rejects(pending);
      assert.strictEqual(await access.ticket(origin), undefined);
      access.bind(origin, tunnelId, true);
      now += 600001;
      assert.strictEqual(await access.ticket(origin), undefined);
      assert.throws(() => access.bind(origin, "sample.elsewhere"));
      assert.throws(() => access.bind(origin + "/podium", tunnelId));
    });
    test("pairs once, renews rejected reads and both streams, keeps writes single-shot and retires credentials on URL change", async () => {
      const fake = createFakeContext("11111111-1111-4111-8111-111111111111");
      let now = 1000,
        issued = 0,
        offlineOnce = false,
        failGate = false,
        wrongAdmin = false,
        denyWrite = false,
        writes = 0,
        denyStream = false;
      const manager = new EndpointManager({
        context: fake.context,
        getAuthRequired: () => true,
        now: () => now,
        probeErrorFloorMs: 0,
        upstreamIdleGraceMs: 0,
        reconnectBackoffBaseMs: 10,
        tunnelProvider: {
          issue: async () => {
            if (offlineOnce) {
              offlineOnce = false;
              throw new Error("temporary network interruption");
            }
            return {
              token: "private-grant-" + ++issued,
              expiresAt: now + 120000,
            };
          },
        },
      });
      manager.resume();
      const queries: transport.PeerJsonRequestInput[] = [];
      const streams: transport.PeerSseRequestInput[] = [];
      const json = mock.method(
        transport,
        "safePeerJsonRequest",
        async (input: transport.PeerJsonRequestInput) => {
          queries.push(input);
          const target = normalizeAndValidateEndpointUrl(input.baseUrl);
          const ok = (body: unknown, status = 200) => ({
            target,
            status,
            headers: { "content-type": "application/json" },
            bodyText: JSON.stringify(body),
          });
          const rejected = () => ({
            target,
            status: 302,
            headers: { location: auth },
            bodyText: "",
          });
          if (input.method === "POST") {
            writes++;
            if (denyWrite) {
              return rejected();
            }
          }
          if (input.baseUrl === origin) {
            if (!input.headers?.["X-Tunnel-Authorization"]) {
              return rejected();
            }
            if (failGate && input.path === "/api/v1/agents") {
              failGate = false;
              return rejected();
            }
          }
          if (input.path === "/health") {
            return ok({ name: "Agent Maestro" });
          }
          if (input.path === "/api/v1/podium/node") {
            return wrongAdmin ? ok({ message: "Unauthorized" }, 401) : ok(node);
          }
          return ok([]);
        },
      );
      const sse = mock.method(
        transport,
        "safePeerSseRequest",
        async (input: transport.PeerSseRequestInput) => {
          streams.push(input);
          if (denyStream) {
            denyStream = false;
            throw new PeerSseStatusError(302, { location: auth }, "");
          }
          if (input.path.includes("/sessions/")) {
            return;
          }
          input.onOpen?.(
            { status: 200, headers: {} },
            { pause() {}, resume() {} },
          );
          await new Promise<void>((r) =>
            input.signal?.addEventListener("abort", () => r(), { once: true }),
          );
        },
      );
      try {
        const test = async () =>
          manager.testCandidateEndpoint({
            baseUrl: origin + "/podium",
            apiKey: PEER_B_KEY,
          });
        const challenge = await test();
        assert.ok(!challenge.ok && challenge.code === "tunnel_auth_required");
        assert.strictEqual(issued, 0);
        await manager.setPrivateTunnel(origin, tunnelId);
        const noKey = await manager.testCandidateEndpoint({ baseUrl: origin });
        assert.ok(!noKey.ok && noKey.code === "endpoint_admin_key_required");
        assert.ok(queries.every((q) => q.path === "/health"));
        wrongAdmin = true;
        const invalid = await test();
        assert.ok(!invalid.ok && invalid.code === "endpoint_auth_failed");
        assert.strictEqual(issued, 1);
        wrongAdmin = false;
        const ep = await manager.createEndpoint({
          baseUrl: origin + "/podium",
          name: "Peer",
          apiKey: PEER_B_KEY,
        });
        assert.strictEqual(ep.baseUrl, origin);
        assert.strictEqual(ep.privateTunnel, true);
        assert.ok(
          !JSON.stringify([
            ...fake.globalStore.values(),
            ...fake.secretStore.values(),
            ep,
          ]).includes("private-grant-"),
        );
        assert.ok(!JSON.stringify(ep).includes(tunnelId));
        now += 61000;
        await Promise.all([
          manager.proxyListAgents(ep.id),
          manager.proxyListAgents(ep.id),
        ]);
        assert.strictEqual(issued, 2);
        failGate = true;
        await manager.proxyListAgents(ep.id);
        assert.strictEqual(issued, 3);
        denyStream = true;
        const remoteSessionId = "codex:abc";
        const prepared = await manager.prepareRemoteSessionStream(
          ep.id,
          remoteSessionId,
        );
        await manager.runRemoteSessionStream({
          prepared,
          remoteSessionId,
          afterSeq: 4,
          signal: new AbortController().signal,
          emitFrame: () => assert.fail("unexpected relay error"),
        });
        assert.strictEqual(streams.length, 2);
        assert.strictEqual(streams[1].headers?.["Last-Event-ID"], "4");
        assert.strictEqual(issued, 4);
        now += 61_000;
        offlineOnce = true;
        denyStream = true;
        const off = manager.subscribeFederatedEvents(() => {});
        await waitForCondition(() => streams.length >= 4, 2000);
        assert.strictEqual(offlineOnce, false);
        assert.strictEqual(issued, 6);
        // The global SSE connection stays healthy while a detail probe loses connectivity.
        now += 61_000;
        offlineOnce = true;
        await assert.rejects(
          manager.prepareRemoteSessionStream(ep.id, remoteSessionId),
          /private access/,
        );
        await waitForCondition(
          () =>
            manager.listPublicEndpoints()[0].status === "connected" &&
            issued > 6,
          1500,
        );
        off();
        for (const stream of streams) {
          assert.ok(
            stream.headers?.["X-Tunnel-Authorization"]?.startsWith(
              "tunnel private-grant-",
            ),
          );
          assert.strictEqual(
            stream.headers?.Authorization,
            "Bearer " + PEER_B_KEY,
          );
        }
        denyWrite = true;
        await assert.rejects(
          () =>
            manager.proxyCreateSession(ep.id, {
              agentId: "codex",
              cwd: "/tmp",
              text: "test",
            }),
          /tunnel/,
        );
        assert.strictEqual(writes, 1);
        const beforeDisable = issued;
        await manager.updateEndpoint(ep.id, { enabled: false });
        await assert.rejects(() => manager.proxyListAgents(ep.id));
        assert.strictEqual(issued, beforeDisable);
        await manager.updateEndpoint(ep.id, { enabled: true });
        await manager.proxyListAgents(ep.id);
        assert.strictEqual(issued, beforeDisable + 1);
        await manager.setPrivateTunnel(origin);
        const revoked = await manager.testSavedEndpoint(ep.id);
        assert.ok(!revoked.ok && revoked.code === "tunnel_auth_required");
        assert.ok(!queries.at(-1)?.headers?.["X-Tunnel-Authorization"]);
        await manager.setPrivateTunnel(origin, tunnelId);
        await manager.proxyListAgents(ep.id);
        await manager.updateEndpoint(ep.id, {
          baseUrl: "https://elsewhere.example",
          apiKey: "other-key",
        });
        await manager.proxyListAgents(ep.id);
        for (const q of queries) {
          if (q.path === "/health") {
            assert.ok(!q.headers?.Authorization);
          }
          if (q.baseUrl !== origin) {
            assert.ok(!q.headers?.["X-Tunnel-Authorization"]);
          }
        }
        assert.deepStrictEqual(manager.privateTunnelOrigins(), []);
      } finally {
        manager.stop();
        sse.mock.restore();
        json.mock.restore();
      }
    });

    test("surfaces a throttled non-blocking sign-in prompt on browser silent OBO failures, handles 401/403 re-auth, and recovers when dismissed", async () => {
      let now = 10_000;
      let signedIn = false;
      const sessionCalls: {
        interactive: boolean;
        forceNewSession?: boolean;
      }[] = [];
      let notifyCount = 0;
      const seenReasons: string[] = [];
      let allowHandler: (() => Promise<void>) | undefined;
      let finishPrompt: (() => void) | undefined;
      let onSignedInCount = 0;

      const provider = new VSCodeTunnelProvider(
        async (interactive, forceNewSession) => {
          sessionCalls.push({ interactive, forceNewSession });
          if (interactive) {
            signedIn = true;
          }
          return signedIn ? { accessToken: "test-account" } : undefined;
        },
        async () => Response.json({ value: [] }),
        () => now,
        {
          notifySignIn: async (onAllow, reason) => {
            notifyCount++;
            seenReasons.push(reason);
            allowHandler = onAllow;
            await new Promise<void>((resolve) => {
              finishPrompt = resolve;
            });
          },
        },
      );

      // Background issue() must never trigger interactive prompts.
      await assert.rejects(
        provider.issue(origin, tunnelId, new AbortController().signal),
        { code: "tunnel_sign_in_required" },
      );
      assert.strictEqual(notifyCount, 0);
      assert.deepStrictEqual(sessionCalls, [
        { interactive: false, forceNewSession: undefined },
      ]);

      // First prompt triggers notifySignIn; repeated calls inside the 15s cooldown do not duplicate.
      assert.strictEqual(
        provider.requestSignInPrompt({
          onSignedIn: () => {
            onSignedInCount++;
          },
        }),
        true,
      );
      assert.strictEqual(notifyCount, 1);
      now += 10_000;
      assert.strictEqual(provider.requestSignInPrompt(), false);
      assert.strictEqual(notifyCount, 1);

      // Even if the earlier toast stays pending (collapsed in Notification Center),
      // advancing past the 15s cooldown allows re-surfacing a fresh prompt.
      now += 6_000;
      assert.strictEqual(provider.requestSignInPrompt(), true);
      assert.strictEqual(notifyCount, 2);

      // Dismissing the earlier toast does not disturb cooldown or re-prompting.
      finishPrompt?.();
      await new Promise<void>((resolve) => setImmediate(resolve));
      now += 5_000;
      assert.strictEqual(provider.requestSignInPrompt(), false);
      assert.strictEqual(notifyCount, 2);

      // clearCache (e.g. auth session change) clears cooldown; token_rejected forces a fresh session on click.
      provider.clearCache("github");
      assert.strictEqual(
        provider.requestSignInPrompt({
          reason: "token_rejected",
          onSignedIn: () => {
            onSignedInCount++;
          },
        }),
        true,
      );
      assert.strictEqual(notifyCount, 3);
      assert.deepStrictEqual(seenReasons, [
        "missing_session",
        "missing_session",
        "token_rejected",
      ]);

      // Clicking Re-authenticate runs session(true, true) and invokes onSignedIn.
      const origInfo = vscode.window.showInformationMessage;
      try {
        vscode.window.showInformationMessage = (async () =>
          undefined) as typeof origInfo;
        const callsBeforeReauth = sessionCalls.length;
        const staleReauthClick = allowHandler!;
        await allowHandler?.();
        finishPrompt?.();
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.strictEqual(onSignedInCount, 1);
        assert.deepStrictEqual(sessionCalls.slice(callsBeforeReauth), [
          { interactive: true, forceNewSession: true },
          { interactive: false, forceNewSession: undefined },
        ]);
        assert.deepStrictEqual(await provider.listActive(), []);

        // Clicking an older stale Re-authenticate toast after sign-in already succeeded
        // verifies via silent listActive() and skips a redundant forceNewSession prompt.
        const callsBeforeStaleClick = sessionCalls.length;
        await staleReauthClick();
        assert.strictEqual(onSignedInCount, 2);
        assert.strictEqual(
          sessionCalls
            .slice(callsBeforeStaleClick)
            .some((c) => c.interactive === true),
          false,
        );

        // Port-level 403 rejection: listActive() still returns 200 [], so clicking the
        // CURRENT Re-authenticate toast (no newer interactive sign-in since prompt) MUST
        // still run forceNewSession: true rather than silently succeeding without re-auth.
        now += 20_000;
        let port403SignedIn = 0;
        assert.strictEqual(
          provider.requestSignInPrompt({
            reason: "token_rejected",
            onSignedIn: () => {
              port403SignedIn++;
            },
          }),
          true,
        );
        const callsBeforePort403Click = sessionCalls.length;
        await allowHandler?.();
        finishPrompt?.();
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.strictEqual(port403SignedIn, 1);
        assert.deepStrictEqual(sessionCalls.slice(callsBeforePort403Click), [
          { interactive: true, forceNewSession: true },
          { interactive: false, forceNewSession: undefined },
        ]);

        // Synchronous notifySignIn throw returns false and does not leave cooldown stuck.
        let throwOnce = true;
        const flaky = new VSCodeTunnelProvider(
          async () => undefined,
          async () => Response.json({ value: [] }),
          () => now,
          {
            notifySignIn: () => {
              if (throwOnce) {
                throwOnce = false;
                throw new Error("notification host unavailable");
              }
            },
          },
        );
        assert.strictEqual(flaky.requestSignInPrompt(), false);
        assert.strictEqual(flaky.requestSignInPrompt(), true);
      } finally {
        vscode.window.showInformationMessage = origInfo;
      }
    });

    test("default VS Code sign-in notification surfaces sticky error toast + Accounts badge, handles Allow/cancel/error, and respects canApply", async () => {
      const origGetSession = vscode.authentication.getSession;
      const origInfo = vscode.window.showInformationMessage;
      const origWarn = vscode.window.showWarningMessage;
      const origError = vscode.window.showErrorMessage;
      const sessionOptions: vscode.AuthenticationGetSessionOptions[] = [];
      const infoShown: string[] = [];
      const warnShown: string[] = [];
      const errorShown: string[] = [];
      let interactiveError: Error | undefined;
      let signedInCalls = 0;
      let canApplyCalls = 0;
      let active = true;

      try {
        vscode.authentication.getSession = (async (
          _providerId: string,
          _scopes: readonly string[],
          opts?: vscode.AuthenticationGetSessionOptions,
        ) => {
          sessionOptions.push(opts ?? {});
          if (opts?.createIfNone === true || opts?.forceNewSession) {
            if (interactiveError) {
              throw interactiveError;
            }
            return {
              id: "s1",
              accessToken: "fresh-token",
              account: { id: "a1", label: "octocat" },
              scopes: ["user:email", "read:org"],
            };
          }
          return undefined;
        }) as unknown as typeof origGetSession;
        vscode.window.showInformationMessage = (async (message: string) => {
          infoShown.push(message);
          return undefined;
        }) as typeof origInfo;
        vscode.window.showErrorMessage = (async (
          message: string,
          ...items: unknown[]
        ) => {
          errorShown.push(message);
          return typeof items[0] === "string" ? items[0] : undefined;
        }) as typeof origError;
        vscode.window.showWarningMessage = (async (message: string) => {
          warnShown.push(message);
          return undefined;
        }) as typeof origWarn;

        let now = 100_000;
        const provider = new VSCodeTunnelProvider(
          undefined,
          async () => Response.json({ value: [] }),
          () => now,
        );

        // 1) Missing session: calls quiet consent (createIfNone: false), shows sticky error toast with Allow GitHub Access, runs createIfNone: true on click.
        assert.strictEqual(
          provider.requestSignInPrompt({
            reason: "missing_session",
            canApply: () => {
              canApplyCalls++;
              return active;
            },
            onSignedIn: () => {
              signedInCalls++;
            },
          }),
          true,
        );
        await waitForCondition(() => signedInCalls === 1);
        assert.strictEqual(errorShown.length, 1);
        assert.match(errorShown[0]!, /Private Dev Tunnels/);
        assert.strictEqual(sessionOptions[0]?.createIfNone, false);
        assert.strictEqual(sessionOptions[1]?.createIfNone, true);
        assert.ok(
          infoShown.some((m) =>
            m.includes("GitHub Dev Tunnels sign-in is ready"),
          ),
        );

        // 2) Declining consent / cancelling login stays quiet (no failure warning toast).
        interactiveError = new Error("User did not consent to login.");
        const cancelCallsBefore = sessionOptions.length;
        now += 20_000;
        assert.strictEqual(
          provider.requestSignInPrompt({ reason: "missing_session" }),
          true,
        );
        await waitForCondition(() =>
          sessionOptions
            .slice(cancelCallsBefore)
            .some((opts) => opts.createIfNone === true),
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.strictEqual(warnShown.length, 0);

        // 3) Genuine auth error surfaces warning instead of silent failure.
        interactiveError = new Error("OAuth window blocked");
        now += 20_000;
        assert.strictEqual(
          provider.requestSignInPrompt({ reason: "missing_session" }),
          true,
        );
        await waitForCondition(() => warnShown.length === 1);
        assert.match(warnShown[0]!, /Connect Private Dev Tunnel/);

        // 3b) token_rejected re-auth whose replacement token is STILL rejected warns instead of announcing readiness.
        interactiveError = undefined;
        let rejectedSignedInCalls = 0;
        const rejectingProvider = new VSCodeTunnelProvider(
          undefined,
          async () => new Response("unauthorized", { status: 401 }),
          () => now,
        );
        const infoBeforeRepeat401 = infoShown.length;
        const warnBeforeRepeat401 = warnShown.length;
        now += 20_000;
        assert.strictEqual(
          rejectingProvider.requestSignInPrompt({
            reason: "token_rejected",
            onSignedIn: () => {
              rejectedSignedInCalls++;
            },
          }),
          true,
        );
        await waitForCondition(() => warnShown.length > warnBeforeRepeat401);
        assert.strictEqual(rejectedSignedInCalls, 0);
        assert.strictEqual(infoShown.length, infoBeforeRepeat401);
        assert.match(
          warnShown[warnShown.length - 1]!,
          /still rejected your GitHub token/i,
        );

        // 4) Stopped host (canApply() === false) actually invokes canApply and skips interactive auth + ready toast.
        interactiveError = undefined;
        active = false;
        const callsBefore = sessionOptions.length;
        const canApplyBefore = canApplyCalls;
        now += 20_000;
        assert.strictEqual(
          provider.requestSignInPrompt({
            reason: "token_rejected",
            canApply: () => {
              canApplyCalls++;
              return active;
            },
            onSignedIn: () => {
              signedInCalls++;
            },
          }),
          true,
        );
        await waitForCondition(() => canApplyCalls > canApplyBefore);
        assert.strictEqual(signedInCalls, 1);
        assert.strictEqual(sessionOptions.length, callsBefore);
      } finally {
        vscode.authentication.getSession = origGetSession;
        vscode.window.showInformationMessage = origInfo;
        vscode.window.showWarningMessage = origWarn;
        vscode.window.showErrorMessage = origError;
      }
    });

    test("EndpointManager triggers host sign-in prompt, returns awaitingSignIn, and broadcasts debounced verified tunnel_auth_ready SSE", async () => {
      const fake = createFakeContext("11111111-1111-4111-8111-111111111111");
      let now = 1_000;
      let tokenState: "none" | "rejected" | "valid" = "none";
      const promptReasons: string[] = [];
      let pendingAllow: (() => Promise<void>) | undefined;
      const provider = new VSCodeTunnelProvider(
        async (interactive, forceNewSession) => {
          if (interactive && forceNewSession) {
            tokenState = "valid";
          } else if (interactive && tokenState === "none") {
            tokenState = "valid";
          }
          if (tokenState === "none") {
            return undefined;
          }
          return {
            accessToken: tokenState === "valid" ? "good-token" : "stale-token",
          };
        },
        async (_input, opts) => {
          const authHeader = new Headers(opts?.headers).get("Authorization");
          if (authHeader === "github stale-token") {
            return new Response("unauthorized", { status: 401 });
          }
          return Response.json({ value: [] });
        },
        () => now,
        {
          notifySignIn: async (onAllow, reason) => {
            promptReasons.push(reason);
            pendingAllow = onAllow;
          },
        },
      );
      const manager = new EndpointManager({
        context: fake.context,
        getAuthRequired: () => true,
        probeErrorFloorMs: 0,
        tunnelProvider: provider,
        tunnelAuthReadyDebounceMs: 25,
      });
      manager.resume();
      const readyEvents: Array<{ provider: string }> = [];
      const unsubscribe = manager.subscribeFederatedEvents((frame) => {
        if (frame.event === "tunnel_auth_ready") {
          readyEvents.push(frame.data);
        }
      });
      const origInfo = vscode.window.showInformationMessage;
      const json = mock.method(
        transport,
        "safePeerJsonRequest",
        async (input: transport.PeerJsonRequestInput) => ({
          target: normalizeAndValidateEndpointUrl(input.baseUrl),
          status: 302,
          headers: { location: auth },
          bodyText: "",
        }),
      );
      try {
        vscode.window.showInformationMessage = (async () =>
          undefined) as typeof origInfo;

        // 1) allowSilentTunnelObo: false must never prompt or set awaitingSignIn.
        const noObo = await manager.testCandidateEndpoint(
          { baseUrl: origin, apiKey: PEER_B_KEY },
          { allowSilentTunnelObo: false },
        );
        assert.strictEqual(noObo.ok, false);
        assert.strictEqual(noObo.code, "tunnel_auth_required");
        assert.strictEqual(noObo.awaitingSignIn, undefined);
        assert.deepStrictEqual(promptReasons, []);

        // 2) discoverDevTunnels with missing silent session triggers missing_session prompt.
        await assert.rejects(
          () => manager.discoverDevTunnels(23333),
          (err: unknown) => {
            assert.ok(err instanceof Error);
            assert.strictEqual(
              (err as { code?: string }).code,
              "tunnel_sign_in_required",
            );
            assert.match(err.message, /Allow GitHub Access/);
            return true;
          },
        );
        assert.deepStrictEqual(promptReasons, ["missing_session"]);

        // 2b) Sign-out / unrelated reset while still signed out must NOT emit tunnel_auth_ready.
        manager.resetPrivateAuthentication("github");
        await new Promise((resolve) => setTimeout(resolve, 60));
        assert.strictEqual(readyEvents.length, 0);

        // 3) Clicking Allow + duplicate VS Code onDidChangeSessions resets coalesce into ONE tunnel_auth_ready event.
        await pendingAllow?.();
        manager.resetPrivateAuthentication("github");
        manager.resetPrivateAuthentication("github");
        await waitForCondition(() => readyEvents.length === 1);
        await new Promise((resolve) => setTimeout(resolve, 60));
        assert.deepStrictEqual(readyEvents, [{ provider: "github" }]);
        assert.deepStrictEqual(await manager.discoverDevTunnels(23333), []);

        // 4) Management API 401 triggers token_rejected prompt, sets awaitingSignIn even during cooldown, and preserves 15s prompt cooldown.
        tokenState = "rejected";
        now += 20_000;
        const rejectedTest = await manager.testCandidateEndpoint(
          { baseUrl: origin, apiKey: PEER_B_KEY },
          { allowSilentTunnelObo: true },
        );
        assert.strictEqual(rejectedTest.ok, false);
        assert.strictEqual(rejectedTest.code, "tunnel_sign_in_required");
        assert.strictEqual(rejectedTest.awaitingSignIn, true);
        assert.match(rejectedTest.message, /Re-authenticate GitHub/);
        assert.deepStrictEqual(promptReasons, [
          "missing_session",
          "token_rejected",
        ]);

        // Repeated 401 inside 15s cooldown does NOT re-prompt VS Code, but STILL sets awaitingSignIn: true so UI keeps waiting card.
        await new Promise<void>((resolve) => setImmediate(resolve));
        now += 5_000;
        const repeated401 = await manager.testCandidateEndpoint(
          { baseUrl: origin, apiKey: PEER_B_KEY },
          { allowSilentTunnelObo: true },
        );
        assert.strictEqual(repeated401.ok, false);
        assert.strictEqual(repeated401.code, "tunnel_sign_in_required");
        assert.strictEqual(repeated401.awaitingSignIn, true);
        assert.match(repeated401.message, /Re-authenticate GitHub/);
        assert.strictEqual(promptReasons.length, 2);

        // Reset while token is STILL rejected must not emit tunnel_auth_ready.
        manager.resetPrivateAuthentication("github");
        await new Promise((resolve) => setTimeout(resolve, 60));
        assert.strictEqual(readyEvents.length, 1);

        // Clicking Re-authenticate invokes forceNewSession: true, emits one more tunnel_auth_ready, and restores discovery.
        await pendingAllow?.();
        await waitForCondition(() => readyEvents.length === 2);
        assert.deepStrictEqual(await manager.discoverDevTunnels(23333), []);

        // 5) URL-mode setPrivateTunnel() for a pending origin while signInWanted is active emits tunnel_auth_ready.
        tokenState = "none";
        now += 20_000;
        await assert.rejects(() => manager.discoverDevTunnels(23333));
        await manager.setPrivateTunnel(origin, tunnelId);
        assert.strictEqual(readyEvents.length, 3);

        // 5b) Already-authorized origin with a rejected GitHub token prompts & sets awaitingSignIn
        //     on Admin-authenticated browser tests (allowSilentTunnelObo: true), while non-interactive
        //     tests (allowSilentTunnelObo: false) stay silent without prompting.
        tokenState = "rejected";
        now += 20_000;
        const promptCountBeforeExistingGrant = promptReasons.length;
        const silentExistingGrant = await manager.testCandidateEndpoint(
          { baseUrl: origin, apiKey: PEER_B_KEY },
          { allowSilentTunnelObo: false },
        );
        assert.strictEqual(silentExistingGrant.ok, false);
        assert.strictEqual(silentExistingGrant.code, "tunnel_sign_in_required");
        assert.strictEqual(silentExistingGrant.awaitingSignIn, undefined);
        assert.strictEqual(
          promptReasons.length,
          promptCountBeforeExistingGrant,
        );

        const adminExistingGrant = await manager.testCandidateEndpoint(
          { baseUrl: origin, apiKey: PEER_B_KEY },
          { allowSilentTunnelObo: true },
        );
        assert.strictEqual(adminExistingGrant.ok, false);
        assert.strictEqual(adminExistingGrant.code, "tunnel_sign_in_required");
        assert.strictEqual(adminExistingGrant.awaitingSignIn, true);
        assert.match(adminExistingGrant.message, /Re-authenticate GitHub/);
        assert.strictEqual(
          promptReasons.length,
          promptCountBeforeExistingGrant + 1,
        );
        assert.strictEqual(
          promptReasons[promptReasons.length - 1],
          "token_rejected",
        );

        // 6) Concurrent ensureSignedIn() while notification onAllow is in flight awaits the
        //    shared interactive sign-in promise instead of resolving prematurely on failure.
        let finishInteractive!: (
          session: { accessToken: string } | undefined,
        ) => void;
        let concurrentAllow: (() => Promise<void>) | undefined;
        const concurrentProvider = new VSCodeTunnelProvider(
          async (interactive) => {
            if (!interactive) {
              return undefined;
            }
            return new Promise<{ accessToken: string } | undefined>(
              (resolve) => {
                finishInteractive = resolve;
              },
            );
          },
          async () => Response.json({ value: [] }),
          () => now,
          {
            notifySignIn: async (onAllow) => {
              concurrentAllow = onAllow;
            },
          },
        );
        assert.strictEqual(
          concurrentProvider.requestSignInPrompt({ reason: "missing_session" }),
          true,
        );
        const allowPromise = concurrentAllow!();
        let commandSettled = false;
        const ensurePromise = concurrentProvider.ensureSignedIn().then(
          () => {
            commandSettled = true;
            return "resolved";
          },
          (err: unknown) => {
            commandSettled = true;
            return (err as { code?: string }).code ?? "rejected";
          },
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.strictEqual(
          commandSettled,
          false,
          "ensureSignedIn must wait for the in-flight notification auth",
        );
        // If the in-flight OAuth fails/cancels, ensureSignedIn must reject with tunnel_sign_in_required.
        finishInteractive(undefined);
        await allowPromise;
        assert.strictEqual(await ensurePromise, "tunnel_sign_in_required");

        // Overlapping forced sign-ins share one OAuth prompt when the first succeeds.
        let forcedSessionCalls = 0;
        let finishForced!: (
          session: { accessToken: string } | undefined,
        ) => void;
        const forcedProvider = new VSCodeTunnelProvider(
          async (interactive) => {
            if (!interactive) {
              return undefined;
            }
            forcedSessionCalls++;
            return new Promise<{ accessToken: string } | undefined>(
              (resolve) => {
                finishForced = resolve;
              },
            );
          },
          async () => Response.json({ value: [] }),
          () => now,
        );
        const forced1 = forcedProvider.ensureSignedIn({
          forceNewSession: true,
        });
        const forced2 = forcedProvider.ensureSignedIn({
          forceNewSession: true,
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        finishForced({ accessToken: "fresh-forced-token" });
        await Promise.all([forced1, forced2]);
        assert.strictEqual(
          forcedSessionCalls,
          1,
          "overlapping forced ensureSignedIn calls must share a single OAuth prompt",
        );
      } finally {
        unsubscribe();
        vscode.window.showInformationMessage = origInfo;
        await manager.stop();
        json.mock.restore();
      }
    });

    test("Private Dev Tunnel and Fleet Bundle commands run on WSL/Remote hosts, re-auth rejected tokens, and enforce host file: URIs", async () => {
      const registered = new Map<string, (...args: unknown[]) => unknown>();
      const origRegister = vscode.commands.registerCommand;
      const origInfo = vscode.window.showInformationMessage;
      const origError = vscode.window.showErrorMessage;
      const origQuickPick = vscode.window.showQuickPick;
      const origSaveDialog = vscode.window.showSaveDialog;
      const origOpenDialog = vscode.window.showOpenDialog;
      const infoMessages: string[] = [];
      const errorMessages: string[] = [];
      let quickPickCalls = 0;
      const envDescriptor = Object.getOwnPropertyDescriptor(
        vscode.env,
        "remoteName",
      );
      const ensureCalls: Array<{ forceNewSession?: boolean } | undefined> = [];
      let resetCalls = 0;
      let tokenRejectRemaining = 1;
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-wsl-fleet-"));
      const bundleFile = path.join(tmpDir, "exported.am-fleet.json");
      const fakeProxy = {
        getStatus: () => ({ isRunning: true, port: 23333 }),
        getEndpointManager: () => ({
          multiEndpointEnabled: true,
          resetPrivateAuthentication: () => {
            resetCalls++;
          },
          privateTunnelOrigins: () => [],
          buildFleetBundlePayload: async () => ({
            exportedAt: new Date().toISOString(),
            endpoints: [],
          }),
        }),
      } as unknown as ProxyServer;
      const fakeContext = {
        subscriptions: [] as vscode.Disposable[],
      } as unknown as vscode.ExtensionContext;
      const fakeProvider = {
        ensureSignedIn: async (opts?: { forceNewSession?: boolean }) => {
          ensureCalls.push(opts);
        },
        listActive: async () => {
          if (tokenRejectRemaining > 0) {
            tokenRejectRemaining--;
            throw new TunnelAccessError(
              "tunnel_sign_in_required",
              "rejected",
              "token_rejected",
            );
          }
          return [];
        },
      } as unknown as VSCodeTunnelProvider;

      let saveDialogReturn: vscode.Uri = vscode.Uri.from({
        scheme: "vscode-local",
        path: "/c:/Users/test/wrong-client.am-fleet.json",
      });
      try {
        vscode.commands.registerCommand = (id, fn) => {
          registered.set(id, fn);
          return new vscode.Disposable(() => registered.delete(id));
        };
        vscode.window.showInformationMessage = (async (message: string) => {
          infoMessages.push(message);
          return undefined;
        }) as typeof origInfo;
        vscode.window.showErrorMessage = (async (message: string) => {
          errorMessages.push(message);
          return undefined;
        }) as typeof origError;
        vscode.window.showQuickPick = (async (items: readonly unknown[]) => {
          quickPickCalls++;
          // For each exportFleetBundle run: pick "Export saved remote endpoints only" then "Generate passphrase"
          return quickPickCalls % 2 === 1 ? items[1] : items[0];
        }) as typeof origQuickPick;
        const saveOptions: (vscode.SaveDialogOptions | undefined)[] = [];
        vscode.window.showSaveDialog = (async (
          opts?: vscode.SaveDialogOptions,
        ) => {
          saveOptions.push(opts);
          return saveDialogReturn;
        }) as typeof origSaveDialog;
        vscode.window.showOpenDialog = (async () => [
          vscode.Uri.from({
            scheme: "vscode-local",
            path: "/c:/Users/test/wrong-client.am-fleet.json",
          }),
        ]) as typeof origOpenDialog;

        Object.defineProperty(vscode.env, "remoteName", {
          configurable: true,
          get: () => "wsl",
        });
        assert.strictEqual(vscode.env.remoteName, "wsl");

        const copiedPassphrases: string[] = [];
        registerPrivateTunnelCommands(fakeProxy, fakeContext, fakeProvider);
        registerFleetBundleCommands(fakeProxy, fakeContext, {
          writeText: async (text: string) => {
            copiedPassphrases.push(text);
          },
        });

        // One-click account authorization runs without QuickPick on WSL/Remote and forces re-auth if listActive detects token_rejected.
        await registered.get("agent-maestro.authorizePrivateDevTunnel")!();
        assert.deepStrictEqual(ensureCalls, [
          undefined,
          { forceNewSession: true },
        ]);
        assert.strictEqual(resetCalls, 1);
        assert.ok(
          infoMessages.some((m) =>
            m.includes("GitHub Dev Tunnels sign-in is ready"),
          ),
        );

        // If Dev Tunnels STILL rejects the replacement token after forced re-auth,
        // the command must report an error instead of falsely announcing sign-in is ready.
        tokenRejectRemaining = 2;
        const infoCountBeforeRepeatReject = infoMessages.length;
        const errorCountBeforeRepeatReject = errorMessages.length;
        await registered.get("agent-maestro.authorizePrivateDevTunnel")!();
        assert.strictEqual(resetCalls, 1);
        assert.strictEqual(infoMessages.length, infoCountBeforeRepeatReject);
        assert.strictEqual(
          errorMessages.length,
          errorCountBeforeRepeatReject + 1,
        );
        assert.match(
          errorMessages[errorMessages.length - 1]!,
          /still rejected your GitHub token/i,
        );
        errorMessages.length = 0;

        // Cancelling the progress dialog during verification must skip resetPrivateAuthentication and ready toast.
        const origWithProgress = vscode.window.withProgress;
        try {
          vscode.window.withProgress = (async (
            _options: vscode.ProgressOptions,
            task: (
              progress: vscode.Progress<{
                message?: string;
                increment?: number;
              }>,
              token: vscode.CancellationToken,
            ) => Thenable<unknown>,
          ) => {
            const cts = new vscode.CancellationTokenSource();
            try {
              cts.cancel();
              return await task({ report: () => undefined }, cts.token);
            } finally {
              cts.dispose();
            }
          }) as typeof origWithProgress;
          const infoCountBeforeCancel = infoMessages.length;
          await registered.get("agent-maestro.authorizePrivateDevTunnel")!();
          assert.strictEqual(resetCalls, 1);
          assert.strictEqual(infoMessages.length, infoCountBeforeCancel);
        } finally {
          vscode.window.withProgress = origWithProgress;
        }

        // Fleet export on WSL defaults to host file:// URI and rejects client-side vscode-local:// URI ("Show Local").
        await registered.get("agent-maestro.exportFleetBundle")!();
        assert.strictEqual(saveOptions[0]?.defaultUri?.scheme, "file");
        assert.ok(
          errorMessages.some((m) => m.includes("remote host (wsl) filesystem")),
        );

        // Fleet import on WSL also rejects client-side vscode-local:// URI before reading host fs.
        errorMessages.length = 0;
        await registered.get("agent-maestro.importFleetBundle")!();
        assert.ok(
          errorMessages.some((m) => m.includes("remote host (wsl) filesystem")),
        );

        // Fleet export on WSL succeeds when given a host-side file:// URI (what VS Code's URI transformer passes for remote picks).
        errorMessages.length = 0;
        saveDialogReturn = vscode.Uri.file(bundleFile);
        await registered.get("agent-maestro.exportFleetBundle")!();
        assert.deepStrictEqual(errorMessages, []);
        assert.strictEqual(copiedPassphrases.length, 1);
        assert.ok(copiedPassphrases[0]!.length >= 12);
        const savedStat = await fs.lstat(bundleFile);
        assert.ok(savedStat.isFile() && savedStat.size > 0);
      } finally {
        if (envDescriptor) {
          Object.defineProperty(vscode.env, "remoteName", envDescriptor);
        }
        for (const d of fakeContext.subscriptions) {
          d.dispose();
        }
        vscode.commands.registerCommand = origRegister;
        vscode.window.showInformationMessage = origInfo;
        vscode.window.showErrorMessage = origError;
        vscode.window.showQuickPick = origQuickPick;
        vscode.window.showSaveDialog = origSaveDialog;
        vscode.window.showOpenDialog = origOpenDialog;
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    });
  });
  suite("Peer SSE recovery", () => {
    let manager: EndpointManager;
    let server: http.Server;
    let id: string;
    let streams: number;
    let open: () => void;
    let closeStream: () => void;
    let rejectStream: number;
    let listFailure: number;
    let resetSessionStream: boolean;
    let synced: number;

    setup(async () => {
      streams = 0;
      synced = 0;
      rejectStream = 0;
      listFailure = 0;
      resetSessionStream = false;
      const host = createFakeContext("11111111-1111-4111-8111-111111111111");
      manager = new EndpointManager({
        context: host.context,
        getAuthRequired: () => true,
        sseConnectTimeoutMs: 350,
        upstreamIdleGraceMs: 0,
        reconnectBackoffBaseMs: 200,
      });
      manager.resume();
      server = http.createServer((req, res) => {
        if (req.url?.startsWith("/api/v1/events")) {
          streams++;
          if (rejectStream) {
            res.writeHead(rejectStream).end();
            return;
          }
          closeStream = () => res.end();
          // Ordinary reads are healthy, but the relay has not sent SSE headers.
          open = () => {
            res.writeHead(200, { "Content-Type": "text/event-stream" });
            res.write(": connected\n\n");
          };
          return;
        }
        if (req.url?.includes("/events?")) {
          if (req.url.includes("beforeSeq=")) {
            res
              .writeHead(200, { "Content-Type": "application/json" })
              .end("[]");
            return;
          }
          if (resetSessionStream) {
            req.socket.destroy();
          }
          return;
        }
        res.setHeader("Content-Type", "application/json");
        if (req.url === "/health") {
          res.end(JSON.stringify({ name: "Agent Maestro" }));
        } else if (req.url === "/api/v1/podium/node") {
          res.end(
            JSON.stringify({
              nodeId: "22222222-2222-4222-8222-222222222222",
              hostname: "peer",
              platform: "linux",
              pathSeparator: "/",
              version: "3.0.0",
              protocolVersion: 1,
              authRequired: true,
            }),
          );
        } else if (req.url?.startsWith("/api/v1/sessions")) {
          if (listFailure) {
            res.writeHead(listFailure).end();
            return;
          }
          res.end("[]");
        } else {
          res.writeHead(404);
          res.end();
        }
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const { port } = server.address() as net.AddressInfo;
      const endpoint = await manager.createEndpoint({
        name: "Delayed peer",
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: PEER_B_KEY,
      });
      id = endpoint.id;
    });
    teardown(async () => {
      manager.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    test("a legacy peer can only serve pages without a negotiated generation", async () => {
      const page = { turnLimit: 5, beforeSeq: 8 };
      assert.deepStrictEqual(
        await manager.proxyGetSessionEventsSnapshot(
          id,
          "codex:remote-1",
          0,
          page,
        ),
        [],
      );
      await assert.rejects(
        manager.proxyGetSessionEventsSnapshot(id, "codex:remote-1", 0, {
          ...page,
          generation: "g",
        }),
        { code: "transcript_reset" },
      );
    });

    test("a dispatched interaction gets the mutation deadline and leaves the peer connected on timeout", async () => {
      const request = transport.safePeerJsonRequest;
      const deadlines: number[] = [];
      const json = mock.method(
        transport,
        "safePeerJsonRequest",
        async (
          input: transport.PeerJsonRequestInput,
          options?: Parameters<typeof request>[1],
        ) => {
          if (!input.path.includes("/interactions/")) {
            return request(input, options);
          }
          deadlines.push(input.timeoutMs);
          if (input.path.endsWith("/gateway")) {
            return {
              target: normalizeAndValidateEndpointUrl(input.baseUrl),
              status: 504,
              headers: { "content-type": "text/html" },
              bodyText: "Gateway timeout",
            };
          }
          throw new PeerTransportError("timeout", "Delayed acknowledgement", {
            afterDispatch: true,
          });
        },
      );
      try {
        for (const requestId of ["transport", "gateway"]) {
          await assert.rejects(
            manager.proxyReplyInteraction(id, "codex:remote-1", requestId, {
              kind: "approval",
              decision: "accept",
            }),
            { status: 504, code: "endpoint_outcome_unknown" },
          );
          assert.strictEqual(
            manager.listPublicEndpoints()[0].status,
            "connected",
          );
        }
        assert.deepStrictEqual(deadlines, [75_000, 75_000]);
      } finally {
        json.mock.restore();
      }
    });

    test("dispatched rename, config update, and interrupt get the mutation deadline and leave the peer connected on timeout", async () => {
      const request = transport.safePeerJsonRequest;
      const deadlines: Array<{
        method: string;
        path: string;
        timeoutMs: number;
      }> = [];
      let mode: "transport" | "gateway" = "transport";
      const json = mock.method(
        transport,
        "safePeerJsonRequest",
        async (
          input: transport.PeerJsonRequestInput,
          options?: Parameters<typeof request>[1],
        ) => {
          const isTarget =
            (input.method === "PATCH" &&
              (input.path.endsWith("/sessions/codex%3Aremote-1") ||
                input.path.endsWith("/sessions/codex%3Aremote-1/config"))) ||
            (input.method === "POST" &&
              input.path.endsWith("/sessions/codex%3Aremote-1/interrupt"));
          if (!isTarget) {
            return request(input, options);
          }
          deadlines.push({
            method: input.method ?? "",
            path: input.path,
            timeoutMs: input.timeoutMs,
          });
          if (mode === "gateway") {
            return {
              target: normalizeAndValidateEndpointUrl(input.baseUrl),
              status: 504,
              headers: { "content-type": "text/html" },
              bodyText: "Gateway timeout",
            };
          }
          throw new PeerTransportError("timeout", "Delayed acknowledgement", {
            afterDispatch: true,
          });
        },
      );
      try {
        for (const nextMode of ["transport", "gateway"] as const) {
          mode = nextMode;
          await assert.rejects(
            manager.proxyRenameSession(id, "codex:remote-1", "Renamed"),
            { status: 504, code: "endpoint_outcome_unknown" },
          );
          assert.strictEqual(
            manager.listPublicEndpoints()[0].status,
            "connected",
          );
          await assert.rejects(
            manager.proxyUpdateSessionConfig(id, "codex:remote-1", {
              effort: "high",
            }),
            { status: 504, code: "endpoint_outcome_unknown" },
          );
          assert.strictEqual(
            manager.listPublicEndpoints()[0].status,
            "connected",
          );
          await assert.rejects(
            manager.proxyInterruptTurn(id, "codex:remote-1"),
            { status: 504, code: "endpoint_outcome_unknown" },
          );
          assert.strictEqual(
            manager.listPublicEndpoints()[0].status,
            "connected",
          );
        }
        assert.deepStrictEqual(
          deadlines.map((entry) => entry.timeoutMs),
          [75_000, 75_000, 75_000, 75_000, 75_000, 75_000],
        );
      } finally {
        json.mock.restore();
      }
    });

    test("a session header timeout uses the browser retry path without marking the whole peer offline", async () => {
      const remoteSessionId = "codex:remote-1";
      const prepared = await manager.prepareRemoteSessionStream(
        id,
        remoteSessionId,
      );
      const frames: unknown[] = [];
      await manager.runRemoteSessionStream({
        prepared,
        remoteSessionId,
        afterSeq: 12,
        signal: new AbortController().signal,
        emitFrame: (event, data) => frames.push({ event, data }),
      });
      assert.deepStrictEqual(frames, [
        {
          event: "peer_error",
          data: {
            sessionId: `ep:${id}:${remoteSessionId}`,
            endpointId: id,
            code: "stream_dropped",
            message: "Peer SSE connect timed out after 350ms",
          },
        },
      ]);
      assert.strictEqual(manager.listPublicEndpoints()[0].status, "connected");
    });

    test("a session socket reset before headers uses stream retry even without a global transition", async () => {
      resetSessionStream = true;
      const remoteSessionId = "codex:remote-1";
      const prepared = await manager.prepareRemoteSessionStream(
        id,
        remoteSessionId,
      );
      const frames: unknown[] = [];
      await manager.runRemoteSessionStream({
        prepared,
        remoteSessionId,
        afterSeq: 1,
        signal: new AbortController().signal,
        emitFrame: (_, data) => frames.push(data),
      });
      assert.strictEqual(
        (frames[0] as { code: string }).code,
        "stream_dropped",
      );
      assert.strictEqual(manager.listPublicEndpoints()[0].status, "connected");
    });

    test("a dropped stream and one delayed reconnect recover without announcing an outage", async function () {
      this.timeout(6000);
      const statuses: string[] = [];
      const unsubscribe = manager.subscribeFederatedEvents((frame) => {
        if (frame.event === "endpoint_status") {
          statuses.push(frame.data.status);
        }
        if (frame.event === "endpoint_sessions_sync") {
          synced++;
        }
      });
      await waitForCondition(() => streams === 1);
      open();
      await waitForCondition(() => synced === 1);
      closeStream();
      await waitForCondition(() => streams === 3);
      assert.strictEqual(manager.listPublicEndpoints()[0].status, "connecting");
      open();
      await waitForCondition(() => synced === 2);
      assert.ok(!statuses.includes("unreachable"));
      assert.strictEqual(statuses.at(-1), "connected");
      unsubscribe();
    });

    test("a rejected live stream immediately reports an authentication error", async () => {
      rejectStream = 401;
      const unsubscribe = manager.subscribeFederatedEvents(() => {});
      await waitForCondition(
        () => manager.listPublicEndpoints()[0].status === "auth_error",
        1500,
      );
      assert.strictEqual(streams, 1);
      unsubscribe();
    });

    test("a stream timeout updates an earlier HTTP outage without hiding it", async function () {
      this.timeout(4000);
      const status = () => manager.listPublicEndpoints()[0];
      rejectStream = 503;
      const unsubscribe = manager.subscribeFederatedEvents(() => {});
      await waitForCondition(() => status().status === "unreachable");
      assert.match(status().lastError ?? "", /503/);
      rejectStream = 0;
      await waitForCondition(() => streams >= 3);
      assert.strictEqual(status().status, "unreachable");
      assert.strictEqual(status().lastErrorCode, "stream_dropped");
      assert.match(status().lastError ?? "", /Peer SSE connect timed out/);
      unsubscribe();
    });

    test("a fresh list recovers a transient read error when the global stream stayed live", async () => {
      const status = () => manager.listPublicEndpoints()[0];
      const unsubscribe = manager.subscribeFederatedEvents((event) => {
        if (event.event === "endpoint_sessions_sync") {
          synced++;
        }
      });
      await waitForCondition(() => streams === 1);
      open();
      await waitForCondition(() => synced === 1);
      listFailure = 502;
      await assert.rejects(manager.listRemoteEndpointSessions(id));
      assert.strictEqual(status().status, "unreachable");
      listFailure = 0;
      await manager.listAllRemoteSessionsNonBlocking();
      assert.strictEqual(status().status, "connected");
      assert.strictEqual(status().lastError, undefined);
      assert.strictEqual(streams, 1);
      unsubscribe();
    });

    test("repeated stream timeouts stay visible during automatic retries until headers arrive", async function () {
      this.timeout(6000);
      const status = () => manager.listPublicEndpoints()[0];
      const unsubscribe = manager.subscribeFederatedEvents(() => {});
      await waitForCondition(() => status().status === "unreachable");
      assert.strictEqual(streams, 2);
      assert.strictEqual(status().lastErrorCode, "stream_dropped");
      await waitForCondition(() => streams === 3);
      assert.strictEqual(status().status, "unreachable");
      open();
      await waitForCondition(() => status().status === "connected");
      assert.strictEqual(status().lastError, undefined);
      unsubscribe();
    });

    test("Test retries a backed-off global stream and waits for real headers without duplicating it", async function () {
      this.timeout(6000);
      const status = () => manager.listPublicEndpoints()[0];
      const unsubscribe = manager.subscribeFederatedEvents((frame) => {
        if (frame.event === "endpoint_sessions_sync") {
          synced++;
        }
      });
      await waitForCondition(() => !!status().lastError);
      assert.strictEqual(status().status, "connecting");
      assert.match(status().lastError ?? "", /Peer SSE connect timed out/);
      assert.strictEqual(streams, 1);
      assert.ok((await manager.testSavedEndpoint(id)).ok);
      assert.strictEqual(status().status, "connecting");
      await waitForCondition(() => streams === 2, 1500);
      await manager.listRemoteEndpointSessions(id);
      assert.strictEqual(status().status, "connecting");
      open();
      await waitForCondition(() => synced === 1, 1500);
      assert.strictEqual(status().status, "connected");
      assert.strictEqual(status().lastError, undefined);
      assert.ok((await manager.testSavedEndpoint(id)).ok);
      unsubscribe();
      assert.ok((await manager.testSavedEndpoint(id)).ok);
      assert.strictEqual(streams, 2);
      assert.strictEqual(manager.activeUpstreamSseCount, 0);
    });

    test("a stale probe timeout does not overwrite an endpoint that recovered via upstream SSE", async function () {
      this.timeout(6000);
      const status = () => manager.listPublicEndpoints()[0];
      const request = transport.safePeerJsonRequest;
      let releaseTimeout: (() => void) | undefined;
      const probeWait = new Promise<void>((resolve) => {
        releaseTimeout = resolve;
      });
      let json: ReturnType<typeof mock.method> | undefined;
      const unsubscribe = manager.subscribeFederatedEvents((frame) => {
        if (frame.event === "endpoint_sessions_sync") {
          synced++;
        }
      });
      try {
        // Wait until the first upstream SSE attempt has connected to /api/v1/events
        // (past its handshake) and is waiting for headers.
        await waitForCondition(() => streams === 1, 1500);
        // Intercept only the manual Retry probe's /api/v1/podium/node request so it stalls.
        json = mock.method(
          transport,
          "safePeerJsonRequest",
          async (
            input: transport.PeerJsonRequestInput,
            options?: Parameters<typeof request>[1],
          ) => {
            if (input.path === "/api/v1/podium/node") {
              await probeWait;
              throw new PeerTransportError("timeout", "Probe timed out");
            }
            return request(input, options);
          },
        );
        const probePromise = manager.testSavedEndpoint(id);
        // Upstream SSE recovers and transitions the endpoint to connected before the probe settles.
        open();
        await waitForCondition(
          () => status().status === "connected" && synced === 1,
          1500,
        );
        releaseTimeout?.();
        const result = await probePromise;
        assert.strictEqual(result.ok, false);
        assert.strictEqual(status().status, "connected");
        assert.strictEqual(status().lastError, undefined);
      } finally {
        releaseTimeout?.();
        json?.mock.restore();
        unsubscribe();
      }
    });
  });

  suite("URL Safety, IPv6/IPv4 SSRF, & Composite ID Codec", () => {
    test("rejects blocked IPv4 and IPv6 literals eagerly before dialing", () => {
      const blockedUrls = [
        "http://169.254.169.254:23333",
        "http://0.0.0.0:23333",
        "http://0251.0376.0251.0376/",
        "http://2852039166/",
        "http://100.100.100.200:23333",
        "http://[::ffff:169.254.169.254]:23333",
        "http://[::169.254.169.254]:23333",
        "http://[64:ff9b::a9fe:a9fe]:23333",
        "http://[64:ff9b:1::1]:23333",
        "http://[2002:a9fe:a9fe::1]:23333",
        "http://[2001::1]:23333",
        "http://[fe80::1]:23333",
        "http://[fd00:ec2::254]:23333",
        "http://[::]:23333",
      ];
      for (const u of blockedUrls) {
        assert.throws(
          () => normalizeAndValidateEndpointUrl(u),
          (err: unknown) => err instanceof PeerSsrfError,
          `Expected PeerSsrfError for ${u}`,
        );
      }

      assert.strictEqual(isBlockedPeerIp("127.0.0.1"), false);
      assert.strictEqual(isBlockedPeerIp("::1"), false);
      assert.strictEqual(isBlockedPeerIp("192.168.1.50"), false);
      assert.strictEqual(isBlockedPeerIp("100.64.0.42"), false);
      assert.strictEqual(isBlockedPeerIp("192.88.99.1"), true);
      assert.strictEqual(isBlockedPeerIp("198.18.0.1"), true);
      assert.strictEqual(isBlockedPeerIp("fe80::1%eth0"), true);
    });

    test("rejects pre-parse dot segments, encoded traversal, zone IDs, and credentials", () => {
      const invalidUrls = [
        "http://127.0.0.1:23333/a/../b",
        "http://127.0.0.1:23333/%2e%2e/secret",
        "http://127.0.0.1:23333/foo%2fbar",
        "http://127.0.0.1:23333/foo%5cbar",
        "http://[fe80::1%25eth0]:23333",
        "http://user:pass@127.0.0.1:23333",
        "http://127.0.0.1:23333/?query=1",
        "http://127.0.0.1:23333/#hash",
        "ftp://127.0.0.1:23333",
      ];
      for (const u of invalidUrls) {
        assert.throws(
          () => normalizeAndValidateEndpointUrl(u),
          (err: unknown) => err instanceof EndpointUrlValidationError,
          `Expected EndpointUrlValidationError for ${u}`,
        );
      }

      const norm = normalizeAndValidateEndpointUrl(
        "https://Box.Example.COM:443/am///",
      );
      assert.strictEqual(norm.baseUrl, "https://box.example.com/am");
      assert.strictEqual(norm.isLoopback, false);

      // Loopback edge cases & NO_PROXY host:port / IPv6 bracket matching
      assert.strictEqual(isLoopbackHostname("localhost."), true);
      assert.strictEqual(isLoopbackHostname("app.localhost"), true);
      assert.strictEqual(isLoopbackHostname("app.localhost."), true);
      assert.strictEqual(isLoopbackHostname("notlocalhost"), false);
      // NO_PROXY port matching: matching port bypasses proxy; different port does not.
      assert.strictEqual(
        hasApplicableEnvProxy(norm, {
          HTTPS_PROXY: "http://proxy.corp:8080",
          NO_PROXY: "box.example.com:443",
        }),
        false,
      );
      assert.strictEqual(
        hasApplicableEnvProxy(norm, {
          HTTPS_PROXY: "http://proxy.corp:8080",
          NO_PROXY: ".example.com:443",
        }),
        false,
      );
      assert.strictEqual(
        hasApplicableEnvProxy(norm, {
          HTTPS_PROXY: "http://proxy.corp:8080",
          NO_PROXY: ".example.com:8443",
        }),
        true,
      );
      assert.strictEqual(
        hasApplicableEnvProxy(norm, {
          HTTPS_PROXY: "http://proxy.corp:8080",
        }),
        true,
      );
    });

    test("socket-time DNS pinning rejects dual-homed rebinding without dialing blocked IP", async () => {
      let resolverCalls = 0;
      await assert.rejects(
        () =>
          safePeerJsonRequest(
            {
              baseUrl: "http://rebind.test:23333",
              path: "/health",
              timeoutMs: 2_000,
              maxBodyBytes: 1024,
            },
            {
              dnsResolver: async () => {
                resolverCalls++;
                return [
                  { address: "127.0.0.1", family: 4 },
                  { address: "169.254.169.254", family: 4 },
                ];
              },
            },
          ),
        (err: unknown) =>
          err instanceof PeerTransportError && err.code === "ssrf_blocked",
      );
      assert.strictEqual(resolverCalls, 1);
    });

    test("parses composite federated session IDs safely with colons, %, slashes, Unicode and rejects nested ep:", () => {
      const trickyNative = "a:b/c%20🚀";
      const fed = makeFederatedSessionId("abc12345", `codex:${trickyNative}`);
      const parsed = parseFederatedSessionId(fed);
      assert.deepStrictEqual(parsed, {
        scope: "remote",
        endpointId: "abc12345",
        remoteSessionId: `codex:${trickyNative}`,
      });
      assert.strictEqual(
        parseFederatedSessionId("ep:abc12345:ep:def67890:codex:nested"),
        null,
      );
      assert.strictEqual(parseFederatedSessionId("ep:BAD!:codex:1"), null);
      assert.deepStrictEqual(parseFederatedSessionId("codex:local-1"), {
        scope: "local",
        localSessionId: "codex:local-1",
      });
    });

    test("federateSession rewrites id, forkedFrom, pendingInteractions[*].sessionId and overwrites endpoint fields", () => {
      const raw = makeBaseSession("s1", "Remote", "/repo", {
        forkedFrom: "codex:parent",
        endpointId: "spoofed",
        endpointName: "Spoofed",
        pendingInteractions: [
          {
            requestId: "r1",
            sessionId: "codex:s1",
            ts: "2026-12-11T00:00:00.000Z",
            kind: "command_approval",
            title: "Run tests",
          },
        ],
      });
      const blocked = {
        ...raw,
        externalReplyBlockedReason: "Checking idle status",
        externalReplyUpdateAge: "4m ago",
      };
      const peer = { id: "ep123456", name: "MacBook" };
      assert.strictEqual(
        federateSession(peer, blocked)?.externalReplyBlockedReason,
        undefined,
      );
      assert.strictEqual(
        federateSession(peer, blocked, true)?.externalReplyBlockedReason,
        blocked.externalReplyBlockedReason,
      );
      assert.strictEqual(
        federateSession(peer, blocked)?.externalReplyUpdateAge,
        undefined,
      );
      assert.strictEqual(
        federateSession(peer, blocked, true)?.externalReplyUpdateAge,
        "4m ago",
      );
      raw.externalReplyToken = "private-token";
      raw.externalReplyContext = "a".repeat(64);
      raw.capabilities.replyToExternalSession = true;
      const fed = federateSession({ id: "ep123456", name: "MacBook" }, raw);
      assert.equal(fed?.externalReplyToken, undefined);
      assert.equal(fed?.externalReplyContext, undefined);
      assert.equal(
        federateSession({ id: "ep123456", name: "MacBook" }, raw, true)
          ?.externalReplyContext,
        raw.externalReplyContext,
      );
      assert.equal(fed?.capabilities.replyToExternalSession, undefined);
      assert.equal(
        federateSession({ id: "ep123456", name: "MacBook" }, raw, true)
          ?.externalReplyToken,
        "private-token",
      );
      assert.ok(fed);
      assert.strictEqual(fed.id, "ep:ep123456:codex:s1");
      assert.strictEqual(fed.forkedFrom, "ep:ep123456:codex:parent");
      assert.strictEqual(
        fed.pendingInteractions?.[0]?.sessionId,
        "ep:ep123456:codex:s1",
      );
      assert.strictEqual(fed.endpointId, "ep123456");
      assert.strictEqual(fed.endpointName, "MacBook");
      assert.strictEqual(
        federateSession(
          { id: "ep123456", name: "MacBook" },
          { ...raw, id: "ep:other123:codex:s1" },
        ),
        undefined,
      );
    });
  });

  suite("Origin/Host Guard & Keyless Federation Access", () => {
    let webDir: string;

    setup(async () => {
      webDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-ep-origin-"));
      await fs.writeFile(
        path.join(webDir, "index.html"),
        "<!doctype html><html><body>Podium</body></html>",
      );
    });

    teardown(async () => {
      await fs.rm(webDir, { recursive: true, force: true });
    });

    test("non-owning EndpointManager stays stopped before port ownership, preserves saved peers, and loads them on resume()", async () => {
      const fake = createFakeContext("11111111-1111-4111-8111-111111111111");
      const saved = [
        {
          id: "peer1234",
          name: "Remote",
          baseUrl: "https://peer.example.com",
          enabled: true,
          hasApiKey: true,
        },
      ];
      fake.globalStore.set(PODIUM_ENDPOINTS_STATE_KEY, saved);
      const proxy = new ProxyServer(33478, fake.context, {
        webDistDir: webDir,
        sessionHub: new SessionHub([]),
      });
      proxy.setAdminApiKey(PRIMARY_KEY);
      const app = (proxy as unknown as { app: OpenAPIHono }).app;
      const request = (route: string, body?: object) =>
        app.request("http://127.0.0.1:33478/api/v1/" + route, {
          headers: {
            Host: "127.0.0.1:33478",
            Authorization: "Bearer " + PRIMARY_KEY,
            "Content-Type": "application/json",
          },
          ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
        });
      try {
        const node = await request("podium/node");
        assert.strictEqual(node.status, 200);
        const listBeforeStart = await request("endpoints");
        assert.strictEqual(listBeforeStart.status, 503);
        assert.deepStrictEqual(await (await request("sessions")).json(), []);
        const manager = proxy.getEndpointManager();
        assert.strictEqual(manager.stopped, true);
        assert.strictEqual(manager.multiEndpointEnabled, false);
        assert.deepStrictEqual(manager.listPublicEndpoints(), []);
        const events: string[] = [];
        const off = manager.subscribeFederatedEvents((frame) =>
          events.push(frame.event),
        );
        assert.strictEqual(manager.federatedClientCount, 0);
        assert.strictEqual(manager.activeUpstreamSseCount, 0);
        assert.deepStrictEqual(events, []);
        off();
        await assert.rejects(
          manager.setPrivateTunnel("https://lab-33486.usw2.devtunnels.ms"),
          (error: unknown) =>
            error instanceof Error &&
            "code" in error &&
            error.code === "endpoints_unavailable",
        );
        for (const route of ["endpoints", "endpoints/test"]) {
          const res = await request(route, {
            name: "Peer",
            baseUrl: saved[0].baseUrl,
            apiKey: PEER_B_KEY,
          });
          assert.strictEqual(res.status, 503);
          assert.strictEqual(
            ((await res.json()) as { code: string }).code,
            "endpoints_unavailable",
          );
        }
      } finally {
        await proxy.stop();
      }
      assert.deepStrictEqual(
        fake.globalStore.get(PODIUM_ENDPOINTS_STATE_KEY),
        saved,
      );
      const resumed = new EndpointManager({
        context: fake.context,
        getAuthRequired: () => true,
      });
      try {
        assert.strictEqual(resumed.stopped, true);
        resumed.resume();
        assert.strictEqual(resumed.stopped, false);
        assert.deepStrictEqual(
          resumed.listPublicEndpoints().map((e) => e.id),
          [saved[0].id],
        );
      } finally {
        await resumed.stop();
      }
    });

    test("a waiting window loads the latest saved peers on port handoff", async function () {
      this.timeout(10000);
      const port = await findFreePort();
      const fake = createFakeContext("11111111-1111-4111-8111-111111111111");
      const options = {
        hostname: "127.0.0.1",
        webDistDir: webDir,
        queueHome: webDir,
      };
      const owner = new ProxyServer(port, fake.context, options);
      const waiting = new ProxyServer(port, fake.context, options);
      const saved = [
        {
          id: "peer1234",
          name: "Remote",
          baseUrl: "https://peer.example.com",
          enabled: false,
          hasApiKey: true,
        },
      ];
      const list = async () => {
        const res = await fetch(
          "http://127.0.0.1:" + port + "/api/v1/endpoints",
          { headers: { Connection: "close" } },
        );
        assert.strictEqual(res.status, 200);
        return (await res.json()) as {
          federationAllowed: boolean;
          endpoints: { id: string }[];
        };
      };
      try {
        assert.ok((await owner.start()).started);
        assert.strictEqual((await waiting.start()).started, false);
        assert.strictEqual(waiting.getEndpointManager().stopped, true);
        assert.deepStrictEqual((await list()).endpoints, []);
        assert.strictEqual((await list()).federationAllowed, true);
        const regeneratedId = await owner
          .getEndpointManager()
          .regenerateNodeId();
        fake.globalStore.set(PODIUM_ENDPOINTS_STATE_KEY, saved);
        await owner.stop();
        assert.ok((await waiting.start()).started);
        assert.strictEqual(waiting.getEndpointManager().stopped, false);
        assert.strictEqual(
          waiting.getEndpointManager().getLocalNodeInfo().nodeId,
          regeneratedId,
        );
        assert.strictEqual((await list()).federationAllowed, true);
        assert.deepStrictEqual(
          (await list()).endpoints.map((ep) => ep.id),
          [saved[0].id],
        );
        await waiting.stop();
        assert.strictEqual(waiting.getEndpointManager().stopped, true);
        assert.deepStrictEqual(
          fake.globalStore.get(PODIUM_ENDPOINTS_STATE_KEY),
          saved,
        );
      } finally {
        await waiting.stop();
        await owner.stop();
      }
    });

    test("non-loopback Host accepts valid non-browser Admin Bearer, returns 401 on wrong key, and rejects X-Forwarded-Host/Origin/Cookie/Sec-Fetch/keyless", async () => {
      const fake = createFakeContext("node-origin-test");
      const proxy = new ProxyServer(23333, fake.context, {
        webDistDir: webDir,
        sessionHub: new SessionHub([], { idleGraceMs: 0 }),
      });
      proxy.setAdminApiKey(PEER_B_KEY);
      const app = (proxy as unknown as { app: OpenAPIHono }).app;

      // 1) Valid Admin Bearer on LAN Host -> 200
      const okRes = await app.request(
        "http://192.168.1.50:23333/api/v1/podium/node",
        {
          headers: {
            Host: "192.168.1.50:23333",
            Authorization: `Bearer ${PEER_B_KEY}`,
          },
        },
      );
      assert.strictEqual(okRes.status, 200);

      // 2) Wrong non-empty Admin Bearer on LAN Host -> truthful 401 (not 403 host_not_allowed)
      const wrongRes = await app.request(
        "http://192.168.1.50:23333/api/v1/podium/node",
        {
          headers: {
            Host: "192.168.1.50:23333",
            Authorization: "Bearer wrong-key",
          },
        },
      );
      assert.strictEqual(wrongRes.status, 401);

      // 3) Empty Bearer on LAN Host -> 403 host_not_allowed
      const emptyBearer = await app.request(
        "http://192.168.1.50:23333/api/v1/podium/node",
        {
          headers: {
            Host: "192.168.1.50:23333",
            Authorization: "Bearer ",
          },
        },
      );
      assert.strictEqual(emptyBearer.status, 403);
      assert.strictEqual(
        ((await emptyBearer.json()) as { code?: string }).code,
        "host_not_allowed",
      );

      // 4) Valid Admin Bearer + untrusted X-Forwarded-Host -> 403 host_not_allowed
      const badFwd = await app.request(
        "http://192.168.1.50:23333/api/v1/podium/node",
        {
          headers: {
            Host: "192.168.1.50:23333",
            "X-Forwarded-Host": "evil.attacker.test",
            Authorization: `Bearer ${PEER_B_KEY}`,
          },
        },
      );
      assert.strictEqual(badFwd.status, 403);

      // 5) Valid Admin Bearer + Origin / Cookie / Sec-Fetch-Mode -> 403 host_not_allowed
      const browserHeadersList: Array<Record<string, string>> = [
        { Origin: "http://192.168.1.50:23333" },
        { Cookie: "am_session=abc" },
        { "Sec-Fetch-Mode": "cors" },
      ];
      for (const extraHeaders of browserHeadersList) {
        const res = await app.request(
          "http://192.168.1.50:23333/api/v1/podium/node",
          {
            headers: {
              Host: "192.168.1.50:23333",
              Authorization: `Bearer ${PEER_B_KEY}`,
              ...extraHeaders,
            },
          },
        );
        assert.strictEqual(res.status, 403);
      }

      // 6) Keyless mode on LAN Host -> 403 host_not_allowed
      proxy.setAdminApiKey(null);
      const keylessLan = await app.request(
        "http://192.168.1.50:23333/api/v1/podium/node",
        {
          headers: { Host: "192.168.1.50:23333" },
        },
      );
      assert.strictEqual(keylessLan.status, 403);

      await proxy.stop();
    });

    test("a forwarded Podium requires Admin login before discovery, events or New Chat", async () => {
      const fake = createFakeContext("node-keyless-tunnel");
      const proxy = new ProxyServer(23333, fake.context, {
        webDistDir: webDir,
        sessionHub: new SessionHub([], { idleGraceMs: 0 }),
      });
      const app = (proxy as unknown as { app: OpenAPIHono }).app;
      const base = "http://localhost:23333";
      const host = "abc-23333.usw2.devtunnels.ms";
      const local = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
      const request = (route: string, body?: object, cookie?: string) =>
        app.request(
          base + route,
          {
            headers: {
              Host: "localhost:23333",
              "X-Forwarded-Proto": "https",
              "X-Forwarded-Host": host,
              ...(body ? { "Content-Type": "application/json" } : {}),
              ...(cookie ? { Cookie: cookie } : {}),
            },
            ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
          },
          local,
        );
      try {
        assert.deepStrictEqual(
          await (await request("/api/v1/auth/status")).json(),
          {
            authRequired: true,
            authenticated: false,
            adminKeyConfigured: false,
          },
        );
        for (const route of [
          "/api/v1/sessions",
          "/api/v1/endpoints",
          "/api/v1/events",
          "/api/v1/info",
          "/openapi.json",
        ]) {
          assert.strictEqual((await request(route)).status, 403, route);
        }
        for (const route of [
          "/api/v1/sessions",
          "/api/v1/endpoints",
          "/api/v1/sessions/codex:demo/messages",
          "/api/v1/sessions/codex:demo/reply-status",
        ]) {
          assert.strictEqual((await request(route, {})).status, 403, route);
        }
        const apiKey = "fixture-only-admin-key";
        assert.strictEqual(
          (await request("/api/v1/auth/session", { apiKey })).status,
          403,
        );
        proxy.setAdminApiKey(apiKey);
        assert.strictEqual((await request("/api/v1/sessions")).status, 401);
        const login = await request("/api/v1/auth/session", { apiKey });
        const cookie = login.headers.get("set-cookie")?.split(";")[0];
        assert.ok(cookie);
        assert.strictEqual(
          (await request("/api/v1/sessions", undefined, cookie)).status,
          200,
        );
        proxy.setAdminApiKey(null);
        assert.strictEqual(
          (await request("/api/v1/sessions", undefined, cookie)).status,
          403,
        );
      } finally {
        await proxy.stop();
      }
    });
  });

  suite(
    "Real Two-Server Federation, SSE, Security, & Reciprocal Zero-Idle",
    () => {
      let tmpDir: string;
      let wsA: string;
      let wsB: string;
      let portA: number;
      let portB: number;
      let proxyA: ProxyServer;
      let proxyB: ProxyServer;
      let fakeA: ReturnType<typeof createFakeContext>;
      let fakeB: ReturnType<typeof createFakeContext>;
      let driverA: ReturnType<typeof createMockDriver>;
      let driverB: ReturnType<typeof createMockDriver>;
      let hubA: SessionHub;
      let hubB: SessionHub;
      let outsideA: boolean;
      let outsideB: boolean;
      let writeA: (enabled: boolean) => Promise<void>;

      setup(async () => {
        outsideA = false;
        outsideB = false;
        writeA = async (enabled) => {
          outsideA = enabled;
        };
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-ep-two-"));
        wsA = path.join(tmpDir, "ws-a");
        wsB = path.join(tmpDir, "ws-b");
        await fs.mkdir(wsA, { recursive: true });
        await fs.mkdir(wsB, { recursive: true });
        await fs.writeFile(
          path.join(tmpDir, "index.html"),
          "<!doctype html><html><body>Podium</body></html>",
        );

        portA = await findFreePort();
        portB = await findFreePort();

        fakeA = createFakeContext("11111111-1111-4111-8111-111111111111");
        fakeB = createFakeContext("22222222-2222-4222-8222-222222222222");

        driverA = createMockDriver({
          workspaceDir: wsA,
          initialSessions: [makeBaseSession("local-1", "Local Task", wsA)],
        });
        driverB = createMockDriver({
          workspaceDir: wsB,
          initialSessions: [makeBaseSession("remote-1", "Remote Task", wsB)],
        });

        hubA = new SessionHub([driverA.driver], {
          idleGraceMs: 0,
          queueHome: path.join(tmpDir, "q-home-a"),
        });
        hubB = new SessionHub([driverB.driver], {
          idleGraceMs: 0,
          queueHome: path.join(tmpDir, "q-home-b"),
        });

        proxyA = new ProxyServer(portA, fakeA.context, {
          sessionHub: hubA,
          getAllowOutsideWorkspaceAccess: () => outsideA,
          setAllowOutsideWorkspaceAccess: (enabled) => writeA(enabled),
          webDistDir: tmpDir,
          getWorkspaceFolders: () => [{ name: "ws-a", path: wsA }],
          podiumSseKeepAliveMs: 250,
          endpointManagerOptions: {
            hostname: "host-a",
            upstreamIdleGraceMs: 0,
            probeErrorFloorMs: 0,
            sseIdleTimeoutMs: 2_500,
          },
        });
        proxyA.setAdminApiKey(PRIMARY_KEY);

        proxyB = new ProxyServer(portB, fakeB.context, {
          sessionHub: hubB,
          getCodexHome: () => path.join(tmpDir, "codex-home"),
          getAllowOutsideWorkspaceAccess: () => outsideB,
          setAllowOutsideWorkspaceAccess: async (enabled) => {
            outsideB = enabled;
          },
          webDistDir: tmpDir,
          getWorkspaceFolders: () => [{ name: "ws-b", path: wsB }],
          podiumSseKeepAliveMs: 250,
          endpointManagerOptions: {
            hostname: "host-b",
            upstreamIdleGraceMs: 0,
            probeErrorFloorMs: 0,
            sseIdleTimeoutMs: 2_500,
          },
        });
        proxyB.setAdminApiKey(PEER_B_KEY);

        await proxyA.start();
        await proxyB.start();
      });

      teardown(async function () {
        this.timeout(10_000);
        await proxyA.stop().catch(() => undefined);
        await proxyB.stop().catch(() => undefined);
        await fs.rm(tmpDir, { recursive: true, force: true });
      });

      const authHeadersA = () => ({
        Authorization: `Bearer ${PRIMARY_KEY}`,
        "Content-Type": "application/json",
      });

      const workspaceAccess = (
        body: unknown,
        headers: Record<string, string> = authHeadersA(),
      ) =>
        fetch(
          `http://127.0.0.1:${portA}/api/v1/podium/settings/workspace-access`,
          {
            method: "PATCH",
            headers,
            body: JSON.stringify(body),
          },
        );
      const localAccess = {
        ownerNodeId: "11111111-1111-4111-8111-111111111111",
        allowOutsideWorkspaceAccess: true,
      };

      test("reads the external reply status only at the authenticated owner", async () => {
        const base = `http://127.0.0.1:${portA}/api/v1`;
        const add = await fetch(base + "/endpoints", {
          method: "POST",
          headers: authHeadersA(),
          body: JSON.stringify({
            name: "Host B",
            baseUrl: `http://127.0.0.1:${portB}`,
            apiKey: PEER_B_KEY,
          }),
        });
        assert.equal(add.status, 201);
        const ep = (await add.json()) as { id: string };
        const input = { clientRequestId: "request-1", text: "follow up" };
        const seen: unknown[] = [];
        driverB.driver.getExternalReplyStatus = async (id, lookup) => {
          seen.push([id, lookup]);
          return "queued";
        };
        const path = `ep:${ep.id}:codex:remote-1`;
        const check = () =>
          fetch(
            base + "/sessions/" + encodeURIComponent(path) + "/reply-status",
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify(input),
            },
          );
        const response = await check();
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { status: "queued" });
        proxyB.setAdminApiKey(null);
        const denied = await check();
        assert.equal(denied.status, 502);
        assert.equal(
          ((await denied.json()) as { code: string }).code,
          "endpoint_admin_key_required",
        );
        assert.deepEqual(seen, [["remote-1", input]]);
      });

      test("workspace access can match a configured LAN origin but never a different host or wildcard alone", async () => {
        const origin = "http://192.168.1.50:23333";
        const app = new OpenAPIHono();
        app.patch("/setting", (c) =>
          c.json({
            configured: isSameOrigin(c.req.header("origin")!, c, [origin]),
            wildcard: isSameOrigin(c.req.header("origin")!, c, ["*"]),
          }),
        );
        const check = async (source: string) =>
          (
            await app.request(origin + "/setting", {
              method: "PATCH",
              headers: { origin: source },
            })
          ).json();
        assert.deepStrictEqual(await check(origin), {
          configured: true,
          wildcard: false,
        });
        assert.deepStrictEqual(await check("http://192.168.1.50:34444"), {
          configured: false,
          wildcard: false,
        });
      });

      test("workspace access requires Admin authentication, a matching owner and a strictly typed setting", async () => {
        const json = { "Content-Type": "application/json" };
        const base = `http://127.0.0.1:${portA}`;
        assert.strictEqual(
          (await workspaceAccess(localAccess, json)).status,
          401,
        );
        for (const body of [
          { ...localAccess, allowOutsideWorkspaceAccess: "true" },
          { ...localAccess, other: true },
          { ownerNodeId: localAccess.ownerNodeId },
          { allowOutsideWorkspaceAccess: true },
        ]) {
          assert.strictEqual((await workspaceAccess(body)).status, 400);
        }
        assert.strictEqual(
          (await workspaceAccess({ ...localAccess, ownerNodeId: "different" }))
            .status,
          409,
        );
        const signIn = await fetch(base + "/api/v1/auth/session", {
          method: "POST",
          headers: json,
          body: JSON.stringify({ apiKey: PRIMARY_KEY }),
        });
        const cookie = signIn.headers.get("set-cookie")?.split(";")[0];
        assert.ok(cookie);
        assert.strictEqual(
          (await workspaceAccess(localAccess, { ...json, cookie })).status,
          403,
        );
        assert.strictEqual(
          (
            await workspaceAccess(localAccess, {
              ...json,
              cookie,
              origin: "https://example.invalid",
            })
          ).status,
          403,
        );
        assert.strictEqual(outsideA, false);
        const allowed = await workspaceAccess(localAccess, {
          ...json,
          cookie,
          origin: base,
        });
        assert.strictEqual(allowed.status, 200);
        assert.deepStrictEqual(await allowed.json(), localAccess);
        assert.strictEqual(outsideA, true);
        assert.strictEqual(
          (
            await workspaceAccess({
              ...localAccess,
              allowOutsideWorkspaceAccess: false,
            })
          ).status,
          200,
        );
        assert.strictEqual(outsideA, false);
        proxyA.setAdminApiKey(null);
        assert.strictEqual(
          (await workspaceAccess(localAccess, { ...json, origin: base }))
            .status,
          403,
        );
        assert.strictEqual(outsideA, false);
      });

      test("workspace access accepts a signed-in same-origin forwarded browser and rejects overlapping updates", async () => {
        const origin = `http://127.0.0.1:${portA}`;
        const login = await fetch(origin + "/api/v1/auth/session", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ apiKey: PRIMARY_KEY }),
        });
        const cookie = login.headers.get("set-cookie")?.split(";")[0];
        assert.ok(cookie);
        const headers = {
          "Content-Type": "application/json",
          cookie,
          origin,
          "X-Forwarded-Host": "example-33478.usw2.devtunnels.ms",
          "X-Forwarded-Proto": "https",
          "Sec-Fetch-Site": "same-origin",
        };
        let finish!: () => void;
        let writes = 0;
        writeA = async (enabled) => {
          writes++;
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
          outsideA = enabled;
        };
        const first = workspaceAccess(localAccess, headers);
        try {
          await waitForCondition(() => writes === 1, 1000);
          assert.strictEqual(
            (
              await workspaceAccess({
                ...localAccess,
                allowOutsideWorkspaceAccess: false,
              })
            ).status,
            409,
          );
        } finally {
          finish?.();
        }
        assert.strictEqual((await first).status, 200);
        assert.strictEqual(
          (await workspaceAccess(localAccess, headers)).status,
          200,
        );
        assert.strictEqual(writes, 1);
      });

      test("workspace access only reports success after VS Code applies the change", async () => {
        writeA = async () => {
          throw new Error("test write failure");
        };
        assert.strictEqual((await workspaceAccess(localAccess)).status, 409);
        writeA = async () => {};
        assert.strictEqual((await workspaceAccess(localAccess)).status, 409);
        assert.strictEqual(outsideA, false);
      });

      test("workspace access targets only the paired owner and a blocked preview can be retried", async function () {
        this.timeout(10000);
        const add = await fetch(`http://127.0.0.1:${portA}/api/v1/endpoints`, {
          method: "POST",
          headers: authHeadersA(),
          body: JSON.stringify({
            name: "Owner",
            baseUrl: `http://127.0.0.1:${portB}`,
            apiKey: PEER_B_KEY,
          }),
        });
        assert.strictEqual(add.status, 201);
        const peer = (await add.json()) as { id: string; nodeId: string };
        const id = makeFederatedSessionId(peer.id, "codex:remote-1");
        const report = path.join(tmpDir, "external.md");
        await fs.writeFile(report, "Remote report");
        const preview = () =>
          fetch(
            `http://127.0.0.1:${portA}/api/v1/sessions/${encodeURIComponent(id)}/preview`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({ path: report, ownerNodeId: peer.nodeId }),
            },
          );
        const request = {
          endpointId: peer.id,
          ownerNodeId: peer.nodeId,
          allowOutsideWorkspaceAccess: true,
        };
        assert.strictEqual((await preview()).status, 403);
        assert.strictEqual(
          (
            await workspaceAccess({
              ...request,
              ownerNodeId: localAccess.ownerNodeId,
            })
          ).status,
          409,
        );
        assert.strictEqual(
          (
            await workspaceAccess(request, {
              ...authHeadersA(),
              "X-AM-Peer-Hop": "1",
            })
          ).status,
          400,
        );
        assert.strictEqual(outsideB, false);
        const saved = await workspaceAccess(request);
        assert.strictEqual(saved.status, 200);
        assert.deepStrictEqual(await saved.json(), {
          ownerNodeId: peer.nodeId,
          allowOutsideWorkspaceAccess: true,
        });
        assert.strictEqual(outsideB, true);
        assert.strictEqual(outsideA, false);
        assert.strictEqual((await preview()).status, 200);
        assert.strictEqual(
          (
            await workspaceAccess({
              ...request,
              allowOutsideWorkspaceAccess: false,
            })
          ).status,
          200,
        );
        assert.strictEqual((await preview()).status, 403);
        assert.strictEqual(outsideB, false);
      });

      test("paired owners share the referenced Codex visualization without granting general access", async function () {
        this.timeout(10000);
        const manager = proxyA.getEndpointManager();
        const peer = await manager.createEndpoint({
          name: "Preview peer",
          baseUrl: `http://127.0.0.1:${portB}`,
          apiKey: PEER_B_KEY,
        });
        assert.ok(peer.nodeId);
        await waitForCondition(() =>
          manager.matchesVerifiedOwner(peer.id, peer.nodeId),
        );
        const id = makeFederatedSessionId(peer.id, "codex:remote-1");
        const dir = path.join(
          tmpDir,
          "codex-home",
          "visualizations",
          "2026",
          "12",
          "23",
          "remote-1",
        );
        const file = path.join(dir, "chart.html");
        await fs.mkdir(dir, { recursive: true });
        const content = "<button>Chart</button><script>init()</script>";
        await fs.writeFile(file, content);
        driverB.emitSessionEvent("remote-1", {
          kind: "event",
          event: {
            seq: 2,
            ts: new Date().toISOString(),
            type: "assistant_text",
            phase: "final",
            id: "answer",
            text: `Here it is.\n\n\uE200visualize\uE202${JSON.stringify({ path: file, mode: "wide" })}\uE201`,
          },
        });
        const preview = (extra: object) =>
          fetch(
            `http://127.0.0.1:${portA}/api/v1/sessions/${encodeURIComponent(id)}/preview`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({
                ownerNodeId: peer.nodeId,
                path: file,
                ...extra,
              }),
            },
          );
        const request = { kind: "visualization", messageId: "answer" };
        const result = await preview(request);
        assert.strictEqual(result.status, 200);
        assert.match(result.headers.get("cache-control") ?? "", /no-store/);
        const page = (await result.json()) as { kind: string; content: string };
        assert.strictEqual(page.kind, "visualization");
        assert.strictEqual(page.content, content);
        assert.strictEqual((await preview({})).status, 403);
        assert.strictEqual(
          (await preview({ kind: "visualization" })).status,
          400,
        );
        outsideB = true;
        assert.strictEqual(
          (await preview({ ...request, messageId: "different" })).status,
          403,
        );
      });

      test("cancelling a preview in flight leaves the shared peer verified", async function () {
        this.timeout(10000);
        const manager = proxyA.getEndpointManager();
        const peer = await manager.createEndpoint({
          name: "Preview peer",
          baseUrl: `http://127.0.0.1:${portB}`,
          apiKey: PEER_B_KEY,
        });
        assert.ok(peer.nodeId);
        await waitForCondition(() =>
          manager.matchesVerifiedOwner(peer.id, peer.nodeId),
        );
        const controller = new AbortController();
        const read = driverB.driver.getSession.bind(driverB.driver);
        let reached = false;
        driverB.driver.getSession = async (id) => {
          reached = true;
          controller.abort();
          return read(id);
        };
        await assert.rejects(
          manager.proxySessionPreview(
            peer.id,
            "codex:remote-1",
            { ownerNodeId: peer.nodeId, path: "preview.md" },
            controller.signal,
          ),
        );
        assert.ok(reached);
        assert.ok(manager.matchesVerifiedOwner(peer.id, peer.nodeId));
        assert.strictEqual(
          manager.listPublicEndpoints()[0].status,
          "connected",
        );
      });

      test("keyless direct local previews can read an outside image without granting workspace access", async () => {
        proxyA.setAdminApiKey(null);
        const origin = `http://127.0.0.1:${portA}`;
        const headers = { "Content-Type": "application/json", origin };
        const image = path.join(wsB, "outside.png");
        const png =
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        await fs.writeFile(image, png, "base64");
        const preview = (file: string, ownerNodeId = localAccess.ownerNodeId) =>
          fetch(origin + "/api/v1/sessions/codex:local-1/preview", {
            method: "POST",
            headers,
            body: JSON.stringify({ path: file, ownerNodeId }),
          });
        const result = await preview(image);
        assert.strictEqual(result.status, 200);
        assert.deepStrictEqual(await result.json(), {
          kind: "image",
          mime: "image/png",
          path: await fs.realpath(image),
          content: png,
        });
        await fs.symlink(
          wsB,
          path.join(wsA, "alias"),
          process.platform === "win32" ? "junction" : "dir",
        );
        const linked = await preview("alias/outside.png");
        assert.strictEqual(linked.status, 403);
        assert.strictEqual(
          ((await linked.json()) as { code: string }).code,
          "workspace_forbidden",
        );
        assert.strictEqual((await preview(image, "other")).status, 409);
        const protectedFile = await preview(path.join(tmpDir, ".env.local.md"));
        assert.strictEqual(protectedFile.status, 403);
        assert.strictEqual(
          ((await protectedFile.json()) as { code: string }).code,
          "workspace_forbidden",
        );
        assert.strictEqual(
          (await workspaceAccess(localAccess, headers)).status,
          403,
        );
        const folders = await fetch(
          origin +
            "/api/v1/podium/directories?path=" +
            encodeURIComponent(tmpDir),
          { headers },
        );
        assert.strictEqual(folders.status, 403);
        assert.strictEqual(outsideA, false);
      });

      test("file previews use only the authenticated session owner, including for identical paths", async function () {
        this.timeout(10000);
        const local = "11111111-1111-4111-8111-111111111111";
        const preview = (
          id: string,
          file: string,
          ownerNodeId = local,
          headers: Record<string, string> = authHeadersA(),
        ) =>
          fetch(
            `http://127.0.0.1:${portA}/api/v1/sessions/${encodeURIComponent(id)}/preview`,
            {
              method: "POST",
              headers,
              body: JSON.stringify({ path: file, ownerNodeId }),
            },
          );
        await fs.writeFile(path.join(wsA, "notes.md"), "Local");
        await fs.writeFile(path.join(wsB, "notes.md"), "Peer");
        const id = "codex:local-1";
        assert.strictEqual(
          (
            await preview(id, "notes.md", local, {
              "Content-Type": "application/json",
            })
          ).status,
          401,
        );
        const here = await preview(id, "notes.md");
        assert.strictEqual(here.status, 200);
        assert.match(here.headers.get("cache-control") ?? "", /no-store/);
        assert.strictEqual(
          ((await here.json()) as { content: string }).content,
          "Local",
        );
        const outside = path.join(wsB, "notes.md");
        assert.strictEqual((await preview(id, outside)).status, 200);
        const forwarded = { ...authHeadersA(), "X-Forwarded-Proto": "https" };
        const origin = "http://127.0.0.1:" + portB;
        const settings = config.readConfiguration();
        const cors = mock.method(config, "readConfiguration", () => ({
          ...settings,
          proxyServerCorsOrigins: [origin],
        }));
        try {
          for (const headers of [
            forwarded,
            { ...authHeadersA(), origin },
            { ...authHeadersA(), "X-AM-Peer-Hop": "1" },
          ]) {
            const denied = await preview(id, outside, local, headers);
            assert.strictEqual(denied.status, 403);
            assert.strictEqual(
              ((await denied.json()) as { code: string }).code,
              "preview_outside_workspace",
            );
          }
        } finally {
          cors.mock.restore();
        }
        outsideA = true;
        assert.strictEqual(
          (await preview(id, outside, local, forwarded)).status,
          200,
        );
        outsideA = false;
        assert.strictEqual(
          (await preview("codex:missing", "notes.md")).status,
          404,
        );
        const add = await fetch(`http://127.0.0.1:${portA}/api/v1/endpoints`, {
          method: "POST",
          headers: authHeadersA(),
          body: JSON.stringify({
            name: "Preview peer",
            baseUrl: `http://127.0.0.1:${portB}`,
            apiKey: PEER_B_KEY,
          }),
        });
        assert.strictEqual(add.status, 201);
        const peer = (await add.json()) as { id: string; nodeId: string };
        const remote = makeFederatedSessionId(peer.id, "codex:remote-1");
        assert.strictEqual((await preview(remote, "notes.md")).status, 409);
        const blocked = await preview(
          remote,
          path.join(wsA, "notes.md"),
          peer.nodeId,
        );
        assert.strictEqual(blocked.status, 403);
        const refusal = (await blocked.json()) as {
          code: string;
          message: string;
        };
        assert.strictEqual(refusal.code, "preview_outside_workspace");
        assert.match(
          refusal.message,
          /host-b.*agent-maestro\.allowOutsideWorkspaceAccess/i,
        );
        const there = await preview(remote, "notes.md", peer.nodeId);
        assert.strictEqual(there.status, 200);
        assert.strictEqual(
          ((await there.json()) as { content: string }).content,
          "Peer",
        );
        // The file fits the HTML limit even though JSON escaping takes it over 6 MiB.
        const report = "<pre>" + '"'.repeat(3 * 1024 * 1024) + "</pre>";
        await fs.writeFile(path.join(wsB, "report.html"), report);
        const html = await preview(remote, "report.html", peer.nodeId);
        assert.strictEqual(html.status, 200);
        const page = (await html.json()) as { kind: string; content: string };
        assert.strictEqual(page.kind, "html");
        assert.ok(page.content === report);
        await fs.unlink(path.join(wsB, "notes.md"));
        assert.strictEqual(
          (await preview(remote, "notes.md", peer.nodeId)).status,
          404,
        );
        assert.strictEqual(
          (
            await preview(remote, "notes.md", peer.nodeId, {
              ...authHeadersA(),
              "X-AM-Peer-Hop": "1",
            })
          ).status,
          400,
        );
      });

      test("peer global SSE flushes its opening and heartbeat through a 4 KiB relay buffer", async () => {
        for (const peer of [true, false]) {
          const res = await fetch(
            `http://127.0.0.1:${portA}/api/v1/events?scope=local`,
            {
              headers: {
                ...authHeadersA(),
                ...(peer ? { "X-AM-Peer-Hop": "1" } : {}),
              },
              signal: AbortSignal.timeout(2500),
            },
          );
          assert.strictEqual(res.status, 200);
          const reader = res.body!.getReader();
          try {
            let pending = "";
            for (const name of ["connected", "keep-alive"]) {
              const frameStart = ": " + name;
              while (
                !pending.includes(frameStart) ||
                !pending.slice(pending.indexOf(frameStart)).includes("\n\n")
              ) {
                const { value, done } = await reader.read();
                assert.ok(!done);
                pending += Buffer.from(value!).toString();
              }
              const start = pending.indexOf(frameStart);
              const end = pending.indexOf("\n\n", start);
              const frame = pending.slice(start, end);
              assert.strictEqual(frame.trimEnd(), frameStart);
              if (peer) {
                assert.ok(Buffer.byteLength(frame) >= 4096);
              } else {
                assert.strictEqual(frame, frameStart);
              }
              pending = pending.slice(end + 2);
            }
          } finally {
            await reader.cancel();
          }
        }
      });

      test("full pairing, self-peer/duplicate guards, saved test, rename, fork rewrite, workspaces, 1-hop anti-loop, & URL-change secret protection", async () => {
        // Self-peer rejected
        const selfRes = await fetch(
          `http://127.0.0.1:${portA}/api/v1/endpoints`,
          {
            method: "POST",
            headers: authHeadersA(),
            body: JSON.stringify({
              name: "Self",
              baseUrl: `http://127.0.0.1:${portA}`,
              apiKey: PRIMARY_KEY,
            }),
          },
        );
        assert.strictEqual(selfRes.status, 400);
        assert.strictEqual(
          ((await selfRes.json()) as { code: string }).code,
          "self_endpoint",
        );

        // Wrong key on testCandidate returns ok:false endpoint_auth_failed
        const badTest = await fetch(
          `http://127.0.0.1:${portA}/api/v1/endpoints/test`,
          {
            method: "POST",
            headers: authHeadersA(),
            body: JSON.stringify({
              baseUrl: `http://127.0.0.1:${portB}`,
              apiKey: "wrong-key",
            }),
          },
        );
        assert.strictEqual(badTest.status, 200);
        const badTestBody = (await badTest.json()) as {
          ok: boolean;
          code?: string;
        };
        assert.strictEqual(badTestBody.ok, false);
        assert.strictEqual(badTestBody.code, "endpoint_auth_failed");

        // Add Host B cleanly
        const createRes = await fetch(
          `http://127.0.0.1:${portA}/api/v1/endpoints`,
          {
            method: "POST",
            headers: authHeadersA(),
            body: JSON.stringify({
              name: "Host B",
              baseUrl: `http://127.0.0.1:${portB}`,
              apiKey: PEER_B_KEY,
            }),
          },
        );
        assert.strictEqual(createRes.status, 201);
        const epB = (await createRes.json()) as {
          id: string;
          name: string;
          hasApiKey: boolean;
          nodeId: string;
        };
        assert.strictEqual(epB.hasApiKey, true);
        assert.strictEqual(epB.nodeId, "22222222-2222-4222-8222-222222222222");

        // Secret is stored under revision-keyed secretRef, NEVER in globalState
        const rawGlobal = JSON.stringify(
          Array.from(fakeA.globalStore.entries()),
        );
        assert.ok(
          !rawGlobal.includes(PEER_B_KEY),
          "API key must never appear in globalState",
        );
        const secretKeys = Array.from(fakeA.secretStore.keys()).filter((k) =>
          k.startsWith(`${ENDPOINT_API_KEY_SECRET_PREFIX}${epB.id}.`),
        );
        assert.strictEqual(secretKeys.length, 1);

        // Duplicate baseUrl rejected 409
        const dupUrl = await fetch(
          `http://127.0.0.1:${portA}/api/v1/endpoints`,
          {
            method: "POST",
            headers: authHeadersA(),
            body: JSON.stringify({
              name: "Host B Copy",
              baseUrl: `http://127.0.0.1:${portB}/`,
              apiKey: PEER_B_KEY,
            }),
          },
        );
        assert.strictEqual(dupUrl.status, 409);

        // Saved-endpoint re-test works using SecretStorage
        const savedTest = await fetch(
          `http://127.0.0.1:${portA}/api/v1/endpoints/${epB.id}/test`,
          { method: "POST", headers: authHeadersA() },
        );
        assert.strictEqual(savedTest.status, 200);
        assert.strictEqual(
          ((await savedTest.json()) as { ok: boolean }).ok,
          true,
        );

        // Unified sessions includes Local + Remote with federated ID and endpoint metadata
        const listRes = await fetch(
          `http://127.0.0.1:${portA}/api/v1/sessions`,
          {
            headers: authHeadersA(),
          },
        );
        assert.strictEqual(listRes.status, 200);
        const list = (await listRes.json()) as UnifiedSession[];
        const remoteRow = list.find(
          (s) => s.id === `ep:${epB.id}:codex:remote-1`,
        );
        assert.ok(
          remoteRow,
          "Expected federated remote session in unified list",
        );
        assert.strictEqual(remoteRow.endpointId, epB.id);
        assert.strictEqual(remoteRow.endpointName, "Host B");

        // Rename remote session
        const renameRes = await fetch(
          `http://127.0.0.1:${portA}/api/v1/sessions/${encodeURIComponent(remoteRow.id)}`,
          {
            method: "PATCH",
            headers: authHeadersA(),
            body: JSON.stringify({ title: "Renamed Remote Task" }),
          },
        );
        assert.strictEqual(renameRes.status, 200);
        const renamed = (await renameRes.json()) as UnifiedSession;
        assert.strictEqual(renamed.id, remoteRow.id);
        assert.strictEqual(renamed.title, "Renamed Remote Task");

        // Fork remote session rewrites BOTH session.id AND top-level forkedFrom
        const forkRes = await fetch(
          `http://127.0.0.1:${portA}/api/v1/sessions/${encodeURIComponent(remoteRow.id)}/fork`,
          {
            method: "POST",
            headers: authHeadersA(),
            body: JSON.stringify({ title: "Forked Remote" }),
          },
        );
        assert.strictEqual(forkRes.status, 201);
        const forked = (await forkRes.json()) as {
          session: UnifiedSession;
          forkedFrom: string;
        };
        assert.strictEqual(
          forked.session.id,
          `ep:${epB.id}:codex:remote-1-fork`,
        );
        assert.strictEqual(forked.forkedFrom, remoteRow.id);
        assert.strictEqual(forked.session.forkedFrom, remoteRow.id);

        // Remote workspaces return Host B's workspace (NOT Host A's)
        const wsRes = await fetch(
          `http://127.0.0.1:${portA}/api/v1/podium/workspaces?endpointId=${epB.id}`,
          { headers: authHeadersA() },
        );
        assert.strictEqual(wsRes.status, 200);
        const wsBody = (await wsRes.json()) as {
          vscodeWorkspaces: Array<{ path: string }>;
        };
        assert.strictEqual(wsBody.vscodeWorkspaces[0]?.path, wsB);

        // 1-hop anti-loop rejects X-AM-Peer-Hop: 1 on /endpoints and ep:* routes
        const hopEndpoints = await fetch(
          `http://127.0.0.1:${portA}/api/v1/endpoints`,
          {
            headers: { ...authHeadersA(), "X-AM-Peer-Hop": "1" },
          },
        );
        assert.strictEqual(hopEndpoints.status, 400);
        assert.strictEqual(
          ((await hopEndpoints.json()) as { code: string }).code,
          "peer_hop_forbidden",
        );

        // PATCH changing baseUrl without new apiKey or clearApiKey is rejected 400
        const urlChangeNoKey = await fetch(
          `http://127.0.0.1:${portA}/api/v1/endpoints/${epB.id}`,
          {
            method: "PATCH",
            headers: authHeadersA(),
            body: JSON.stringify({
              baseUrl: `http://127.0.0.1:${portB}/subpath`,
            }),
          },
        );
        assert.strictEqual(urlChangeNoKey.status, 400);
        assert.strictEqual(
          ((await urlChangeNoKey.json()) as { code: string }).code,
          "api_key_required_on_url_change",
        );

        // Locked local SecretStorage fails closed with 503 endpoint_secret_locked
        fakeA.setSecretLocked(true);
        // Evict cache by simulating secret change event
        proxyA.getEndpointManager().handleSecretChange(secretKeys[0]!);
        const lockedRes = await fetch(
          `http://127.0.0.1:${portA}/api/v1/sessions/${encodeURIComponent(remoteRow.id)}`,
          { headers: authHeadersA() },
        );
        assert.strictEqual(lockedRes.status, 503);
        assert.strictEqual(
          ((await lockedRes.json()) as { code: string }).code,
          "endpoint_secret_locked",
        );
        fakeA.setSecretLocked(false);

        // Delete removes secret and returns 404 endpoint_not_found on stale session ID
        const delRes = await fetch(
          `http://127.0.0.1:${portA}/api/v1/endpoints/${epB.id}`,
          { method: "DELETE", headers: authHeadersA() },
        );
        assert.strictEqual(delRes.status, 200);
        assert.strictEqual(fakeA.secretStore.size, 0);
        const afterDel = await fetch(
          `http://127.0.0.1:${portA}/api/v1/sessions/${encodeURIComponent(remoteRow.id)}`,
          { headers: authHeadersA() },
        );
        assert.strictEqual(afterDel.status, 404);
        assert.strictEqual(
          ((await afterDel.json()) as { code: string }).code,
          "endpoint_not_found",
        );
      });

      test("reciprocal A <-> B zero-idle release, ?scope=local browser Away Mode safety, & live SSE teardown on Admin key change", async () => {
        // Pair A -> B AND B -> A
        const addB = await fetch(`http://127.0.0.1:${portA}/api/v1/endpoints`, {
          method: "POST",
          headers: authHeadersA(),
          body: JSON.stringify({
            name: "Host B",
            baseUrl: `http://127.0.0.1:${portB}`,
            apiKey: PEER_B_KEY,
          }),
        });
        assert.strictEqual(addB.status, 201);
        const epB = (await addB.json()) as { id: string };

        const addA = await fetch(`http://127.0.0.1:${portB}/api/v1/endpoints`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${PEER_B_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            name: "Host A",
            baseUrl: `http://127.0.0.1:${portA}`,
            apiKey: PRIMARY_KEY,
          }),
        });
        assert.strictEqual(addA.status, 201);

        // Initially zero browsers -> zero upstream SSEs and zero driver watchers on both hosts
        assert.strictEqual(
          proxyA.getEndpointManager().activeUpstreamSseCount,
          0,
        );
        assert.strictEqual(
          proxyB.getEndpointManager().activeUpstreamSseCount,
          0,
        );
        assert.strictEqual(driverA.isWatching(), false);
        assert.strictEqual(driverB.isWatching(), false);

        // Browser tab with ?scope=local (NO X-AM-Peer-Hop) counts as interactive for Away Mode,
        // but does NOT open upstream peer SSE connections.
        const scopeCtrl = new AbortController();
        const scopeStream = safePeerSseRequest({
          baseUrl: `http://127.0.0.1:${portA}`,
          path: "/api/v1/events?scope=local",
          headers: { Authorization: `Bearer ${PRIMARY_KEY}` },
          connectTimeoutMs: 3_000,
          idleTimeoutMs: 5_000,
          maxFrameBytes: 64 * 1024,
          signal: scopeCtrl.signal,
          onFrame: () => {},
        });
        await waitForCondition(() => hubA.interactiveGlobalClientCount === 1);
        assert.strictEqual(hubA.peerGlobalClientCount, 0);
        assert.strictEqual(
          proxyA.getEndpointManager().activeUpstreamSseCount,
          0,
        );
        scopeCtrl.abort();
        await scopeStream;
        await waitForCondition(() => hubA.interactiveGlobalClientCount === 0);

        // Open a real interactive federated browser tab on A -> A connects to B (as peer on B!),
        // B keeps watching locally, B does NOT open upstream to A (0 interactive browsers on B).
        const receivedEvents: string[] = [];
        const tabCtrl = new AbortController();
        const tabStream = safePeerSseRequest({
          baseUrl: `http://127.0.0.1:${portA}`,
          path: "/api/v1/events",
          headers: { Authorization: `Bearer ${PRIMARY_KEY}` },
          connectTimeoutMs: 3_000,
          idleTimeoutMs: 5_000,
          maxFrameBytes: 128 * 1024,
          signal: tabCtrl.signal,
          onFrame: (frame) => {
            receivedEvents.push(frame.event);
          },
        });

        await waitForCondition(
          () =>
            proxyA.getEndpointManager().activeUpstreamSseCount === 1 &&
            hubB.peerGlobalClientCount === 1 &&
            receivedEvents.includes("endpoint_sessions_sync"),
        );
        assert.strictEqual(hubB.interactiveGlobalClientCount, 0);
        assert.strictEqual(
          proxyB.getEndpointManager().activeUpstreamSseCount,
          0,
        );
        assert.strictEqual(driverA.isWatching(), true);
        assert.strictEqual(driverB.isWatching(), true);

        // Live delta on B flows to A's browser with federated ID
        let liveDeltaReceived = false;
        const tab2Ctrl = new AbortController();
        const tab2Events: Array<{ event: string; data: string }> = [];
        const tab2Stream = safePeerSseRequest({
          baseUrl: `http://127.0.0.1:${portA}`,
          path: "/api/v1/events",
          headers: { Authorization: `Bearer ${PRIMARY_KEY}` },
          connectTimeoutMs: 3_000,
          idleTimeoutMs: 5_000,
          maxFrameBytes: 128 * 1024,
          signal: tab2Ctrl.signal,
          onFrame: (frame) => {
            tab2Events.push({ event: frame.event, data: frame.data });
            if (
              frame.event === "session_upsert" &&
              frame.data.includes(`ep:${epB.id}:codex:live-2`)
            ) {
              liveDeltaReceived = true;
            }
          },
        });
        // New tab receives mandatory bootstrap endpoint_sessions_sync immediately
        await waitForCondition(() =>
          tab2Events.some((e) => e.event === "endpoint_sessions_sync"),
        );

        driverB.emitGlobalDelta({
          type: "session_upsert",
          sessionId: "codex:live-2",
          session: makeBaseSession("live-2", "Live From B", wsB),
        });
        await waitForCondition(() => liveDeltaReceived);

        // Rotating A's Admin API key immediately closes open SSE streams on A
        let tabClosedByServer = false;
        const tabDone = tabStream.catch(() => {
          tabClosedByServer = true;
        });
        const tab2Done = tab2Stream.catch(() => undefined);
        proxyA.setAdminApiKey("rotated-primary-admin-key-123456");
        await waitForCondition(() => tabClosedByServer);
        await Promise.all([tabDone, tab2Done]);

        // Once all browsers disconnect on A, BOTH A and B drop to zero upstream SSEs & zero watchers!
        await waitForCondition(
          () =>
            proxyA.getEndpointManager().activeUpstreamSseCount === 0 &&
            hubB.peerGlobalClientCount === 0 &&
            !driverA.isWatching() &&
            !driverB.isWatching(),
        );
      });

      test("pre-/health oracle blocks auth leak on non-AM & Dev Tunnel redirect, and post-dispatch disconnect returns 504 endpoint_outcome_unknown", async () => {
        // Spin up a rogue server that records if Authorization was ever sent on /health
        let sawAuthHeader = false;
        let commitThenDropRequests = 0;
        const roguePort = await findFreePort();
        const rogueServer = http.createServer((req, res) => {
          if (req.headers.authorization) {
            sawAuthHeader = true;
          }
          if (req.url === "/health") {
            res.writeHead(200, { "Content-Type": "text/html" });
            res.end("<html>Not Agent Maestro</html>");
            return;
          }
          res.writeHead(404);
          res.end();
        });
        await new Promise<void>((r) =>
          rogueServer.listen(roguePort, "127.0.0.1", r),
        );

        try {
          const res = await fetch(
            `http://127.0.0.1:${portA}/api/v1/endpoints/test`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({
                baseUrl: `http://127.0.0.1:${roguePort}`,
                apiKey: "super-secret-must-not-leak",
              }),
            },
          );
          assert.strictEqual(res.status, 200);
          const body = (await res.json()) as { ok: boolean; code?: string };
          assert.strictEqual(body.ok, false);
          assert.strictEqual(body.code, "endpoint_unreachable");
          assert.strictEqual(
            sawAuthHeader,
            false,
            "Authorization header must NEVER be sent before /health confirms Agent Maestro",
          );
        } finally {
          await new Promise<void>((r) => rogueServer.close(() => r()));
        }

        // Spin up a peer that passes handshake, then commits & abruptly closes TCP socket on POST /sessions
        const flakyPort = await findFreePort();
        const flakyServer = http.createServer((req, res) => {
          if (req.url === "/health") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ name: "Agent Maestro" }));
            return;
          }
          if (req.url === "/api/v1/podium/node") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                nodeId: "33333333-3333-4333-8333-333333333333",
                hostname: "flaky-peer",
                version: "3.0.0",
                platform: "linux",
                pathSeparator: "/",
                protocolVersion: 1,
                authRequired: true,
              }),
            );
            return;
          }
          if (req.url === "/api/v1/sessions" && req.method === "POST") {
            commitThenDropRequests++;
            req.resume();
            req.on("end", () => {
              req.socket.destroy();
            });
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("[]");
        });
        await new Promise<void>((r) =>
          flakyServer.listen(flakyPort, "127.0.0.1", r),
        );

        try {
          const addFlaky = await fetch(
            `http://127.0.0.1:${portA}/api/v1/endpoints`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({
                name: "Flaky Peer",
                baseUrl: `http://127.0.0.1:${flakyPort}`,
                apiKey: "flaky-key",
              }),
            },
          );
          assert.strictEqual(addFlaky.status, 201);
          const flakyEp = (await addFlaky.json()) as { id: string };

          const createSessionRes = await fetch(
            `http://127.0.0.1:${portA}/api/v1/sessions`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({
                agentId: "codex",
                cwd: "/remote/project",
                text: "Run something",
                endpointId: flakyEp.id,
                clientRequestId: "req-12345678",
              }),
            },
          );
          assert.strictEqual(commitThenDropRequests, 1);
          assert.strictEqual(createSessionRes.status, 504);
          assert.strictEqual(
            ((await createSessionRes.json()) as { code: string }).code,
            "endpoint_outcome_unknown",
          );
        } finally {
          await new Promise<void>((r) => flakyServer.close(() => r()));
        }
      });

      test("a large history page uses smaller whole turns without disconnecting the peer", async function () {
        this.timeout(12000);
        const baseUrl = `http://127.0.0.1:${portA}/api/v1`;
        const res = await fetch(baseUrl + "/endpoints", {
          method: "POST",
          headers: authHeadersA(),
          body: JSON.stringify({
            name: "Host B",
            baseUrl: `http://127.0.0.1:${portB}`,
            apiKey: PEER_B_KEY,
          }),
        });
        assert.equal(res.status, 201);
        const { id } = (await res.json()) as { id: string };
        const path =
          baseUrl +
          "/sessions/" +
          encodeURIComponent(`ep:${id}:codex:remote-1`) +
          "/events";
        const text = "x".repeat(1100 * 1024);
        for (let seq = 2; seq <= 11; seq++) {
          driverB.emitSessionEvent("remote-1", {
            kind: "event",
            event: {
              seq,
              ts: new Date().toISOString(),
              type: "user_message",
              id: "prompt-" + seq,
              text,
            },
          });
        }
        const get = async (before: number) => {
          const r = await fetch(path + "?turnLimit=10&beforeSeq=" + before, {
            headers: authHeadersA(),
          });
          assert.equal(r.status, 200);
          return ((await r.json()) as UnifiedEvent[]).map((e) => e.seq);
        };
        const last = await get(12);
        assert.deepEqual(last, [7, 8, 9, 10, 11]);
        assert.deepEqual(await get(last[0]), [1, 2, 3, 4, 5, 6]);
        const list = await fetch(baseUrl + "/endpoints", {
          headers: authHeadersA(),
        });
        const endpoints = (
          (await list.json()) as { endpoints: { id: string; status: string }[] }
        ).endpoints;
        assert.equal(endpoints.find((e) => e.id === id)?.status, "connected");
      });

      test("remote session SSE rewrites top-level interaction_request/interaction_resolved/replay_complete/reset sessionId and survives heartbeats", async () => {
        const addB = await fetch(`http://127.0.0.1:${portA}/api/v1/endpoints`, {
          method: "POST",
          headers: authHeadersA(),
          body: JSON.stringify({
            name: "Host B",
            baseUrl: `http://127.0.0.1:${portB}`,
            apiKey: PEER_B_KEY,
          }),
        });
        assert.strictEqual(addB.status, 201);
        const epB = (await addB.json()) as { id: string };
        const fedId = `ep:${epB.id}:codex:remote-1`;

        const append = (seq: number) =>
          driverB.emitSessionEvent("remote-1", {
            kind: "event",
            event: {
              seq,
              ts: "2026-12-11T00:00:01.000Z",
              type: "user_message",
              id: "prompt-" + seq,
              text: "Step " + seq,
            },
          });
        for (let i = 2; i <= 19; i++) {
          append(i);
        }
        const url = `http://127.0.0.1:${portA}/api/v1/sessions/${encodeURIComponent(fedId)}/events`;
        const earlier = await fetch(url + "?turnLimit=10&beforeSeq=15", {
          headers: authHeadersA(),
        });
        assert.equal(earlier.status, 200);
        assert.deepStrictEqual(
          ((await earlier.json()) as UnifiedEvent[]).map((e) => e.seq),
          [5, 6, 7, 8, 9, 10, 11, 12, 13, 14],
        );
        const restore = await fetch(url + "?turnLimit=5&includeSeq=12", {
          headers: authHeadersA(),
        });
        assert.equal(((await restore.json()) as UnifiedEvent[])[0].seq, 12);
        const frames: Array<{ event: string; id?: string; data: unknown }> = [];
        const ctrl = new AbortController();
        const streamPromise = safePeerSseRequest({
          baseUrl: `http://127.0.0.1:${portA}`,
          path: `/api/v1/sessions/${encodeURIComponent(fedId)}/events?stream=1&afterSeq=0&turnLimit=5`,
          headers: { Authorization: `Bearer ${PRIMARY_KEY}` },
          connectTimeoutMs: 3_000,
          idleTimeoutMs: 4_000,
          maxFrameBytes: 128 * 1024,
          signal: ctrl.signal,
          onFrame: (f) => {
            frames.push({
              event: f.event,
              id: f.id,
              data: JSON.parse(f.data),
            });
          },
        });

        await waitForCondition(() =>
          frames.some((f) => f.event === "replay_complete"),
        );
        const sequences = () =>
          frames
            .filter((f) => f.event === "event")
            .map((f) => (f.data as UnifiedEvent).seq);
        assert.deepStrictEqual(sequences(), [15, 16, 17, 18, 19]);
        append(20);
        await waitForCondition(() => sequences().includes(20));
        assert.deepStrictEqual(sequences(), [15, 16, 17, 18, 19, 20]);
        const replay = frames.find((f) => f.event === "replay_complete");
        assert.strictEqual(
          (replay?.data as { sessionId: string }).sessionId,
          fedId,
        );

        driverB.emitSessionEvent("remote-1", {
          kind: "interaction_request",
          interaction: {
            requestId: "req-42",
            sessionId: "codex:remote-1",
            ts: "2026-12-11T00:02:00.000Z",
            kind: "command_approval",
            title: "Approve ls",
          },
        });
        driverB.emitSessionEvent("remote-1", {
          kind: "interaction_resolved",
          resolution: {
            requestId: "req-42",
            sessionId: "codex:remote-1",
            outcome: "accepted",
          },
        });

        await waitForCondition(() =>
          frames.some((f) => f.event === "interaction_resolved"),
        );
        const reqFrame = frames.find((f) => f.event === "interaction_request");
        const resFrame = frames.find((f) => f.event === "interaction_resolved");
        assert.strictEqual(
          reqFrame?.id,
          undefined,
          "interaction_request must omit SSE id",
        );
        assert.strictEqual(
          (reqFrame?.data as { sessionId: string }).sessionId,
          fedId,
        );
        assert.strictEqual(
          (resFrame?.data as { sessionId: string }).sessionId,
          fedId,
        );

        ctrl.abort();
        await streamPromise;
      });

      test("same-URL node_mismatch rejected on PATCH, URL-change identity replacement mints fresh ID, and DELETE aborts active remote transcript stream", async () => {
        // Spin up a second peer C with a distinct nodeId
        const portC = await findFreePort();
        const fakeC = createFakeContext("33333333-3333-4333-8333-333333333333");
        const driverC = createMockDriver({
          workspaceDir: wsB,
          initialSessions: [makeBaseSession("remote-c1", "Peer C Task", wsB)],
        });
        const hubC = new SessionHub([driverC.driver], {
          idleGraceMs: 0,
          queueHome: path.join(tmpDir, "q-home-c"),
        });
        const proxyC = new ProxyServer(portC, fakeC.context, {
          sessionHub: hubC,
          webDistDir: tmpDir,
          getWorkspaceFolders: () => [{ name: "ws-b", path: wsB }],
          podiumSseKeepAliveMs: 250,
          endpointManagerOptions: {
            hostname: "host-c",
            upstreamIdleGraceMs: 0,
            probeErrorFloorMs: 0,
          },
        });
        proxyC.setAdminApiKey("peer-c-admin-key-9876543210");
        await proxyC.start();

        try {
          // Register Host B
          const addB = await fetch(
            `http://127.0.0.1:${portA}/api/v1/endpoints`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({
                name: "Host B",
                baseUrl: `http://127.0.0.1:${portB}`,
                apiKey: PEER_B_KEY,
              }),
            },
          );
          assert.strictEqual(addB.status, 201);
          const epB = (await addB.json()) as { id: string; nodeId: string };

          // Regenerate Host B's nodeId in-place -> same-URL PATCH key rotation MUST reject with 409 node_mismatch
          await proxyB.getEndpointManager().regenerateNodeId();
          const mismatchPatch = await fetch(
            `http://127.0.0.1:${portA}/api/v1/endpoints/${epB.id}`,
            {
              method: "PATCH",
              headers: authHeadersA(),
              body: JSON.stringify({ apiKey: PEER_B_KEY }),
            },
          );
          assert.strictEqual(mismatchPatch.status, 409);
          assert.strictEqual(
            ((await mismatchPatch.json()) as { code: string }).code,
            "node_mismatch",
          );

          // URL-change to Peer C mints a fresh endpoint ID with replacedEndpointId
          const replacePatch = await fetch(
            `http://127.0.0.1:${portA}/api/v1/endpoints/${epB.id}`,
            {
              method: "PATCH",
              headers: authHeadersA(),
              body: JSON.stringify({
                name: "Host C",
                baseUrl: `http://127.0.0.1:${portC}`,
                apiKey: "peer-c-admin-key-9876543210",
              }),
            },
          );
          assert.strictEqual(replacePatch.status, 200);
          const epC = (await replacePatch.json()) as {
            id: string;
            replacedEndpointId?: string;
            nodeId: string;
          };
          assert.notStrictEqual(epC.id, epB.id);
          assert.strictEqual(epC.replacedEndpointId, epB.id);
          assert.strictEqual(
            epC.nodeId,
            "33333333-3333-4333-8333-333333333333",
          );

          // Open a live remote transcript SSE stream on Peer C, then DELETE Peer C -> stream terminates promptly
          const fedIdC = `ep:${epC.id}:codex:remote-c1`;
          const frames: string[] = [];
          const ctrl = new AbortController();
          let streamEnded = false;
          const streamPromise = safePeerSseRequest({
            baseUrl: `http://127.0.0.1:${portA}`,
            path: `/api/v1/sessions/${encodeURIComponent(fedIdC)}/events?stream=1&afterSeq=0`,
            headers: { Authorization: `Bearer ${PRIMARY_KEY}` },
            connectTimeoutMs: 3_000,
            idleTimeoutMs: 4_000,
            maxFrameBytes: 128 * 1024,
            signal: ctrl.signal,
            onFrame: (f) => {
              frames.push(f.event);
            },
          })
            .catch(() => undefined)
            .finally(() => {
              streamEnded = true;
            });

          await waitForCondition(() => frames.includes("replay_complete"));
          const delC = await fetch(
            `http://127.0.0.1:${portA}/api/v1/endpoints/${epC.id}`,
            { method: "DELETE", headers: authHeadersA() },
          );
          assert.strictEqual(delC.status, 200);
          await waitForCondition(() => streamEnded);
          await streamPromise;
        } finally {
          await proxyC.stop().catch(() => undefined);
        }
      });

      test("safePeerSseRequest pause/resume suspends idle timeout and remote session SSE relays >5 MiB replay with backpressure", async function () {
        this.timeout(10_000);
        // 1) Unit verification of safePeerSseRequest pause/resume:
        //    - stops dispatching remaining frames already inside the SAME TCP chunk
        //    - suspends idle timeout while paused and delivers deferred frames on resume()
        const pausePort = await findFreePort();
        const pauseServer = http.createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(": connected\n\n");
          // Coalesce three frames into a single write so frame 2 & 3 sit in the same chunk.
          res.write(
            'event: ping\ndata: {"n":1}\n\nevent: ping\ndata: {"n":2}\n\nevent: ping\ndata: {"n":3}\n\n',
          );
          setTimeout(() => {
            if (!res.writableEnded) {
              res.write('event: ping\ndata: {"n":4}\n\n');
            }
          }, 350);
        });
        await new Promise<void>((r) =>
          pauseServer.listen(pausePort, "127.0.0.1", r),
        );

        try {
          const seen: number[] = [];
          const ctrl = new AbortController();
          let controls: { pause: () => void; resume: () => void } | undefined;
          let seenDuringPause = -1;
          const streamPromise = safePeerSseRequest({
            baseUrl: `http://127.0.0.1:${pausePort}`,
            path: "/api/v1/events",
            connectTimeoutMs: 2_000,
            // Shorter than the 400ms pause window so idle timeout would fire unless pause suspends it.
            idleTimeoutMs: 180,
            maxFrameBytes: 4096,
            signal: ctrl.signal,
            onOpen: (_res, c) => {
              controls = c;
            },
            onFrame: (f) => {
              const parsed = JSON.parse(f.data) as { n: number };
              seen.push(parsed.n);
              if (parsed.n === 1) {
                controls?.pause();
                setTimeout(() => {
                  // Must NOT have dispatched frames 2 or 3 from the same chunk while paused.
                  seenDuringPause = seen.length;
                  controls?.resume();
                }, 400);
              }
            },
          });

          await waitForCondition(() => seen.includes(4), 3_000);
          assert.strictEqual(
            seenDuringPause,
            1,
            "pause() must halt parsing remaining frames in the current TCP chunk",
          );
          assert.deepStrictEqual(seen, [1, 2, 3, 4]);
          ctrl.abort();
          await streamPromise;
        } finally {
          pauseServer.closeAllConnections?.();
          await new Promise<void>((r) => pauseServer.close(() => r()));
        }

        // 2) End-to-end remote relay of a >5 MiB session replay with a paused downstream reader
        //    plus write-drain stall timeout eviction on a permanently stalled client.
        const bigPeerPort = await findFreePort();
        const totalEvents = 55;
        const payloadText = "x".repeat(100 * 1024); // ~5.5 MiB total (> MAX_SSE_QUEUED_BYTES 4 MiB)
        let upstreamDrainWaits = 0;
        let stallUpstreamClosed = false;
        const bigPeer = http.createServer((req, res) => {
          if (req.url === "/health") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ name: "Agent Maestro" }));
            return;
          }
          if (req.url === "/api/v1/podium/node") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                nodeId: "66666666-6666-4666-8666-666666666666",
                hostname: "big-peer",
                version: "3.0.0",
                platform: "linux",
                pathSeparator: "/",
                protocolVersion: 1,
                authRequired: true,
              }),
            );
            return;
          }
          if (
            req.url?.includes("/sessions/codex%3Abig-1/events") ||
            req.url?.includes("/sessions/codex%3Astall-1/events")
          ) {
            const isStallSession = req.url.includes("stall-1");
            const count = isStallSession ? 250 : totalEvents;
            if (isStallSession) {
              res.on("close", () => {
                stallUpstreamClosed = true;
              });
            }
            res.writeHead(200, {
              "Content-Type": "text/event-stream; charset=utf-8",
            });
            res.write(": connected\n\n");
            let idx = 1;
            const pump = () => {
              while (idx <= count && !res.destroyed) {
                const ev = {
                  seq: idx,
                  ts: "2026-12-14T00:00:00.000Z",
                  type: "assistant_text",
                  id: `msg-${idx}`,
                  text: payloadText,
                };
                const ok = res.write(
                  `id: ${idx}\nevent: event\ndata: ${JSON.stringify(ev)}\n\n`,
                );
                idx++;
                if (!ok) {
                  upstreamDrainWaits++;
                  res.once("drain", pump);
                  return;
                }
              }
              if (!res.destroyed) {
                res.write(
                  `event: replay_complete\ndata: ${JSON.stringify({ sessionId: isStallSession ? "codex:stall-1" : "codex:big-1", headSeq: count })}\n\n`,
                );
              }
            };
            pump();
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("[]");
        });
        await new Promise<void>((r) =>
          bigPeer.listen(bigPeerPort, "127.0.0.1", r),
        );

        const stallPortalPort = await findFreePort();
        const fakeStall = createFakeContext(
          "77777777-7777-4777-8777-777777777777",
        );
        const hubStall = new SessionHub([], {
          idleGraceMs: 0,
          queueHome: path.join(tmpDir, "q-home-stall"),
        });
        const stallPortal = new ProxyServer(
          stallPortalPort,
          fakeStall.context,
          {
            sessionHub: hubStall,
            webDistDir: tmpDir,
            podiumSseKeepAliveMs: 250,
            podiumSseStallTimeoutMs: 250,
            endpointManagerOptions: {
              hostname: "stall-portal",
              upstreamIdleGraceMs: 0,
              probeErrorFloorMs: 0,
            },
          },
        );
        stallPortal.setAdminApiKey(PRIMARY_KEY);
        await stallPortal.start();

        try {
          const addBig = await fetch(
            `http://127.0.0.1:${portA}/api/v1/endpoints`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({
                name: "Big Peer",
                baseUrl: `http://127.0.0.1:${bigPeerPort}`,
                apiKey: "big-key",
              }),
            },
          );
          assert.strictEqual(addBig.status, 201);
          const epBig = (await addBig.json()) as { id: string };
          const fedId = `ep:${epBig.id}:codex:big-1`;

          let receivedEvents = 0;
          let replayDone = false;
          let peerError = false;
          const ctrl = new AbortController();
          const streamPromise = safePeerSseRequest({
            baseUrl: `http://127.0.0.1:${portA}`,
            path: `/api/v1/sessions/${encodeURIComponent(fedId)}/events?stream=1&afterSeq=0`,
            headers: { Authorization: `Bearer ${PRIMARY_KEY}` },
            connectTimeoutMs: 3_000,
            idleTimeoutMs: 10_000,
            maxFrameBytes: 256 * 1024,
            signal: ctrl.signal,
            onOpen: (_res, clientControls) => {
              // Pause downstream immediately so Portal's outgoing socket fills and
              // triggers upstream backpressure before resuming.
              clientControls.pause();
              setTimeout(() => {
                if (!ctrl.signal.aborted) {
                  clientControls.resume();
                }
              }, 200);
            },
            onFrame: (f) => {
              if (f.event === "event") {
                receivedEvents++;
              } else if (f.event === "replay_complete") {
                replayDone = true;
              } else if (f.event === "peer_error") {
                peerError = true;
              }
            },
          });

          await waitForCondition(() => replayDone || peerError, 10_000);
          assert.strictEqual(
            peerError,
            false,
            "Large remote replay must not abort with peer_error",
          );
          assert.strictEqual(replayDone, true);
          assert.strictEqual(receivedEvents, totalEvents);
          assert.ok(
            upstreamDrainWaits > 0,
            "Expected upstream peer write backpressure to engage while downstream client was paused",
          );
          ctrl.abort();
          await streamPromise;

          // 3) Permanently stalled downstream reader on short stall timeout gets evicted cleanly
          //    and releases its upstream peer SSE stream.
          const addStallPeer = await fetch(
            `http://127.0.0.1:${stallPortalPort}/api/v1/endpoints`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({
                name: "Big Peer Stall",
                baseUrl: `http://127.0.0.1:${bigPeerPort}`,
                apiKey: "big-key",
              }),
            },
          );
          assert.strictEqual(addStallPeer.status, 201);
          const epStall = (await addStallPeer.json()) as { id: string };
          const stallFedId = `ep:${epStall.id}:codex:stall-1`;

          let stallClientRes: http.IncomingMessage | undefined;
          let stallStreamEnded = false;
          const stallReq = http.get(
            {
              hostname: "127.0.0.1",
              port: stallPortalPort,
              path: `/api/v1/sessions/${encodeURIComponent(stallFedId)}/events?stream=1&afterSeq=0`,
              headers: {
                Authorization: `Bearer ${PRIMARY_KEY}`,
                Accept: "text/event-stream",
              },
            },
            (res) => {
              stallClientRes = res;
              // Never read from `res` until eviction so downstream TCP buffers fill and stall.
              res.pause();
              res.on("aborted", () => {
                stallStreamEnded = true;
              });
              res.on("end", () => {
                stallStreamEnded = true;
              });
              res.on("close", () => {
                stallStreamEnded = true;
              });
            },
          );
          stallReq.on("error", () => {
            stallStreamEnded = true;
          });
          // Verify Portal evicted the stalled relay and tore down the upstream peer stream
          // even while the stalled client socket is still paused with unread bytes in kernel buffers.
          await waitForCondition(() => stallUpstreamClosed, 4_000);
          // Once the client resumes reading its buffered bytes, it immediately sees stream termination.
          stallClientRes?.resume();
          await waitForCondition(() => stallStreamEnded, 4_000);
          stallReq.destroy();
        } finally {
          await stallPortal.stop().catch(() => undefined);
          bigPeer.closeAllConnections?.();
          await new Promise<void>((r) => bigPeer.close(() => r()));
        }
      });

      test("PATCH key rotation is probe-rate-limited, concurrent creates serialize cleanly, and 409/503 error sessionId is rewritten", async () => {
        // Spin up a mock peer returning 409 with a local sessionId on POST /sessions/:id/fork
        const errPeerPort = await findFreePort();
        const errPeer = http.createServer((req, res) => {
          if (req.url === "/health") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ name: "Agent Maestro" }));
            return;
          }
          if (req.url === "/api/v1/podium/node") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                nodeId: "44444444-4444-4444-8444-444444444444",
                hostname: "err-peer",
                version: "3.0.0",
                platform: "linux",
                pathSeparator: "/",
                protocolVersion: 1,
                authRequired: true,
              }),
            );
            return;
          }
          if (req.url?.includes("/fork") && req.method === "POST") {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                code: "idempotency_conflict",
                message: "Duplicate fork",
                sessionId: "codex:child-fork-9",
              }),
            );
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("[]");
        });
        await new Promise<void>((r) =>
          errPeer.listen(errPeerPort, "127.0.0.1", r),
        );

        try {
          // Concurrent duplicate creates serialize via mutationQueue: exactly one 201 and one 409
          const [r1, r2] = await Promise.all([
            fetch(`http://127.0.0.1:${portA}/api/v1/endpoints`, {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({
                name: "Err Peer",
                baseUrl: `http://127.0.0.1:${errPeerPort}`,
                apiKey: "err-key",
              }),
            }),
            fetch(`http://127.0.0.1:${portA}/api/v1/endpoints`, {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({
                name: "Err Peer Dup",
                baseUrl: `http://127.0.0.1:${errPeerPort}`,
                apiKey: "err-key",
              }),
            }),
          ]);
          const statuses = [r1.status, r2.status].sort((a, b) => a - b);
          assert.deepStrictEqual(statuses, [201, 409]);
          const createdRes = r1.status === 201 ? r1 : r2;
          const epErr = (await createdRes.json()) as { id: string };

          // 409 body sessionId is rewritten to federated ep:<id>:codex:child-fork-9
          const forkErrRes = await fetch(
            `http://127.0.0.1:${portA}/api/v1/sessions/${encodeURIComponent(`ep:${epErr.id}:codex:remote-1`)}/fork`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({ clientRequestId: "dup-fork-1" }),
            },
          );
          assert.strictEqual(forkErrRes.status, 409);
          const forkErrBody = (await forkErrRes.json()) as {
            code: string;
            sessionId?: string;
          };
          assert.strictEqual(forkErrBody.code, "idempotency_conflict");
          assert.strictEqual(
            forkErrBody.sessionId,
            `ep:${epErr.id}:codex:child-fork-9`,
          );

          // Repeated PATCH { apiKey } hits probe rate limit (429 rate_limited)
          let saw429 = false;
          for (let i = 0; i < 20; i++) {
            const pRes = await fetch(
              `http://127.0.0.1:${portA}/api/v1/endpoints/${epErr.id}`,
              {
                method: "PATCH",
                headers: authHeadersA(),
                body: JSON.stringify({ apiKey: `rotated-key-${i}` }),
              },
            );
            if (pRes.status === 429) {
              assert.strictEqual(
                ((await pRes.json()) as { code: string }).code,
                "rate_limited",
              );
              saw429 = true;
              break;
            }
          }
          assert.strictEqual(
            saw429,
            true,
            "Expected PATCH { apiKey } to consume probe tokens and hit 429",
          );
        } finally {
          await new Promise<void>((r) => errPeer.close(() => r()));
        }
      });

      test("SSE transport bounds non-200 tarpit bodies, triggers idle timeout on silent streams, and pre-dispatch mutation failures map to 502", async () => {
        // 1) Tarpit non-200 SSE response that never finishes sending body
        const tarpitPort = await findFreePort();
        const tarpitServer = http.createServer((_req, res) => {
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.write("partial error body that stalls...");
          // Intentionally keep socket open without res.end()
        });
        await new Promise<void>((r) =>
          tarpitServer.listen(tarpitPort, "127.0.0.1", r),
        );

        try {
          await assert.rejects(
            () =>
              safePeerSseRequest({
                baseUrl: `http://127.0.0.1:${tarpitPort}`,
                path: "/api/v1/events",
                connectTimeoutMs: 400,
                idleTimeoutMs: 1_000,
                maxFrameBytes: 4096,
                onFrame: () => {},
              }),
            (err: unknown) =>
              err instanceof PeerSseStatusError && err.status === 500,
          );
        } finally {
          tarpitServer.closeAllConnections?.();
          await new Promise<void>((r) => tarpitServer.close(() => r()));
        }

        // 2) Silent 200 SSE stream triggers idle timeout cleanly
        const silentPort = await findFreePort();
        const silentServer = http.createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(": connected\n\n");
          // Send no further frames or heartbeats
        });
        await new Promise<void>((r) =>
          silentServer.listen(silentPort, "127.0.0.1", r),
        );

        try {
          await assert.rejects(
            () =>
              safePeerSseRequest({
                baseUrl: `http://127.0.0.1:${silentPort}`,
                path: "/api/v1/events",
                connectTimeoutMs: 2_000,
                idleTimeoutMs: 250,
                maxFrameBytes: 4096,
                onFrame: () => {},
              }),
            (err: unknown) =>
              err instanceof PeerTransportError && err.code === "timeout",
          );
        } finally {
          silentServer.closeAllConnections?.();
          await new Promise<void>((r) => silentServer.close(() => r()));
        }

        // 3) Pre-dispatch mutation failure (unreachable port after peer goes down) returns 502 endpoint_unreachable (NOT 504)
        const addB = await fetch(`http://127.0.0.1:${portA}/api/v1/endpoints`, {
          method: "POST",
          headers: authHeadersA(),
          body: JSON.stringify({
            name: "Host B Down",
            baseUrl: `http://127.0.0.1:${portB}`,
            apiKey: PEER_B_KEY,
          }),
        });
        assert.strictEqual(addB.status, 201);
        const epB = (await addB.json()) as { id: string };

        await proxyB.stop();

        const preDispatchRes = await fetch(
          `http://127.0.0.1:${portA}/api/v1/sessions`,
          {
            method: "POST",
            headers: authHeadersA(),
            body: JSON.stringify({
              agentId: "codex",
              cwd: wsB,
              text: "Never dispatched",
              endpointId: epB.id,
            }),
          },
        );
        assert.strictEqual(preDispatchRes.status, 502);
        assert.strictEqual(
          ((await preDispatchRes.json()) as { code: string }).code,
          "endpoint_unreachable",
        );
      });

      test("upstream global SSE sync buffer overflow self-aborts and schedules automatic reconnect", async () => {
        let globalEventConnections = 0;
        let holdFirstSnapshot: (() => void) | undefined;
        let sendOverflowFrame: (() => void) | undefined;
        const burstPort = await findFreePort();
        const burstServer = http.createServer((req, res) => {
          if (req.url === "/health") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ name: "Agent Maestro" }));
            return;
          }
          if (req.url === "/api/v1/podium/node") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                nodeId: "55555555-5555-4555-8555-555555555555",
                hostname: "burst-peer",
                version: "3.0.0",
                platform: "linux",
                pathSeparator: "/",
                protocolVersion: 1,
                authRequired: true,
              }),
            );
            return;
          }
          if (req.url?.startsWith("/api/v1/events")) {
            globalEventConnections++;
            res.writeHead(200, {
              "Content-Type": "text/event-stream; charset=utf-8",
            });
            res.write(": connected\n\n");
            if (globalEventConnections === 1) {
              sendOverflowFrame = () => {
                // Emit 505 valid session_upsert frames (> MAX_SYNC_BUFFER_FRAMES) while snapshot GET is pending
                for (let i = 0; i < 505; i++) {
                  const s = makeBaseSession(`burst-${i}`, `Burst ${i}`, wsB);
                  res.write(
                    `event: session_upsert\ndata: ${JSON.stringify({ type: "session_upsert", sessionId: s.id, session: s })}\n\n`,
                  );
                }
              };
            }
            return;
          }
          if (req.url?.startsWith("/api/v1/sessions")) {
            if (globalEventConnections === 1 && !holdFirstSnapshot) {
              holdFirstSnapshot = () => {
                if (!res.writableEnded) {
                  res.writeHead(200, { "Content-Type": "application/json" });
                  res.end("[]");
                }
              };
              sendOverflowFrame?.();
              return;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify([
                makeBaseSession("after-overflow", "Recovered", wsB),
              ]),
            );
            return;
          }
          res.writeHead(404);
          res.end();
        });
        await new Promise<void>((r) =>
          burstServer.listen(burstPort, "127.0.0.1", r),
        );

        // Create dedicated ProxyServer with short reconnectBackoffBaseMs for fast verification
        const fastPort = await findFreePort();
        const fastFake = createFakeContext(
          "66666666-6666-4666-8666-666666666666",
        );
        const fastHub = new SessionHub([driverA.driver], {
          idleGraceMs: 0,
          queueHome: path.join(tmpDir, "q-home-fast"),
        });
        const fastProxy = new ProxyServer(fastPort, fastFake.context, {
          sessionHub: fastHub,
          webDistDir: tmpDir,
          podiumSseKeepAliveMs: 250,
          endpointManagerOptions: {
            hostname: "fast-hub",
            upstreamIdleGraceMs: 0,
            probeErrorFloorMs: 0,
            reconnectBackoffBaseMs: 80,
          },
        });
        fastProxy.setAdminApiKey(PRIMARY_KEY);
        await fastProxy.start();

        try {
          const addBurst = await fetch(
            `http://127.0.0.1:${fastPort}/api/v1/endpoints`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({
                name: "Burst Peer",
                baseUrl: `http://127.0.0.1:${burstPort}`,
                apiKey: "burst-key",
              }),
            },
          );
          assert.strictEqual(addBurst.status, 201);

          let sawRecovered = false;
          const ctrl = new AbortController();
          const streamPromise = safePeerSseRequest({
            baseUrl: `http://127.0.0.1:${fastPort}`,
            path: "/api/v1/events",
            headers: { Authorization: `Bearer ${PRIMARY_KEY}` },
            connectTimeoutMs: 3_000,
            idleTimeoutMs: 5_000,
            maxFrameBytes: 256 * 1024,
            signal: ctrl.signal,
            onFrame: (f) => {
              if (
                f.event === "endpoint_sessions_sync" &&
                f.data.includes("after-overflow")
              ) {
                sawRecovered = true;
              }
            },
          });

          // First SSE overflows syncBuffer -> self-aborts -> automatically reconnects (connection #2) -> syncs!
          await waitForCondition(
            () => globalEventConnections >= 2 && sawRecovered,
          );
          holdFirstSnapshot?.();
          ctrl.abort();
          await streamPromise;
        } finally {
          await fastProxy.stop().catch(() => undefined);
          burstServer.closeAllConnections?.();
          await new Promise<void>((r) => burstServer.close(() => r()));
        }
      });

      test("enforces explicit unified ?limit=N cap, non-loopback runtime auth drop -> auth_required_unconfirmed, and EventSource too_many_streams peer_error", async () => {
        // 1) Explicit ?limit=1 across Local + Remote must cap merged result to 1
        const addB = await fetch(`http://127.0.0.1:${portA}/api/v1/endpoints`, {
          method: "POST",
          headers: authHeadersA(),
          body: JSON.stringify({
            name: "Host B",
            baseUrl: `http://127.0.0.1:${portB}`,
            apiKey: PEER_B_KEY,
          }),
        });
        assert.strictEqual(addB.status, 201);
        const epB = (await addB.json()) as { id: string };

        const limitedRes = await fetch(
          `http://127.0.0.1:${portA}/api/v1/sessions?limit=1`,
          { headers: authHeadersA() },
        );
        assert.strictEqual(limitedRes.status, 200);
        const limitedList = (await limitedRes.json()) as UnifiedSession[];
        assert.strictEqual(limitedList.length, 1);

        // 2) Non-loopback remote peer dropping Admin API Key at runtime transitions to auth_required_unconfirmed
        let authRequiredNow = true;
        const dropPort = await findFreePort();
        const dropServer = http.createServer((req, res) => {
          if (req.url === "/health") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ name: "Agent Maestro" }));
            return;
          }
          if (req.url === "/api/v1/podium/node") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                nodeId: "77777777-7777-4777-8777-777777777777",
                hostname: "remote-box",
                version: "3.0.0",
                platform: "linux",
                pathSeparator: "/",
                protocolVersion: 1,
                authRequired: authRequiredNow,
              }),
            );
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("[]");
        });
        await new Promise<void>((r) =>
          dropServer.listen(dropPort, "127.0.0.1", r),
        );

        const dnsPort = await findFreePort();
        const dnsFake = createFakeContext(
          "88888888-8888-4888-8888-888888888888",
        );
        const dnsHub = new SessionHub([driverA.driver], {
          idleGraceMs: 0,
          queueHome: path.join(tmpDir, "q-home-dns"),
        });
        const dnsProxy = new ProxyServer(dnsPort, dnsFake.context, {
          hostname: "127.0.0.1",
          sessionHub: dnsHub,
          webDistDir: tmpDir,
          endpointManagerOptions: {
            hostname: "dns-hub",
            upstreamIdleGraceMs: 0,
            probeErrorFloorMs: 0,
            transportOptions: {
              dnsResolver: async () => [{ address: "127.0.0.1", family: 4 }],
            },
          },
        });
        dnsProxy.setAdminApiKey(PRIMARY_KEY);
        await dnsProxy.start();

        try {
          const addRemote = await fetch(
            `http://127.0.0.1:${dnsPort}/api/v1/endpoints`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({
                name: "Remote Box",
                baseUrl: `http://remote-box.example.test:${dropPort}`,
                apiKey: "remote-key-123",
              }),
            },
          );
          assert.strictEqual(addRemote.status, 201);
          const remoteEp = (await addRemote.json()) as { id: string };

          // Now remote peer clears its Admin API Key
          authRequiredNow = false;
          const retestRes = await fetch(
            `http://127.0.0.1:${dnsPort}/api/v1/endpoints/${remoteEp.id}/test`,
            { method: "POST", headers: authHeadersA() },
          );
          assert.strictEqual(retestRes.status, 200);
          const retestBody = (await retestRes.json()) as {
            ok: boolean;
            code?: string;
          };
          assert.strictEqual(retestBody.ok, false);
          assert.strictEqual(retestBody.code, "remote_auth_recommended");

          const listEps = await fetch(
            `http://127.0.0.1:${dnsPort}/api/v1/endpoints`,
            { headers: authHeadersA() },
          );
          const epsPayload = (await listEps.json()) as {
            endpoints: Array<{ id: string; status: string }>;
          };
          assert.strictEqual(
            epsPayload.endpoints.find((e) => e.id === remoteEp.id)?.status,
            "auth_required_unconfirmed",
          );
        } finally {
          await dnsProxy.stop().catch(() => undefined);
          dropServer.closeAllConnections?.();
          await new Promise<void>((r) => dropServer.close(() => r()));
        }

        // 3) Per-endpoint stream cap emits peer_error too_many_streams for EventSource (Accept: text/event-stream)
        //    and returns 429 JSON for non-EventSource callers
        const fedId = `ep:${epB.id}:codex:remote-1`;
        const openCtrls: AbortController[] = [];
        const openPromises: Promise<unknown>[] = [];
        let openedCount = 0;
        try {
          for (let i = 0; i < 8; i++) {
            const c = new AbortController();
            openCtrls.push(c);
            openPromises.push(
              safePeerSseRequest({
                baseUrl: `http://127.0.0.1:${portA}`,
                path: `/api/v1/sessions/${encodeURIComponent(fedId)}/events?stream=1`,
                headers: { Authorization: `Bearer ${PRIMARY_KEY}` },
                connectTimeoutMs: 3_000,
                idleTimeoutMs: 5_000,
                maxFrameBytes: 64 * 1024,
                signal: c.signal,
                onFrame: (f) => {
                  if (f.event === "replay_complete") {
                    openedCount++;
                  }
                },
              }).catch(() => undefined),
            );
          }
          await waitForCondition(() => openedCount === 8);

          // Non-EventSource fetch (Accept: application/json) receives 429 JSON
          const json429 = await fetch(
            `http://127.0.0.1:${portA}/api/v1/sessions/${encodeURIComponent(fedId)}/events?stream=1`,
            {
              headers: {
                Authorization: `Bearer ${PRIMARY_KEY}`,
                Accept: "application/json",
              },
            },
          );
          assert.strictEqual(json429.status, 429);
          assert.strictEqual(
            ((await json429.json()) as { code: string }).code,
            "too_many_streams",
          );

          // EventSource caller (Accept: text/event-stream) receives SSE peer_error frame
          const sseTooMany = await fetch(
            `http://127.0.0.1:${portA}/api/v1/sessions/${encodeURIComponent(fedId)}/events?stream=1`,
            {
              headers: {
                Authorization: `Bearer ${PRIMARY_KEY}`,
                Accept: "text/event-stream",
              },
            },
          );
          assert.strictEqual(sseTooMany.status, 200);
          const sseText = await sseTooMany.text();
          assert.ok(sseText.includes("event: peer_error"));
          assert.ok(sseText.includes('"code":"too_many_streams"'));
        } finally {
          for (const c of openCtrls) {
            c.abort();
          }
          await Promise.all(openPromises);
        }
      });

      test("federated DELETE requires matching ownerNodeId, forwards to peer, preserves deleted: true SSE, and evicts cache", async () => {
        const addB = await fetch(`http://127.0.0.1:${portA}/api/v1/endpoints`, {
          method: "POST",
          headers: authHeadersA(),
          body: JSON.stringify({
            name: "Host B",
            baseUrl: `http://127.0.0.1:${portB}`,
            apiKey: PEER_B_KEY,
          }),
        });
        assert.strictEqual(addB.status, 201);
        const epB = (await addB.json()) as { id: string; nodeId?: string };

        // Wait for Host B sessions to appear in unified list and discover peer nodeId.
        const ownerNodeId = epB.nodeId!;
        assert.ok(ownerNodeId);
        let fedSession: UnifiedSession | undefined;
        for (let attempt = 0; attempt < 40; attempt++) {
          const res = await fetch(`http://127.0.0.1:${portA}/api/v1/sessions`, {
            headers: authHeadersA(),
          });
          const list = (await res.json()) as UnifiedSession[];
          fedSession = list.find((s) => s.endpointId === epB.id);
          if (fedSession) {
            break;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        assert.ok(fedSession);
        const fedId = fedSession.id;

        // 1. Missing ownerNodeId -> 400 invalid_request.
        const missingOwner = await fetch(
          `http://127.0.0.1:${portA}/api/v1/sessions/${encodeURIComponent(fedId)}`,
          { method: "DELETE", headers: authHeadersA() },
        );
        assert.strictEqual(missingOwner.status, 400);

        // 2. Wrong ownerNodeId -> 409 endpoint_modified.
        const wrongOwner = await fetch(
          `http://127.0.0.1:${portA}/api/v1/sessions/${encodeURIComponent(fedId)}?ownerNodeId=99999999-9999-4999-8999-999999999999`,
          { method: "DELETE", headers: authHeadersA() },
        );
        assert.strictEqual(wrongOwner.status, 409);
        assert.strictEqual(
          ((await wrongOwner.json()) as { code?: string }).code,
          "endpoint_modified",
        );

        // 3. Subscribe to Primary global SSE and verify deleted: true propagates.
        const sseCtrl = new AbortController();
        const receivedRemoved: Array<{
          sessionId?: string;
          deleted?: boolean;
        }> = [];
        let sseOpen = false;
        const sseTask = safePeerSseRequest({
          baseUrl: `http://127.0.0.1:${portA}`,
          path: "/api/v1/events",
          headers: { Authorization: `Bearer ${PRIMARY_KEY}` },
          connectTimeoutMs: 3_000,
          idleTimeoutMs: 5_000,
          maxFrameBytes: 64 * 1024,
          signal: sseCtrl.signal,
          onOpen: () => {
            sseOpen = true;
          },
          onFrame: (f) => {
            if (f.event === "session_removed") {
              try {
                receivedRemoved.push(
                  JSON.parse(f.data) as {
                    sessionId?: string;
                    deleted?: boolean;
                  },
                );
              } catch {
                // ignore
              }
            }
          },
        }).catch(() => undefined);

        try {
          await waitForCondition(() => sseOpen);

          // 4. Valid DELETE with matching ownerNodeId succeeds with 200 and evicts session.
          const delRes = await fetch(
            `http://127.0.0.1:${portA}/api/v1/sessions/${encodeURIComponent(fedId)}?ownerNodeId=${encodeURIComponent(ownerNodeId)}`,
            { method: "DELETE", headers: authHeadersA() },
          );
          assert.strictEqual(delRes.status, 200);
          assert.deepStrictEqual(await delRes.json(), {
            deleted: true,
            sessionId: fedId,
          });

          await waitForCondition(() =>
            receivedRemoved.some(
              (r) => r.sessionId === fedId && r.deleted === true,
            ),
          );

          // Unified session list no longer returns the deleted federated session.
          const afterList = (await (
            await fetch(`http://127.0.0.1:${portA}/api/v1/sessions`, {
              headers: authHeadersA(),
            })
          ).json()) as UnifiedSession[];
          assert.strictEqual(
            afterList.some((s) => s.id === fedId),
            false,
          );
        } finally {
          sseCtrl.abort();
          await sseTask;
        }
      });

      test("proxyDeleteSession broadcasts immediately during syncingSnapshot, survives snapshot retry, and returns 504 without retrying on timeout", async () => {
        const peerNodeId = "77777777-7777-4777-8777-777777777777";
        const targetRemote = makeBaseSession(
          "sync-del-1",
          "Delete during sync",
          wsB,
        );
        const timeoutRemote = makeBaseSession(
          "timeout-del-1",
          "Timeout delete",
          wsB,
        );
        const survivorRemote = makeBaseSession("survivor-1", "Survivor", wsB);

        let snapshotCalls = 0;
        let firstSnapshotEntered: (() => void) | undefined;
        const firstSnapshotEnteredPromise = new Promise<void>((r) => {
          firstSnapshotEntered = r;
        });
        let failFirstSnapshot: (() => void) | undefined;
        let deleteTimeoutHits = 0;
        let releaseTimedOutDelete: (() => void) | undefined;

        const customPort = await findFreePort();
        const customPeer = http.createServer((req, res) => {
          if (req.url === "/health") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ name: "Agent Maestro" }));
            return;
          }
          if (req.url === "/api/v1/podium/node") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                nodeId: peerNodeId,
                hostname: "sync-del-peer",
                version: "3.0.0",
                platform: "linux",
                pathSeparator: "/",
                protocolVersion: 1,
                authRequired: true,
              }),
            );
            return;
          }
          if (req.url?.startsWith("/api/v1/events")) {
            res.writeHead(200, {
              "Content-Type": "text/event-stream; charset=utf-8",
            });
            res.write(": connected\n\n");
            return;
          }
          if (req.method === "GET" && req.url?.startsWith("/api/v1/sessions")) {
            snapshotCalls += 1;
            if (snapshotCalls === 1) {
              firstSnapshotEntered?.();
              failFirstSnapshot = () => {
                if (!res.writableEnded) {
                  res.writeHead(500, { "Content-Type": "application/json" });
                  res.end(
                    JSON.stringify({ message: "transient snapshot error" }),
                  );
                }
              };
              return;
            }
            // Retry snapshot still includes targetRemote (simulating stale peer read);
            // syncDeletedIds must filter it out and include it in bufferedDeletedIds.
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify([targetRemote, timeoutRemote, survivorRemote]),
            );
            return;
          }
          if (
            req.method === "DELETE" &&
            req.url?.startsWith(
              `/api/v1/sessions/${encodeURIComponent(targetRemote.id)}`,
            )
          ) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({ deleted: true, sessionId: targetRemote.id }),
            );
            return;
          }
          if (
            req.method === "DELETE" &&
            req.url?.startsWith(
              `/api/v1/sessions/${encodeURIComponent(timeoutRemote.id)}`,
            )
          ) {
            deleteTimeoutHits += 1;
            releaseTimedOutDelete = () => {
              if (!res.writableEnded) {
                res.destroy();
              }
            };
            return;
          }
          res.writeHead(404);
          res.end();
        });
        await new Promise<void>((r) =>
          customPeer.listen(customPort, "127.0.0.1", r),
        );

        const pPort = await findFreePort();
        const pFake = createFakeContext("88888888-8888-4888-8888-888888888888");
        const pHub = new SessionHub([driverA.driver], {
          idleGraceMs: 0,
          queueHome: path.join(tmpDir, "q-home-sync-del"),
        });
        const pProxy = new ProxyServer(pPort, pFake.context, {
          sessionHub: pHub,
          webDistDir: tmpDir,
          podiumSseKeepAliveMs: 250,
          endpointManagerOptions: {
            hostname: "sync-del-primary",
            upstreamIdleGraceMs: 0,
            probeErrorFloorMs: 0,
            reconnectBackoffBaseMs: 60,
            jsonTimeoutMs: 200,
            mutationTimeoutMs: 200,
          },
        });
        pProxy.setAdminApiKey(PRIMARY_KEY);
        await pProxy.start();

        const sseCtrl = new AbortController();
        const removedEvents: Array<{ sessionId?: string; deleted?: boolean }> =
          [];
        const syncEvents: Array<{
          sessions?: Array<{ id: string }>;
          bufferedDeletedIds?: string[];
        }> = [];
        let sseOpen = false;
        let sseTask: Promise<void> | undefined;

        try {
          const addRes = await fetch(
            `http://127.0.0.1:${pPort}/api/v1/endpoints`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({
                name: "Sync Del Peer",
                baseUrl: `http://127.0.0.1:${customPort}`,
                apiKey: "sync-del-key",
              }),
            },
          );
          assert.strictEqual(addRes.status, 201);
          const ep = (await addRes.json()) as { id: string };
          const fedTargetId = `ep:${ep.id}:${targetRemote.id}`;
          const fedTimeoutId = `ep:${ep.id}:${timeoutRemote.id}`;

          sseTask = safePeerSseRequest({
            baseUrl: `http://127.0.0.1:${pPort}`,
            path: "/api/v1/events",
            headers: { Authorization: `Bearer ${PRIMARY_KEY}` },
            connectTimeoutMs: 3_000,
            idleTimeoutMs: 5_000,
            maxFrameBytes: 128 * 1024,
            signal: sseCtrl.signal,
            onOpen: () => {
              sseOpen = true;
            },
            onFrame: (f) => {
              if (f.event === "session_removed") {
                removedEvents.push(
                  JSON.parse(f.data) as {
                    sessionId?: string;
                    deleted?: boolean;
                  },
                );
              } else if (f.event === "endpoint_sessions_sync") {
                syncEvents.push(
                  JSON.parse(f.data) as {
                    sessions?: Array<{ id: string }>;
                    bufferedDeletedIds?: string[];
                  },
                );
              }
            },
          }).catch(() => undefined);

          await waitForCondition(() => sseOpen);
          await firstSnapshotEnteredPromise;

          // 1. Delete while first snapshot GET is still in flight -> immediate broadcast.
          const delRes = await fetch(
            `http://127.0.0.1:${pPort}/api/v1/sessions/${encodeURIComponent(fedTargetId)}?ownerNodeId=${encodeURIComponent(peerNodeId)}`,
            { method: "DELETE", headers: authHeadersA() },
          );
          assert.strictEqual(delRes.status, 200);
          await waitForCondition(() =>
            removedEvents.some(
              (ev) => ev.sessionId === fedTargetId && ev.deleted === true,
            ),
          );

          // 2. Fail first snapshot -> retry snapshot reconciles without resurrecting fedTargetId.
          failFirstSnapshot?.();
          await waitForCondition(() =>
            syncEvents.some(
              (ev) =>
                ev.sessions?.some(
                  (s) => s.id === `ep:${ep.id}:${survivorRemote.id}`,
                ) && ev.bufferedDeletedIds?.includes(fedTargetId),
            ),
          );
          const finalSync = syncEvents.find((ev) =>
            ev.sessions?.some(
              (s) => s.id === `ep:${ep.id}:${survivorRemote.id}`,
            ),
          );
          assert.strictEqual(
            finalSync?.sessions?.some((s) => s.id === fedTargetId),
            false,
          );

          // 3. Timed-out DELETE returns 504 endpoint_outcome_unknown and NEVER retries.
          const timeoutRes = await fetch(
            `http://127.0.0.1:${pPort}/api/v1/sessions/${encodeURIComponent(fedTimeoutId)}?ownerNodeId=${encodeURIComponent(peerNodeId)}`,
            { method: "DELETE", headers: authHeadersA() },
          );
          assert.strictEqual(timeoutRes.status, 504);
          assert.strictEqual(
            ((await timeoutRes.json()) as { code?: string }).code,
            "endpoint_outcome_unknown",
          );
          assert.strictEqual(deleteTimeoutHits, 1);
        } finally {
          releaseTimedOutDelete?.();
          sseCtrl.abort();
          if (sseTask) {
            await sseTask;
          }
          await pProxy.stop().catch(() => undefined);
          customPeer.closeAllConnections?.();
          await new Promise<void>((r) => customPeer.close(() => r()));
        }
      });

      test("SSE session_removed(deleted: true) during syncingSnapshot advances syncVersion so an overlapping stale HTTP GET cannot resurrect the row after SSE drops", async () => {
        const peerNodeId = "99999999-9999-4999-8999-999999999999";
        const deletedRemote = makeBaseSession(
          "sse-del-race-1",
          "Deleted via SSE during sync",
          wsB,
        );
        const survivorRemote = makeBaseSession(
          "sse-survivor-1",
          "Survivor",
          wsB,
        );

        let sseResponse: http.ServerResponse | undefined;
        let sseConnected!: () => void;
        const sseConnectedPromise = new Promise<void>((r) => {
          sseConnected = r;
        });
        let snapshotGetEntered!: () => void;
        const snapshotGetEnteredPromise = new Promise<void>((r) => {
          snapshotGetEntered = r;
        });
        let staleHttpGetEntered!: () => void;
        const staleHttpGetEnteredPromise = new Promise<void>((r) => {
          staleHttpGetEntered = r;
        });
        let releaseStaleHttpGet: (() => void) | undefined;
        let sessionsGetCount = 0;

        const customPort = await findFreePort();
        const customPeer = http.createServer((req, res) => {
          if (req.url === "/health") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ name: "Agent Maestro" }));
            return;
          }
          if (req.url === "/api/v1/podium/node") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                nodeId: peerNodeId,
                hostname: "sse-race-peer",
                version: "3.0.0",
                platform: "linux",
                pathSeparator: "/",
                protocolVersion: 1,
                authRequired: true,
              }),
            );
            return;
          }
          if (req.url?.startsWith("/api/v1/events")) {
            res.writeHead(200, {
              "Content-Type": "text/event-stream; charset=utf-8",
            });
            res.write(": connected\n\n");
            sseResponse = res;
            sseConnected();
            return;
          }
          if (req.method === "GET" && req.url?.startsWith("/api/v1/sessions")) {
            sessionsGetCount += 1;
            if (sessionsGetCount === 1) {
              // Dedicated SSE snapshot sync GET — hold open until SSE drops.
              snapshotGetEntered();
              return;
            }
            if (sessionsGetCount === 2) {
              // Overlapping non-SSE HTTP refresh started during syncingSnapshot
              // that captured pre-delete rows and settles AFTER SSE drops.
              staleHttpGetEntered();
              releaseStaleHttpGet = () => {
                if (!res.writableEnded) {
                  res.writeHead(200, { "Content-Type": "application/json" });
                  res.end(JSON.stringify([deletedRemote, survivorRemote]));
                }
              };
              return;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify([survivorRemote]));
            return;
          }
          res.writeHead(404);
          res.end();
        });
        await new Promise<void>((r) =>
          customPeer.listen(customPort, "127.0.0.1", r),
        );

        const pPort = await findFreePort();
        const pFake = createFakeContext("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
        const pHub = new SessionHub([driverA.driver], {
          idleGraceMs: 0,
          queueHome: path.join(tmpDir, "q-home-sse-race"),
        });
        const pProxy = new ProxyServer(pPort, pFake.context, {
          sessionHub: pHub,
          webDistDir: tmpDir,
          podiumSseKeepAliveMs: 250,
          endpointManagerOptions: {
            hostname: "sse-race-primary",
            upstreamIdleGraceMs: 0,
            probeErrorFloorMs: 0,
            reconnectBackoffBaseMs: 10_000,
            jsonTimeoutMs: 2_000,
          },
        });
        pProxy.setAdminApiKey(PRIMARY_KEY);
        await pProxy.start();

        const sseCtrl = new AbortController();
        const removedEvents: Array<{ sessionId?: string; deleted?: boolean }> =
          [];
        let sseOpen = false;
        let sseTask: Promise<void> | undefined;

        try {
          const addRes = await fetch(
            `http://127.0.0.1:${pPort}/api/v1/endpoints`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({
                name: "SSE Race Peer",
                baseUrl: `http://127.0.0.1:${customPort}`,
                apiKey: "sse-race-key",
              }),
            },
          );
          assert.strictEqual(addRes.status, 201);
          const ep = (await addRes.json()) as { id: string };
          const fedDeletedId = `ep:${ep.id}:${deletedRemote.id}`;

          // Seed sessionsCache with the pre-delete session before cold snapshot sync.
          const epManager = pProxy.getEndpointManager() as unknown as {
            endpoints: Map<
              string,
              {
                sessionsCache: Array<{ id: string }>;
                syncingSnapshot: boolean;
                sseConnected: boolean;
                syncVersion: number;
              }
            >;
            fetchUnfilteredPeerSessions: (
              state: unknown,
            ) => Promise<Array<{ id: string }>>;
          };
          const state = epManager.endpoints.get(ep.id);
          assert.ok(state);
          state.sessionsCache = [
            { id: fedDeletedId },
            { id: `ep:${ep.id}:${survivorRemote.id}` },
          ];

          sseTask = safePeerSseRequest({
            baseUrl: `http://127.0.0.1:${pPort}`,
            path: "/api/v1/events",
            headers: { Authorization: `Bearer ${PRIMARY_KEY}` },
            connectTimeoutMs: 3_000,
            idleTimeoutMs: 5_000,
            maxFrameBytes: 128 * 1024,
            signal: sseCtrl.signal,
            onOpen: () => {
              sseOpen = true;
            },
            onFrame: (f) => {
              if (f.event === "session_removed") {
                removedEvents.push(
                  JSON.parse(f.data) as {
                    sessionId?: string;
                    deleted?: boolean;
                  },
                );
              }
            },
          }).catch(() => undefined);

          await waitForCondition(() => sseOpen);
          await sseConnectedPromise;
          await snapshotGetEnteredPromise;
          assert.strictEqual(state.syncingSnapshot, true);

          // Start an overlapping non-SSE HTTP refresh while syncingSnapshot is true.
          const versionBeforeDelete = state.syncVersion;
          const staleRefresh = epManager.fetchUnfilteredPeerSessions(state);
          await staleHttpGetEnteredPromise;

          // Peer emits confirmed SSE deletion during syncingSnapshot.
          sseResponse?.write(
            `event: session_removed\ndata: ${JSON.stringify({
              type: "session_removed",
              sessionId: deletedRemote.id,
              deleted: true,
            })}\n\n`,
          );
          await waitForCondition(() =>
            removedEvents.some(
              (ev) => ev.sessionId === fedDeletedId && ev.deleted === true,
            ),
          );
          assert.ok(state.syncVersion > versionBeforeDelete);
          assert.strictEqual(
            state.sessionsCache.some((s) => s.id === fedDeletedId),
            false,
          );

          // Drop upstream SSE so sseConnected & syncingSnapshot both become false.
          sseResponse?.destroy();
          await waitForCondition(
            () => !state.sseConnected && !state.syncingSnapshot,
          );

          // Now let the pre-delete HTTP GET finish. Because syncVersion advanced,
          // fetchUnfilteredPeerSessions must NOT overwrite sessionsCache with fedDeletedId.
          releaseStaleHttpGet?.();
          await staleRefresh;
          assert.strictEqual(
            state.sessionsCache.some((s) => s.id === fedDeletedId),
            false,
          );
        } finally {
          releaseStaleHttpGet?.();
          sseCtrl.abort();
          if (sseTask) {
            await sseTask;
          }
          await pProxy.stop().catch(() => undefined);
          customPeer.closeAllConnections?.();
          await new Promise<void>((r) => customPeer.close(() => r()));
        }
      });

      test("proxies all 7 remote session queue routes (up to 2 MiB JSON), rewrites sessionId on HTTP & SSE queue_state, and keeps older peers without queueMessage compatible", async function () {
        this.timeout(15_000);
        const remoteNativeId = "remote-q-1";
        const remoteSession = makeBaseSession(
          remoteNativeId,
          "Remote Queue Session",
          wsB,
          {
            agentId: "claude",
            id: `claude:${remoteNativeId}`,
            status: "running",
            controlMode: "managed",
            capabilities: {
              discoverSessions: true,
              liveTail: true,
              sendMessage: true,
              steerTurn: false,
              queueMessage: true,
              approveInteraction: true,
              interruptTurn: true,
              forkSession: false,
              renameSession: true,
              configureSession: true,
              createSession: true,
            },
          },
        );
        const legacySession = makeBaseSession(
          "legacy-no-queue",
          "Legacy Peer Session",
          wsB,
        );
        // Simulate an older peer omitting `queueMessage` completely.
        delete (legacySession.capabilities as { queueMessage?: boolean })
          .queueMessage;

        const queueHomePeer = await fs.mkdtemp(
          path.join(os.tmpdir(), "am-peer-q-home-"),
        );
        let peerRunning = true;
        const peerSent: string[] = [];
        let peerTurnFinished:
          | ((ev: import("../../agents/types").TurnFinishedEvent) => void)
          | undefined;

        const peerClaudeDriver: AgentDriver = {
          id: "claude",
          async probe() {
            return {
              id: "claude",
              displayName: "Claude Code",
              installed: true,
              storageReadable: true,
              sessionCount: 1,
              capabilities: remoteSession.capabilities,
              warnings: [],
            };
          },
          async listSessions() {
            return [
              {
                ...remoteSession,
                status: peerRunning ? "running" : "idle",
              },
            ];
          },
          async getSession(nativeId) {
            return nativeId === remoteNativeId
              ? {
                  ...remoteSession,
                  status: peerRunning ? "running" : "idle",
                }
              : undefined;
          },
          async getEvents(nativeId, afterSeq = 0) {
            return nativeId === remoteNativeId && afterSeq === 0
              ? [
                  {
                    seq: 1,
                    ts: "2026-12-11T00:00:01.000Z",
                    type: "user_message",
                    id: "ru1",
                    text: "Remote start",
                  },
                ]
              : [];
          },
          hasActiveManagedTurn(nativeId) {
            return nativeId === remoteNativeId && peerRunning;
          },
          setOnTurnFinished(cb) {
            peerTurnFinished = cb;
          },
          async sendMessage(_nativeId, input) {
            peerSent.push(input.text);
            peerRunning = true;
            return { action: "started" };
          },
          startWatching() {},
          stopWatching() {},
        };

        const peerLegacyCodexDriver = createMockDriver({
          workspaceDir: wsB,
          initialSessions: [legacySession],
        });

        const peerPort = await findFreePort();
        const peerFake = createFakeContext(
          "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        );
        const peerHub = new SessionHub(
          [peerClaudeDriver, peerLegacyCodexDriver.driver],
          { idleGraceMs: 0, queueHome: queueHomePeer },
        );
        const peerProxy = new ProxyServer(peerPort, peerFake.context, {
          sessionHub: peerHub,
          webDistDir: tmpDir,
          podiumSseKeepAliveMs: 250,
        });
        peerProxy.setAdminApiKey(PEER_B_KEY);

        const primaryPort = await findFreePort();
        const primaryFake = createFakeContext(
          "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        );
        const primaryHub = new SessionHub([driverA.driver], {
          idleGraceMs: 0,
          queueHome: path.join(tmpDir, "q-home-primary"),
        });
        const primaryProxy = new ProxyServer(primaryPort, primaryFake.context, {
          sessionHub: primaryHub,
          webDistDir: tmpDir,
          podiumSseKeepAliveMs: 250,
          endpointManagerOptions: {
            hostname: "queue-primary",
            upstreamIdleGraceMs: 0,
            probeErrorFloorMs: 0,
            reconnectBackoffBaseMs: 10_000,
            jsonTimeoutMs: 5_000,
          },
        });
        primaryProxy.setAdminApiKey(PRIMARY_KEY);

        const sseCtrl = new AbortController();
        const queueSseFrames: Array<{
          sessionId: string;
          items: Array<{ id: string; text: string }>;
        }> = [];
        let sseTask: Promise<void> | undefined;

        try {
          await peerProxy.start();
          await primaryProxy.start();

          const addRes = await fetch(
            `http://127.0.0.1:${primaryPort}/api/v1/endpoints`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({
                name: "Queue Peer",
                baseUrl: `http://127.0.0.1:${peerPort}`,
                apiKey: PEER_B_KEY,
              }),
            },
          );
          assert.strictEqual(addRes.status, 201);
          const ep = (await addRes.json()) as { id: string };
          const fedId = makeFederatedSessionId(ep.id, remoteSession.id);
          const fedLegacyId = makeFederatedSessionId(ep.id, legacySession.id);

          // Older-peer session without queueMessage remains valid and omits queueMessage.
          const legacyRes = await fetch(
            `http://127.0.0.1:${primaryPort}/api/v1/sessions/${encodeURIComponent(fedLegacyId)}`,
            { headers: { Authorization: `Bearer ${PRIMARY_KEY}` } },
          );
          assert.strictEqual(legacyRes.status, 200);
          const legacyBody = (await legacyRes.json()) as UnifiedSession;
          assert.strictEqual(legacyBody.capabilities.queueMessage, undefined);

          // Open federated session SSE stream to verify `queue_state` allowlist + sessionId rewrite.
          let sseOpen = false;
          sseTask = safePeerSseRequest({
            baseUrl: `http://127.0.0.1:${primaryPort}`,
            path: `/api/v1/sessions/${encodeURIComponent(fedId)}/events?stream=1`,
            headers: { Authorization: `Bearer ${PRIMARY_KEY}` },
            connectTimeoutMs: 3_000,
            idleTimeoutMs: 5_000,
            maxFrameBytes: 2 * 1024 * 1024,
            signal: sseCtrl.signal,
            onOpen: () => {
              sseOpen = true;
            },
            onFrame: (frame) => {
              if (frame.event === "queue_state") {
                queueSseFrames.push(
                  JSON.parse(frame.data) as {
                    sessionId: string;
                    items: Array<{ id: string; text: string }>;
                  },
                );
              }
            },
          }).catch(() => undefined);
          await waitForCondition(() => sseOpen);

          // 1. POST enqueue (multiple valid 60 KiB items totaling > 512 KiB to verify 2 MiB proxy budget!).
          const chunkText = "Q".repeat(60 * 1024);
          const enq1 = await fetch(
            `http://127.0.0.1:${primaryPort}/api/v1/sessions/${encodeURIComponent(fedId)}/queue`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({
                text: chunkText,
                clientRequestId: "fed-req-1",
              }),
            },
          );
          assert.strictEqual(enq1.status, 201);
          const enq1Json = (await enq1.json()) as {
            item: { id: string };
            queue: { sessionId: string; items: Array<{ id: string }> };
          };
          assert.strictEqual(enq1Json.queue.sessionId, fedId);

          // Federated idempotent replay preserves upstream 200 status.
          const enq1Dup = await fetch(
            `http://127.0.0.1:${primaryPort}/api/v1/sessions/${encodeURIComponent(fedId)}/queue`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({
                text: chunkText,
                clientRequestId: "fed-req-1",
              }),
            },
          );
          assert.strictEqual(enq1Dup.status, 200);
          const enq1DupJson = (await enq1Dup.json()) as {
            item: { id: string };
            queue: { sessionId: string };
          };
          assert.strictEqual(enq1DupJson.item.id, enq1Json.item.id);
          assert.strictEqual(enq1DupJson.queue.sessionId, fedId);

          const extraItemIds: string[] = [];
          for (let i = 0; i < 9; i++) {
            const extraRes = await fetch(
              `http://127.0.0.1:${primaryPort}/api/v1/sessions/${encodeURIComponent(fedId)}/queue`,
              {
                method: "POST",
                headers: authHeadersA(),
                body: JSON.stringify({ text: `${i}:${chunkText}` }),
              },
            );
            assert.strictEqual(extraRes.status, 201);
            const extraJson = (await extraRes.json()) as {
              item: { id: string };
            };
            extraItemIds.push(extraJson.item.id);
          }

          const enq2 = await fetch(
            `http://127.0.0.1:${primaryPort}/api/v1/sessions/${encodeURIComponent(fedId)}/queue`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({ text: "Second remote" }),
            },
          );
          assert.strictEqual(enq2.status, 201);
          const enq2Json = (await enq2.json()) as { item: { id: string } };

          // Wait for federated SSE `queue_state` with rewritten federated sessionId (> 512 KiB frame!).
          await waitForCondition(() =>
            queueSseFrames.some(
              (f) => f.sessionId === fedId && f.items.length === 11,
            ),
          );

          // 2. GET snapshot (rewrites sessionId & passes 2 MiB response > 512 KiB default proxy cap).
          const getSnap = await fetch(
            `http://127.0.0.1:${primaryPort}/api/v1/sessions/${encodeURIComponent(fedId)}/queue`,
            { headers: { Authorization: `Bearer ${PRIMARY_KEY}` } },
          );
          assert.strictEqual(getSnap.status, 200);
          const snapText = await getSnap.text();
          assert.ok(
            Buffer.byteLength(snapText, "utf8") > 512 * 1024,
            "expected federated queue snapshot to exceed 512 KiB default proxy cap",
          );
          const snapJson = JSON.parse(snapText) as {
            sessionId: string;
            items: Array<{ id: string }>;
          };
          assert.strictEqual(snapJson.sessionId, fedId);
          assert.strictEqual(snapJson.items.length, 11);

          // Trim extra padding items so reorder/delete checks stay concise.
          for (const extraId of extraItemIds) {
            const delExtra = await fetch(
              `http://127.0.0.1:${primaryPort}/api/v1/sessions/${encodeURIComponent(fedId)}/queue/${encodeURIComponent(extraId)}`,
              {
                method: "DELETE",
                headers: { Authorization: `Bearer ${PRIMARY_KEY}` },
              },
            );
            assert.strictEqual(delExtra.status, 200);
          }

          // 3. PATCH edit
          const patchRes = await fetch(
            `http://127.0.0.1:${primaryPort}/api/v1/sessions/${encodeURIComponent(fedId)}/queue/${encodeURIComponent(enq1Json.item.id)}`,
            {
              method: "PATCH",
              headers: authHeadersA(),
              body: JSON.stringify({ text: "First remote edited" }),
            },
          );
          assert.strictEqual(patchRes.status, 200);
          const patchJson = (await patchRes.json()) as {
            item: { text: string };
            queue: { sessionId: string };
          };
          assert.strictEqual(patchJson.item.text, "First remote edited");
          assert.strictEqual(patchJson.queue.sessionId, fedId);

          // 4. POST reorder (wrapped in `{ queue }`)
          const reorderRes = await fetch(
            `http://127.0.0.1:${primaryPort}/api/v1/sessions/${encodeURIComponent(fedId)}/queue/reorder`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({
                itemIds: [enq2Json.item.id, enq1Json.item.id],
              }),
            },
          );
          assert.strictEqual(reorderRes.status, 200);
          const reorderJson = (await reorderRes.json()) as {
            queue: { sessionId: string; items: Array<{ id: string }> };
          };
          assert.strictEqual(reorderJson.queue.sessionId, fedId);
          assert.deepStrictEqual(
            reorderJson.queue.items.map((i) => i.id),
            [enq2Json.item.id, enq1Json.item.id],
          );

          // 5. Pause via failure on peer, then POST resume via primary (body omitted).
          peerRunning = false;
          peerTurnFinished?.({
            nativeId: remoteNativeId,
            outcome: "failed",
            reason: "peer failed",
          });
          await peerHub.waitForHostQueueIdle();

          const resumeRes = await fetch(
            `http://127.0.0.1:${primaryPort}/api/v1/sessions/${encodeURIComponent(fedId)}/queue/resume`,
            {
              method: "POST",
              headers: { Authorization: `Bearer ${PRIMARY_KEY}` },
            },
          );
          assert.strictEqual(resumeRes.status, 200);
          const resumeJson = (await resumeRes.json()) as {
            queue: { sessionId: string };
          };
          assert.strictEqual(resumeJson.queue.sessionId, fedId);
          await peerHub.waitForHostQueueIdle();
          assert.deepStrictEqual(peerSent, ["Second remote"]);

          // 6. DELETE single item + 7. DELETE clear (wrapped in `{ queue }`)
          const delItemRes = await fetch(
            `http://127.0.0.1:${primaryPort}/api/v1/sessions/${encodeURIComponent(fedId)}/queue/${encodeURIComponent(enq1Json.item.id)}`,
            {
              method: "DELETE",
              headers: { Authorization: `Bearer ${PRIMARY_KEY}` },
            },
          );
          assert.strictEqual(delItemRes.status, 200);
          assert.strictEqual(
            ((await delItemRes.json()) as { queue: { sessionId: string } })
              .queue.sessionId,
            fedId,
          );

          const clearRes = await fetch(
            `http://127.0.0.1:${primaryPort}/api/v1/sessions/${encodeURIComponent(fedId)}/queue`,
            {
              method: "DELETE",
              headers: { Authorization: `Bearer ${PRIMARY_KEY}` },
            },
          );
          assert.strictEqual(clearRes.status, 200);
          assert.strictEqual(
            ((await clearRes.json()) as { queue: { sessionId: string } }).queue
              .sessionId,
            fedId,
          );
        } finally {
          sseCtrl.abort();
          if (sseTask) {
            await sseTask;
          }
          await primaryProxy.stop().catch(() => undefined);
          await peerProxy.stop().catch(() => undefined);
          await fs.rm(queueHomePeer, { recursive: true, force: true });
        }
      });

      test("mixed-version 404 classification maps plain-text Hono 404 to 501, preserves JSON 404, and flags incompatible protocolVersion without retrying", async function () {
        this.timeout(10_000);
        const peerNodeId = "77777777-7777-4777-8777-777777777777";
        let peerProtocolVersion = 1;
        let peerFeatures: string[] | undefined = ["queue"];
        const customPort = await findFreePort();
        const customServer = http.createServer((req, res) => {
          if (req.url === "/health") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                name: "Agent Maestro",
                nodeIdHash: computeNodeIdHash(peerNodeId),
              }),
            );
            return;
          }
          if (req.url === "/api/v1/podium/node") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                nodeId: peerNodeId,
                hostname: "older-box",
                version: "3.1.0",
                platform: "linux",
                pathSeparator: "/",
                protocolVersion: peerProtocolVersion,
                authRequired: true,
                ...(peerFeatures ? { features: peerFeatures } : {}),
              }),
            );
            return;
          }
          // Missing route on older peer: plain-text Hono 404 without JSON body.
          if (req.url?.includes("/queue/reorder")) {
            res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("404 Not Found");
            return;
          }
          // Genuine codeless JSON 404 (matching v3.0-v3.2 session-not-found responses).
          if (req.url?.includes("/sessions/codex%3Aghost")) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ message: "Session not found" }));
            return;
          }
          // Genuine coded JSON 404 (queue item gone).
          if (req.url?.includes("/queue/missing-item")) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                code: "queue_item_not_found",
                message: "Queued item not found",
              }),
            );
            return;
          }
          if (req.url?.startsWith("/api/v1/sessions")) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end("[]");
            return;
          }
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("404 Not Found");
        });
        await new Promise<void>((r) =>
          customServer.listen(customPort, "127.0.0.1", r),
        );

        try {
          const addRes = await fetch(
            `http://127.0.0.1:${portA}/api/v1/endpoints`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({
                name: "Older Box",
                baseUrl: `http://127.0.0.1:${customPort}`,
                apiKey: PEER_B_KEY,
              }),
            },
          );
          assert.strictEqual(addRes.status, 201);
          const ep = (await addRes.json()) as {
            id: string;
            features?: string[];
          };
          assert.deepStrictEqual(ep.features, ["queue"]);

          // Plain-text 404 -> 501 endpoint_feature_unsupported; endpoint stays connected.
          const unsupportedRes = await fetch(
            `http://127.0.0.1:${portA}/api/v1/sessions/${encodeURIComponent(`ep:${ep.id}:codex:s1`)}/queue/reorder`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({ itemIds: ["a"] }),
            },
          );
          assert.strictEqual(unsupportedRes.status, 501);
          const unsupportedBody = (await unsupportedRes.json()) as {
            code: string;
            message: string;
          };
          assert.strictEqual(
            unsupportedBody.code,
            "endpoint_feature_unsupported",
          );
          assert.match(unsupportedBody.message, /Older Box/);
          assert.match(unsupportedBody.message, /v3\.1\.0/);
          assert.strictEqual(
            proxyA
              .getEndpointManager()
              .listPublicEndpoints()
              .find((e) => e.id === ep.id)?.status,
            "connected",
          );

          // Codeless JSON 404 stays 404 (not misclassified as 501).
          const missingSession = await fetch(
            `http://127.0.0.1:${portA}/api/v1/sessions/${encodeURIComponent(`ep:${ep.id}:codex:ghost`)}`,
            { headers: { Authorization: `Bearer ${PRIMARY_KEY}` } },
          );
          assert.strictEqual(missingSession.status, 404);
          const missingSessionBody = (await missingSession.json()) as {
            code?: string;
            message: string;
          };
          assert.notStrictEqual(
            missingSessionBody.code,
            "endpoint_feature_unsupported",
          );

          // Coded JSON 404 preserves upstream code.
          const missingItem = await fetch(
            `http://127.0.0.1:${portA}/api/v1/sessions/${encodeURIComponent(`ep:${ep.id}:codex:s1`)}/queue/missing-item`,
            {
              method: "DELETE",
              headers: { Authorization: `Bearer ${PRIMARY_KEY}` },
            },
          );
          assert.strictEqual(missingItem.status, 404);
          assert.strictEqual(
            ((await missingItem.json()) as { code: string }).code,
            "queue_item_not_found",
          );

          // Incompatible protocolVersion: 2 -> 502 endpoint_incompatible, mapped to auth_error.
          peerProtocolVersion = 2;
          const incompatTest = await fetch(
            `http://127.0.0.1:${portA}/api/v1/endpoints/${ep.id}/test`,
            { method: "POST", headers: authHeadersA() },
          );
          assert.strictEqual(incompatTest.status, 200);
          const incompatBody = (await incompatTest.json()) as {
            ok: boolean;
            code?: string;
            message?: string;
          };
          assert.strictEqual(incompatBody.ok, false);
          assert.strictEqual(incompatBody.code, "endpoint_incompatible");
          assert.match(incompatBody.message ?? "", /protocol v2/i);
          assert.match(incompatBody.message ?? "", /Test Connection/i);

          const updatedEp = proxyA
            .getEndpointManager()
            .listPublicEndpoints()
            .find((e) => e.id === ep.id);
          assert.strictEqual(updatedEp?.status, "auth_error");
          assert.strictEqual(updatedEp?.lastErrorCode, "endpoint_incompatible");
        } finally {
          customServer.closeAllConnections?.();
          await new Promise<void>((r) => customServer.close(() => r()));
        }
      });

      test("/health exposes nodeIdHash strictly to non-browser peer probes (X-AM-Peer-Hop: 1 without Origin)", async () => {
        const expectedHash = proxyB.getEndpointManager().getLocalNodeIdHash();
        assert.match(expectedHash, /^[0-9a-f]{16}$/);

        // Plain health probe omits nodeIdHash.
        const plainRes = await fetch(`http://127.0.0.1:${portB}/health`);
        assert.strictEqual(plainRes.status, 200);
        assert.deepStrictEqual(await plainRes.json(), {
          name: "Agent Maestro",
        });

        // Browser-origin probe with spoofed X-AM-Peer-Hop omits nodeIdHash.
        const browserRes = await fetch(`http://127.0.0.1:${portB}/health`, {
          headers: {
            "X-AM-Peer-Hop": "1",
            Origin: `http://127.0.0.1:${portB}`,
          },
        });
        assert.strictEqual(browserRes.status, 200);
        assert.deepStrictEqual(await browserRes.json(), {
          name: "Agent Maestro",
        });

        // Server-to-server peer probe receives nodeIdHash and no queue-owner header.
        const peerRes = await fetch(`http://127.0.0.1:${portB}/health`, {
          headers: { "X-AM-Peer-Hop": "1" },
        });
        assert.strictEqual(peerRes.status, 200);
        assert.deepStrictEqual(await peerRes.json(), {
          name: "Agent Maestro",
          nodeIdHash: expectedHash,
        });
      });

      test("silent Dev Tunnel OBO, active tunnel discovery, 5s list cache, and Private Dev Tunnel URL-rotation saved-key reuse", async function () {
        this.timeout(12_000);
        const origin1 = "https://box1-23333.usw2.devtunnels.ms";
        const origin2 = "https://box2-23333.usw2.devtunnels.ms";
        const originOtherPort = "https://box1-8080.usw2.devtunnels.ms";
        const originWrongMachine = "https://other-23333.usw2.devtunnels.ms";
        const originLegacy = "https://legacy-23333.usw2.devtunnels.ms";
        const nodeId1 = "88888888-8888-4888-8888-888888888888";
        const nodeIdOther = "99999999-9999-4999-8999-999999999999";
        const authRedirectFor = (targetOrigin: string) =>
          "https://global.rel.tunnels.api.visualstudio.com/auth/login?redirect=" +
          encodeURIComponent(targetOrigin);

        let clock = 10_000;
        let listCalls = 0;
        let grantCalls = 0;
        const provider = new VSCodeTunnelProvider(
          async () => ({ accessToken: "gh-silent-token" }),
          async (input) => {
            const url = new URL(String(input));
            if (url.pathname === "/tunnels") {
              listCalls++;
              return Response.json({
                value: [
                  {
                    value: [
                      {
                        tunnelId: "box1-id",
                        clusterId: "usw2",
                        ports: [{ portNumber: 23333 }, { portNumber: 8080 }],
                        endpoints: [
                          {
                            portUriFormat:
                              "https://box1-{port}.usw2.devtunnels.ms/",
                          },
                        ],
                      },
                      {
                        tunnelId: "box2-id",
                        clusterId: "usw2",
                        ports: [{ portNumber: 23333 }],
                        endpoints: [
                          {
                            portUriFormat:
                              "https://box2-{port}.usw2.devtunnels.ms/",
                          },
                        ],
                      },
                      {
                        tunnelId: "other-id",
                        clusterId: "usw2",
                        ports: [{ portNumber: 23333 }],
                        endpoints: [
                          {
                            portUriFormat:
                              "https://other-{port}.usw2.devtunnels.ms/",
                          },
                        ],
                      },
                      {
                        tunnelId: "legacy-id",
                        clusterId: "usw2",
                        ports: [{ portNumber: 23333 }],
                        endpoints: [
                          {
                            portUriFormat:
                              "https://legacy-{port}.usw2.devtunnels.ms/",
                          },
                        ],
                      },
                    ],
                  },
                ],
              });
            }
            if (url.pathname.includes("/ports/")) {
              grantCalls++;
              const parts = url.pathname.split("/");
              const tid = parts[2];
              const portNum = Number(parts[4]);
              return Response.json({
                tunnelId: tid,
                portNumber: portNum,
                accessTokens: { connect: `connect-${tid}-${grantCalls}` },
              });
            }
            return new Response("not found", { status: 404 });
          },
          () => clock,
        );

        const oboPort = await findFreePort();
        const oboFake = createFakeContext(
          "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        );
        const oboHub = new SessionHub([], {
          idleGraceMs: 0,
          queueHome: path.join(tmpDir, "q-home-obo"),
        });
        const oboProxy = new ProxyServer(oboPort, oboFake.context, {
          sessionHub: oboHub,
          webDistDir: tmpDir,
          endpointManagerOptions: {
            hostname: "obo-primary",
            upstreamIdleGraceMs: 0,
            probeErrorFloorMs: 0,
            now: () => clock,
            tunnelProvider: provider,
          },
        });
        oboProxy.setAdminApiKey(PRIMARY_KEY);

        const sentRequests: Array<{
          baseUrl: string;
          path: string;
          hasAuth: boolean;
          hasTunnel: boolean;
        }> = [];
        const jsonMock = mock.method(
          transport,
          "safePeerJsonRequest",
          async (input: transport.PeerJsonRequestInput) => {
            sentRequests.push({
              baseUrl: input.baseUrl,
              path: input.path,
              hasAuth: Boolean(input.headers?.Authorization),
              hasTunnel: Boolean(input.headers?.["X-Tunnel-Authorization"]),
            });
            const target = normalizeAndValidateEndpointUrl(input.baseUrl);
            const ok = (body: unknown, status = 200) => ({
              target,
              status,
              headers: { "content-type": "application/json" },
              bodyText: JSON.stringify(body),
            });
            if (!input.headers?.["X-Tunnel-Authorization"]) {
              return {
                target,
                status: 302,
                headers: { location: authRedirectFor(input.baseUrl) },
                bodyText: "",
              };
            }
            if (input.path === "/health") {
              if (input.baseUrl === originLegacy) {
                return ok({ name: "Agent Maestro" });
              }
              const hash =
                input.baseUrl === originWrongMachine
                  ? computeNodeIdHash(nodeIdOther)
                  : computeNodeIdHash(nodeId1);
              return ok({ name: "Agent Maestro", nodeIdHash: hash });
            }
            if (input.path === "/api/v1/podium/node") {
              const nid =
                input.baseUrl === originWrongMachine ? nodeIdOther : nodeId1;
              return ok({
                nodeId: nid,
                hostname: nid === nodeId1 ? "devbox-1" : "other-box",
                version: "3.2.0",
                platform: "linux",
                pathSeparator: "/",
                protocolVersion: 1,
                authRequired: true,
              });
            }
            return ok([]);
          },
        );

        try {
          await oboProxy.start();
          const base = `http://127.0.0.1:${oboPort}`;

          // 1) discover-tunnels guards: peer-hop -> 400; cookie without Origin -> 403; keyless -> 403.
          const peerHopDiscover = await fetch(
            `${base}/api/v1/endpoints/discover-tunnels`,
            {
              method: "POST",
              headers: { ...authHeadersA(), "X-AM-Peer-Hop": "1" },
            },
          );
          assert.strictEqual(peerHopDiscover.status, 400);

          const login = await fetch(`${base}/api/v1/auth/session`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ apiKey: PRIMARY_KEY }),
          });
          const cookie = login.headers.get("set-cookie")?.split(";")[0];
          assert.ok(cookie);

          const cookieNoOrigin = await fetch(
            `${base}/api/v1/endpoints/discover-tunnels`,
            {
              method: "POST",
              headers: { Cookie: cookie },
            },
          );
          assert.strictEqual(cookieNoOrigin.status, 403);

          // Same-origin cookie browser discovers tunnels (and populates 5s cache).
          const discoverRes = await fetch(
            `${base}/api/v1/endpoints/discover-tunnels`,
            {
              method: "POST",
              headers: { Cookie: cookie, Origin: base },
            },
          );
          assert.strictEqual(discoverRes.status, 200);
          const discovered = (await discoverRes.json()) as {
            tunnels: Array<{
              origin: string;
              port: number;
              matchesDefaultPort: boolean;
              alreadyPairedName?: string;
            }>;
          };
          assert.strictEqual(discovered.tunnels.length, 5);
          assert.strictEqual(listCalls, 1);

          // 2) Candidate Test uses silent OBO ephemerally without occupying grant slot,
          //    and reuses the 5s tunnel list cache (no extra /tunnels call!).
          const candTest = await fetch(`${base}/api/v1/endpoints/test`, {
            method: "POST",
            headers: authHeadersA(),
            body: JSON.stringify({ baseUrl: origin1, apiKey: PEER_B_KEY }),
          });
          assert.strictEqual(candTest.status, 200);
          assert.strictEqual(
            ((await candTest.json()) as { ok: boolean }).ok,
            true,
          );
          assert.strictEqual(
            listCalls,
            1,
            "expected 5s list cache hit on Test",
          );
          assert.deepStrictEqual(
            oboProxy.getEndpointManager().privateTunnelOrigins(),
            [],
            "candidate test must not hold a durable or pending grant slot",
          );

          // 3) Create Endpoint binds durable grant + privateTunnelProvider via silent OBO,
          //    still reusing the 5s list cache.
          const createdRes = await fetch(`${base}/api/v1/endpoints`, {
            method: "POST",
            headers: authHeadersA(),
            body: JSON.stringify({
              name: "Devbox 1",
              baseUrl: origin1,
              apiKey: PEER_B_KEY,
            }),
          });
          assert.strictEqual(createdRes.status, 201);
          const ep = (await createdRes.json()) as {
            id: string;
            privateTunnel?: boolean;
          };
          assert.strictEqual(ep.privateTunnel, true);
          assert.strictEqual(
            listCalls,
            1,
            "expected 5s list cache hit on Save",
          );

          // Discover now marks origin1 as alreadyPairedName.
          const discoverAfter = await fetch(
            `${base}/api/v1/endpoints/discover-tunnels`,
            {
              method: "POST",
              headers: authHeadersA(),
            },
          );
          const discoveredAfter = (await discoverAfter.json()) as {
            tunnels: Array<{ origin: string; alreadyPairedName?: string }>;
          };
          assert.strictEqual(
            discoveredAfter.tunnels.find((t) => t.origin === origin1)
              ?.alreadyPairedName,
            "Devbox 1",
          );
          assert.strictEqual(
            discoveredAfter.tunnels.find((t) => t.origin === originOtherPort)
              ?.alreadyPairedName,
            undefined,
          );

          // 4) Edit-mode URL rotation Test via POST /endpoints/{id}/test { baseUrl }
          //    verifies /health nodeIdHash BEFORE sending saved API key.
          sentRequests.length = 0;
          const wrongRotTest = await fetch(
            `${base}/api/v1/endpoints/${ep.id}/test`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({ baseUrl: originWrongMachine }),
            },
          );
          assert.strictEqual(wrongRotTest.status, 200);
          const wrongRotBody = (await wrongRotTest.json()) as {
            ok: boolean;
            code?: string;
          };
          assert.strictEqual(wrongRotBody.ok, false);
          assert.strictEqual(wrongRotBody.code, "node_mismatch");
          assert.strictEqual(
            sentRequests.some((r) => r.hasAuth),
            false,
            "saved API key must NEVER be transmitted when /health nodeIdHash mismatches",
          );

          // Legacy peer lacking nodeIdHash rejects saved-key reuse before Step 2.
          sentRequests.length = 0;
          const legacyRotTest = await fetch(
            `${base}/api/v1/endpoints/${ep.id}/test`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({ baseUrl: originLegacy }),
            },
          );
          const legacyRotBody = (await legacyRotTest.json()) as {
            ok: boolean;
            code?: string;
          };
          assert.strictEqual(legacyRotBody.ok, false);
          assert.strictEqual(
            legacyRotBody.code,
            "api_key_required_on_url_change",
          );
          assert.strictEqual(
            sentRequests.some((r) => r.hasAuth),
            false,
          );

          // Non-tunnel URL rotation without key is still rejected.
          const nonTunnelRot = await fetch(
            `${base}/api/v1/endpoints/${ep.id}`,
            {
              method: "PATCH",
              headers: authHeadersA(),
              body: JSON.stringify({ baseUrl: "https://lan.example:23333" }),
            },
          );
          assert.strictEqual(nonTunnelRot.status, 400);
          assert.strictEqual(
            ((await nonTunnelRot.json()) as { code: string }).code,
            "api_key_required_on_url_change",
          );

          // Same-node rotated Private Dev Tunnel URL succeeds on Test (non-mutating) and PATCH (rebinds secret & grant).
          const goodRotTest = await fetch(
            `${base}/api/v1/endpoints/${ep.id}/test`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({ baseUrl: origin2 }),
            },
          );
          const goodRotBody = (await goodRotTest.json()) as { ok: boolean };
          assert.strictEqual(goodRotBody.ok, true);
          assert.strictEqual(
            oboProxy.getEndpointManager().listPublicEndpoints()[0].baseUrl,
            origin1,
            "rotation test must not mutate saved endpoint",
          );

          const goodRotPatch = await fetch(
            `${base}/api/v1/endpoints/${ep.id}`,
            {
              method: "PATCH",
              headers: authHeadersA(),
              body: JSON.stringify({ baseUrl: origin2 }),
            },
          );
          assert.strictEqual(goodRotPatch.status, 200);
          const patched = (await goodRotPatch.json()) as {
            id: string;
            baseUrl: string;
            hasApiKey: boolean;
            privateTunnel?: boolean;
            replacedEndpointId?: string;
          };
          assert.strictEqual(patched.id, ep.id);
          assert.strictEqual(patched.baseUrl, origin2);
          assert.strictEqual(patched.hasApiKey, true);
          assert.strictEqual(patched.privateTunnel, true);
          assert.strictEqual(patched.replacedEndpointId, undefined);

          // 5) Explicit Disconnect is NOT silently undone by ordinary Test,
          //    dryRun reconnect probes without persisting privateTunnel,
          //    and reconnectPrivateTunnel: true (without dryRun) restores it.
          await oboProxy.getEndpointManager().setPrivateTunnel(origin2);
          const ordinaryTest = await fetch(
            `${base}/api/v1/endpoints/${ep.id}/test`,
            { method: "POST", headers: authHeadersA() },
          );
          const ordinaryBody = (await ordinaryTest.json()) as {
            ok: boolean;
            code?: string;
          };
          assert.strictEqual(ordinaryBody.ok, false);
          assert.strictEqual(ordinaryBody.code, "tunnel_auth_required");

          const dryRunReconnectTest = await fetch(
            `${base}/api/v1/endpoints/${ep.id}/test`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({
                reconnectPrivateTunnel: true,
                dryRun: true,
              }),
            },
          );
          assert.strictEqual(dryRunReconnectTest.status, 200);
          assert.strictEqual(
            ((await dryRunReconnectTest.json()) as { ok: boolean }).ok,
            true,
          );
          assert.strictEqual(
            oboProxy.getEndpointManager().listPublicEndpoints()[0]
              .privateTunnel,
            undefined,
            "dryRun reconnect probe must not persist privateTunnel before Save",
          );

          const reconnectTest = await fetch(
            `${base}/api/v1/endpoints/${ep.id}/test`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({ reconnectPrivateTunnel: true }),
            },
          );
          assert.strictEqual(reconnectTest.status, 200);
          assert.strictEqual(
            ((await reconnectTest.json()) as { ok: boolean }).ok,
            true,
          );
          assert.strictEqual(
            oboProxy.getEndpointManager().listPublicEndpoints()[0]
              .privateTunnel,
            true,
          );

          // 6) Provider-scoped reset invalidates the 5s list cache.
          oboProxy.getEndpointManager().resetPrivateAuthentication("github");
          await fetch(`${base}/api/v1/endpoints/discover-tunnels`, {
            method: "POST",
            headers: authHeadersA(),
          });
          assert.strictEqual(
            listCalls,
            2,
            "resetPrivateAuthentication('github') must clear the list cache",
          );

          // 7) Keyless primary cannot use discover-tunnels or reconnectPrivateTunnel (403).
          oboProxy.setAdminApiKey(null);
          const keylessDiscover = await fetch(
            `${base}/api/v1/endpoints/discover-tunnels`,
            { method: "POST" },
          );
          assert.strictEqual(keylessDiscover.status, 403);
          const keylessReconnect = await fetch(
            `${base}/api/v1/endpoints/${ep.id}/test`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ reconnectPrivateTunnel: true }),
            },
          );
          assert.strictEqual(keylessReconnect.status, 403);
        } finally {
          jsonMock.mock.restore();
          await oboProxy.stop().catch(() => undefined);
        }
      });

      test("R1 council regressions: public Dev Tunnel stays public under OBO, same-alias tunnelId recreation reconnects, auth reset invalidates in-flight cache/pairing, concurrent discovery coalesces with signals, and SSE 501 keeps peer connected", async function () {
        this.timeout(12_000);
        const publicOrigin = "https://pub1-23333.usw2.devtunnels.ms";
        const recreatedOrigin = "https://rec1-23333.usw2.devtunnels.ms";
        const publicNodeId = "12121212-1212-4121-8121-121212121212";
        const recNodeId = "34343434-3434-4343-8343-343434343434";

        let clock = 50_000;
        let currentRecTunnelId = "rec1-old";
        let listCalls = 0;
        let holdListFetch: (() => void) | undefined;
        let deferNextList = false;
        const releaseHeldListFetch = () => {
          const fn = holdListFetch;
          holdListFetch = undefined;
          fn?.();
        };

        const provider = new VSCodeTunnelProvider(
          async () => ({ accessToken: "gh-token-r1" }),
          async (input) => {
            const url = new URL(String(input));
            if (url.pathname === "/tunnels") {
              listCalls++;
              if (deferNextList) {
                deferNextList = false;
                await new Promise<void>((r) => {
                  holdListFetch = r;
                });
              }
              return Response.json({
                value: [
                  {
                    value: [
                      {
                        tunnelId: "pub1-id",
                        clusterId: "usw2",
                        ports: [{ portNumber: 23333 }],
                        endpoints: [
                          {
                            portUriFormat:
                              "https://pub1-{port}.usw2.devtunnels.ms/",
                          },
                        ],
                      },
                      {
                        tunnelId: currentRecTunnelId,
                        clusterId: "usw2",
                        ports: [{ portNumber: 23333 }],
                        endpoints: [
                          {
                            portUriFormat:
                              "https://rec1-{port}.usw2.devtunnels.ms/",
                          },
                        ],
                      },
                    ],
                  },
                ],
              });
            }
            if (url.pathname.includes("/ports/")) {
              const parts = url.pathname.split("/");
              const reqTunnelId = parts[2];
              if (
                reqTunnelId !== "pub1-id" &&
                reqTunnelId !== currentRecTunnelId
              ) {
                return new Response("not found", { status: 404 });
              }
              return Response.json({
                tunnelId: reqTunnelId,
                portNumber: Number(parts[4]),
                accessTokens: { connect: `tok-${reqTunnelId}` },
              });
            }
            return new Response("not found", { status: 404 });
          },
          () => clock,
        );

        // 1) Coalescing with AbortSignals + stale-cache guard across clearCache().
        deferNextList = true;
        const c1 = new AbortController();
        const c2 = new AbortController();
        const p1 = provider.listActive(c1.signal);
        const p2 = provider.listActive(c2.signal);
        await waitForCondition(() => Boolean(holdListFetch));
        assert.strictEqual(
          listCalls,
          1,
          "concurrent listActive calls with AbortSignals must coalesce",
        );
        // Aborting caller 1 must not abort caller 2.
        c1.abort();
        await assert.rejects(p1);
        releaseHeldListFetch();
        const list2 = await p2;
        assert.strictEqual(list2.length, 2);

        // Clear cache while a list fetch is in flight -> late result must NOT repopulate cache.
        provider.clearCache("github");
        deferNextList = true;
        const staleListPromise = provider.listActive(
          new AbortController().signal,
        );
        await waitForCondition(() => Boolean(holdListFetch));
        assert.strictEqual(listCalls, 2);
        provider.clearCache("github");
        releaseHeldListFetch();
        await staleListPromise;
        // Next call must miss cache and hit /tunnels again.
        await provider.listActive(new AbortController().signal);
        assert.strictEqual(
          listCalls,
          3,
          "stale in-flight listing must not repopulate cache after clearCache()",
        );

        // R2 regression: clearCache() during session() await must prevent stale
        // session's listing from populating cache, and a failing shared listing
        // must NOT emit an unhandledRejection.
        let sessionListCalls = 0;
        let releaseSession!: () => void;
        const pendingSessionList = new Promise<void>((r) => {
          releaseSession = r;
        });
        const deferredSessionProvider = new VSCodeTunnelProvider(
          async () => {
            await pendingSessionList;
            return { accessToken: "gh-old-acct" };
          },
          async () => {
            sessionListCalls++;
            return Response.json({ value: [{ value: [] }] });
          },
          () => clock,
        );
        const oldAcctPromise = deferredSessionProvider.listActive(
          new AbortController().signal,
        );
        // Reset auth BEFORE session() resolves.
        deferredSessionProvider.clearCache("github");
        releaseSession();
        await oldAcctPromise;
        assert.strictEqual(sessionListCalls, 1);
        // Subsequent call must miss cache because oldAcctPromise captured pre-reset epoch.
        await deferredSessionProvider.listActive(new AbortController().signal);
        assert.strictEqual(
          sessionListCalls,
          2,
          "auth reset during session() await must invalidate resulting cache write",
        );

        const failingProvider = new VSCodeTunnelProvider(
          async () => ({ accessToken: "gh-r2" }),
          async () => new Response("down", { status: 503 }),
          () => clock,
        );
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => {
          unhandled.push(reason);
        };
        process.on("unhandledRejection", onUnhandled);
        try {
          await assert.rejects(() =>
            failingProvider.listActive(new AbortController().signal),
          );
          await new Promise((r) => setTimeout(r, 20));
          assert.strictEqual(
            unhandled.length,
            0,
            "failed shared listing must not leak an unhandledRejection",
          );
        } finally {
          process.off("unhandledRejection", onUnhandled);
        }

        // 2) Public Dev Tunnel owned by the same GitHub account stays public & keyless-compatible,
        //    and same-alias recreated Private Dev Tunnel can be rebound via Reconnect.
        const r1Port = await findFreePort();
        const r1Fake = createFakeContext(
          "56565656-5656-4565-8565-565656565656",
        );
        const r1Proxy = new ProxyServer(r1Port, r1Fake.context, {
          sessionHub: new SessionHub([], {
            idleGraceMs: 0,
            queueHome: path.join(tmpDir, "q-home-r1"),
          }),
          webDistDir: tmpDir,
          endpointManagerOptions: {
            hostname: "r1-primary",
            upstreamIdleGraceMs: 0,
            probeErrorFloorMs: 0,
            reconnectBackoffBaseMs: 25,
            now: () => clock,
            tunnelProvider: provider,
          },
        });
        r1Proxy.setAdminApiKey(PRIMARY_KEY);

        const jsonMock = mock.method(
          transport,
          "safePeerJsonRequest",
          async (input: transport.PeerJsonRequestInput) => {
            const target = normalizeAndValidateEndpointUrl(input.baseUrl);
            const ok = (body: unknown, status = 200) => ({
              target,
              status,
              headers: { "content-type": "application/json" },
              bodyText: JSON.stringify(body),
            });
            // Public tunnel accepts requests without X-Tunnel-Authorization.
            if (input.baseUrl === publicOrigin) {
              if (input.path === "/health") {
                return ok({ name: "Agent Maestro" });
              }
              if (input.path === "/api/v1/podium/node") {
                return ok({
                  nodeId: publicNodeId,
                  hostname: "public-devbox",
                  version: "3.2.0",
                  platform: "linux",
                  pathSeparator: "/",
                  protocolVersion: 1,
                  authRequired: false,
                });
              }
              return ok([]);
            }
            // Private tunnel requires ticket matching currentRecTunnelId.
            if (
              input.headers?.["X-Tunnel-Authorization"] !==
              `tunnel tok-${currentRecTunnelId}`
            ) {
              return {
                target,
                status: 302,
                headers: {
                  location:
                    "https://global.rel.tunnels.api.visualstudio.com/auth/login?redirect=" +
                    encodeURIComponent(input.baseUrl),
                },
                bodyText: "",
              };
            }
            if (input.path === "/health") {
              return ok({
                name: "Agent Maestro",
                nodeIdHash: computeNodeIdHash(recNodeId),
              });
            }
            if (input.path === "/api/v1/podium/node") {
              return ok({
                nodeId: recNodeId,
                hostname: "recreated-devbox",
                version: "3.2.0",
                platform: "linux",
                pathSeparator: "/",
                protocolVersion: 1,
                authRequired: true,
              });
            }
            return ok([]);
          },
        );

        try {
          await r1Proxy.start();
          const base = `http://127.0.0.1:${r1Port}`;

          // Public tunnel owned by same GitHub account pairs as public (privateTunnel !== true)
          // and supports allowUnauthenticatedRemote.
          const pubRes = await fetch(`${base}/api/v1/endpoints`, {
            method: "POST",
            headers: authHeadersA(),
            body: JSON.stringify({
              name: "Public Box",
              baseUrl: publicOrigin,
              allowUnauthenticatedRemote: true,
            }),
          });
          assert.strictEqual(pubRes.status, 201);
          const pubEp = (await pubRes.json()) as {
            id: string;
            privateTunnel?: boolean;
          };
          assert.strictEqual(pubEp.privateTunnel, undefined);

          // Private tunnel pairs via silent OBO with rec1-old.
          const recRes = await fetch(`${base}/api/v1/endpoints`, {
            method: "POST",
            headers: authHeadersA(),
            body: JSON.stringify({
              name: "Recreated Box",
              baseUrl: recreatedOrigin,
              apiKey: PEER_B_KEY,
            }),
          });
          assert.strictEqual(recRes.status, 201);
          const recEp = (await recRes.json()) as {
            id: string;
            privateTunnel?: boolean;
          };
          assert.strictEqual(recEp.privateTunnel, true);

          // Tunnel is recreated under the SAME alias with a NEW tunnelId while
          // the 5s listing cache STILL holds rec1-old:
          // 1) resolveAndIssueSilent retries once bypassing cache when /ports/ returns 404 for the cached ID.
          currentRecTunnelId = "rec1-v2";
          const silentRetry = await provider.resolveAndIssueSilent(
            recreatedOrigin,
            new AbortController().signal,
          );
          assert.strictEqual(silentRetry.id, "rec1-v2.usw2");
          assert.strictEqual(silentRetry.ticket.token, "tok-rec1-v2");

          // 2) Recreate again to rec1-new WITHOUT clearing the cache (cache still holds rec1-v2).
          //    Explicit Reconnect on an existing grant must bypass the stale cache and bind rec1-new.
          currentRecTunnelId = "rec1-new";
          const reboundTest = await fetch(
            `${base}/api/v1/endpoints/${recEp.id}/test`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({ reconnectPrivateTunnel: true }),
            },
          );
          assert.strictEqual(reboundTest.status, 200);
          assert.strictEqual(
            ((await reboundTest.json()) as { ok: boolean }).ok,
            true,
          );

          // Same-tunnelId Reconnect must increment generation so an overlapping
          // ordinary Test holding the pre-reconnect ticket cannot overwrite the
          // reconnected endpoint as unreachable when its old ticket fails the
          // current-ticket check (`endpoint_modified`).
          const mgr = r1Proxy.getEndpointManager();
          const epBeforeRace = mgr
            .listPublicEndpoints()
            .find((e) => e.id === recEp.id);
          assert.strictEqual(epBeforeRace?.privateTunnel, true);
          let holdSlowOrdinaryTest: (() => void) | undefined;
          let slowTestBlocked = false;
          const prevMockImpl = transport.safePeerJsonRequest;
          const raceMock = mock.method(
            transport,
            "safePeerJsonRequest",
            async (input: transport.PeerJsonRequestInput) => {
              if (
                input.baseUrl === recreatedOrigin &&
                input.path === "/health" &&
                !slowTestBlocked
              ) {
                slowTestBlocked = true;
                await new Promise<void>((r) => {
                  holdSlowOrdinaryTest = r;
                });
              }
              return prevMockImpl(input);
            },
          );
          try {
            const slowOrdinaryPromise = mgr.testSavedEndpoint(recEp.id);
            await waitForCondition(() => Boolean(holdSlowOrdinaryTest));
            // Same-tunnelId Reconnect completes while ordinary Test is paused on /health.
            const sameIdReconnect = await mgr.testSavedEndpoint(recEp.id, {
              reconnectPrivateTunnel: true,
              allowSilentTunnelObo: true,
            });
            assert.strictEqual(sameIdReconnect.ok, true);
            const releaseSlow = holdSlowOrdinaryTest;
            holdSlowOrdinaryTest = undefined;
            releaseSlow?.();
            const slowResult = await slowOrdinaryPromise;
            assert.strictEqual(slowResult.ok, false);
            assert.strictEqual(slowResult.code, "endpoint_modified");
            const epAfterRace = mgr
              .listPublicEndpoints()
              .find((e) => e.id === recEp.id);
            assert.strictEqual(
              epAfterRace?.status,
              "connected",
              "stale ordinary Test must not overwrite a same-ID reconnected endpoint as unreachable",
            );

            // Same-tunnelId Reconnect must also stop and restart an already-open
            // global SSE stream so live frames under the new generation are not
            // silently discarded as stale.
            let sseOpenCount = 0;
            let sseAbortedFirst = false;
            const sseMock = mock.method(
              transport,
              "safePeerSseRequest",
              async (input: transport.PeerSseRequestInput) => {
                if (!input.path.startsWith("/api/v1/events")) {
                  return;
                }
                const isTarget = input.baseUrl === recreatedOrigin;
                const idx = isTarget ? ++sseOpenCount : 0;
                input.onOpen?.(
                  { status: 200, headers: {} },
                  { pause() {}, resume() {} },
                );
                await new Promise<void>((resolve) => {
                  input.signal?.addEventListener(
                    "abort",
                    () => {
                      if (idx === 1) {
                        sseAbortedFirst = true;
                      }
                      resolve();
                    },
                    { once: true },
                  );
                });
              },
            );
            const offSse = mgr.subscribeFederatedEvents(() => {});
            try {
              await waitForCondition(() => sseOpenCount === 1, 2_000);
              const sseReconnect = await mgr.testSavedEndpoint(recEp.id, {
                reconnectPrivateTunnel: true,
                allowSilentTunnelObo: true,
              });
              assert.strictEqual(sseReconnect.ok, true);
              await waitForCondition(
                () => sseAbortedFirst && sseOpenCount === 2,
                2_000,
              );
            } finally {
              offSse();
              sseMock.mock.restore();
            }
          } finally {
            raceMock.mock.restore();
          }

          // 3) Ordinary Test on a stale existing grant after a further recreation
          //    reports tunnel_address_mismatch rather than silently rebinding.
          currentRecTunnelId = "rec1-v4";
          const brokenTest = await fetch(
            `${base}/api/v1/endpoints/${recEp.id}/test`,
            { method: "POST", headers: authHeadersA() },
          );
          const brokenBody = (await brokenTest.json()) as {
            ok: boolean;
            code?: string;
          };
          assert.strictEqual(brokenBody.ok, false);
          assert.strictEqual(brokenBody.code, "tunnel_address_mismatch");

          // Edit-mode Test with clearApiKey on a private tunnel fails without
          // mutating the saved endpoint.
          const clearKeyProbe = await fetch(
            `${base}/api/v1/endpoints/${recEp.id}/test`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({
                clearApiKey: true,
                reconnectPrivateTunnel: true,
              }),
            },
          );
          assert.strictEqual(clearKeyProbe.status, 200);
          const clearKeyBody = (await clearKeyProbe.json()) as {
            ok: boolean;
            code?: string;
          };
          assert.strictEqual(clearKeyBody.ok, false);
          assert.strictEqual(clearKeyBody.code, "endpoint_admin_key_required");
          assert.strictEqual(
            r1Proxy
              .getEndpointManager()
              .listPublicEndpoints()
              .find((e) => e.id === recEp.id)?.hasApiKey,
            true,
          );

          // Edit-mode Test with new key on a disconnected tunnel matches Save policy:
          // fails without reconnectPrivateTunnel, succeeds with reconnectPrivateTunnel: true
          // without mutating saved state.
          await r1Proxy.getEndpointManager().setPrivateTunnel(recreatedOrigin);
          const editKeyNoReconnect = await fetch(
            `${base}/api/v1/endpoints/${recEp.id}/test`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({ apiKey: PEER_B_KEY }),
            },
          );
          assert.strictEqual(editKeyNoReconnect.status, 200);
          const editKeyNoReconnectBody = (await editKeyNoReconnect.json()) as {
            ok: boolean;
            code?: string;
          };
          assert.strictEqual(editKeyNoReconnectBody.ok, false);
          assert.strictEqual(
            editKeyNoReconnectBody.code,
            "tunnel_auth_required",
          );

          const editKeyWithReconnect = await fetch(
            `${base}/api/v1/endpoints/${recEp.id}/test`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({
                apiKey: PEER_B_KEY,
                reconnectPrivateTunnel: true,
              }),
            },
          );
          assert.strictEqual(editKeyWithReconnect.status, 200);
          assert.strictEqual(
            ((await editKeyWithReconnect.json()) as { ok: boolean }).ok,
            true,
          );
          assert.strictEqual(
            r1Proxy
              .getEndpointManager()
              .listPublicEndpoints()
              .find((e) => e.id === recEp.id)?.privateTunnel,
            undefined,
            "non-mutating Edit-mode key+reconnect test must not persist tunnel grant before Save",
          );

          // In-flight createEndpoint whose GitHub auth resets mid-handshake must
          // reject with 409 endpoint_modified instead of binding a pre-reset ticket.
          let holdResetHealth: (() => void) | undefined;
          let triggerResetOnOrigin = "";
          const resetOrigin = "https://reset1-23333.usw2.devtunnels.ms";
          const resetProvider = new VSCodeTunnelProvider(
            async () => ({ accessToken: "gh-token-reset" }),
            async (input) => {
              const url = new URL(String(input));
              if (url.pathname === "/tunnels") {
                return Response.json({
                  value: [
                    {
                      value: [
                        {
                          tunnelId: "reset1-id",
                          clusterId: "usw2",
                          ports: [{ portNumber: 23333 }],
                          endpoints: [
                            {
                              portUriFormat:
                                "https://reset1-{port}.usw2.devtunnels.ms/",
                            },
                          ],
                        },
                      ],
                    },
                  ],
                });
              }
              if (url.pathname.includes("/ports/")) {
                return Response.json({
                  tunnelId: "reset1-id",
                  portNumber: 23333,
                  accessTokens: { connect: "tok-reset1-old" },
                });
              }
              return new Response("not found", { status: 404 });
            },
            () => clock,
          );
          const resetFake = createFakeContext(
            "67676767-6767-4676-8676-676767676767",
          );
          const resetMgr = new EndpointManager({
            context: resetFake.context,
            getAuthRequired: () => true,
            probeErrorFloorMs: 0,
            upstreamIdleGraceMs: 0,
            now: () => clock,
            tunnelProvider: resetProvider,
          });
          resetMgr.resume();
          jsonMock.mock.restore();
          const resetJsonMock = mock.method(
            transport,
            "safePeerJsonRequest",
            async (input: transport.PeerJsonRequestInput) => {
              const target = normalizeAndValidateEndpointUrl(input.baseUrl);
              const ok = (body: unknown, status = 200) => ({
                target,
                status,
                headers: { "content-type": "application/json" },
                bodyText: JSON.stringify(body),
              });
              if (!input.headers?.["X-Tunnel-Authorization"]) {
                return {
                  target,
                  status: 302,
                  headers: {
                    location:
                      "https://global.rel.tunnels.api.visualstudio.com/auth/login?redirect=" +
                      encodeURIComponent(input.baseUrl),
                  },
                  bodyText: "",
                };
              }
              if (
                input.baseUrl === triggerResetOnOrigin &&
                input.path === "/api/v1/podium/node"
              ) {
                await new Promise<void>((r) => {
                  holdResetHealth = r;
                });
              }
              if (input.path === "/health") {
                return ok({ name: "Agent Maestro" });
              }
              return ok({
                nodeId: "89898989-8989-4898-8898-898989898989",
                hostname: "reset-peer",
                version: "3.2.0",
                platform: "linux",
                pathSeparator: "/",
                protocolVersion: 1,
                authRequired: true,
              });
            },
          );
          try {
            triggerResetOnOrigin = resetOrigin;
            const createPromise = resetMgr.createEndpoint(
              {
                name: "Reset Peer",
                baseUrl: resetOrigin,
                apiKey: PEER_B_KEY,
              },
              { allowSilentTunnelObo: true },
            );
            await waitForCondition(() => Boolean(holdResetHealth));
            resetMgr.resetPrivateAuthentication("github");
            const release = holdResetHealth;
            holdResetHealth = undefined;
            release?.();
            await assert.rejects(createPromise, {
              status: 409,
              code: "endpoint_modified",
            });
            assert.deepStrictEqual(resetMgr.privateTunnelOrigins(), []);
          } finally {
            resetJsonMock.mock.restore();
            await resetMgr.stop();
          }
        } finally {
          jsonMock.mock.restore();
          await r1Proxy.stop().catch(() => undefined);
        }

        // 3) Global SSE plain-text 404 -> 501 endpoint_feature_unsupported keeps
        //    endpoint connected and does NOT enter a retry loop, and protocolVersion
        //    is checked before full descriptor schema validation.
        const sse404Port = await findFreePort();
        let sseAttempts = 0;
        let futureProto = false;
        const sse404Server = http.createServer((req, res) => {
          if (req.url === "/health") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ name: "Agent Maestro" }));
            return;
          }
          if (req.url === "/api/v1/podium/node") {
            res.writeHead(200, { "Content-Type": "application/json" });
            if (futureProto) {
              // Future protocolVersion with a changed schema (missing pathSeparator).
              res.end(
                JSON.stringify({
                  protocolVersion: 99,
                  hostname: "future-v99",
                }),
              );
              return;
            }
            res.end(
              JSON.stringify({
                nodeId: "78787878-7878-4787-8787-787878787878",
                hostname: "no-sse-peer",
                version: "3.0.1",
                platform: "linux",
                pathSeparator: "/",
                protocolVersion: 1,
                authRequired: true,
              }),
            );
            return;
          }
          if (req.url?.startsWith("/api/v1/events")) {
            sseAttempts++;
            res.writeHead(404, { "Content-Type": "text/plain" });
            res.end("404 Not Found");
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("[]");
        });
        await new Promise<void>((r) =>
          sse404Server.listen(sse404Port, "127.0.0.1", r),
        );
        try {
          const addSse404 = await fetch(
            `http://127.0.0.1:${portA}/api/v1/endpoints`,
            {
              method: "POST",
              headers: authHeadersA(),
              body: JSON.stringify({
                name: "No SSE Peer",
                baseUrl: `http://127.0.0.1:${sse404Port}`,
                apiKey: PEER_B_KEY,
              }),
            },
          );
          assert.strictEqual(addSse404.status, 201);
          const epSse = (await addSse404.json()) as { id: string };
          const off = proxyA
            .getEndpointManager()
            .subscribeFederatedEvents(() => {});
          try {
            await waitForCondition(() => sseAttempts >= 1, 2_000);
            await new Promise((r) => setTimeout(r, 150));
            const view = proxyA
              .getEndpointManager()
              .listPublicEndpoints()
              .find((e) => e.id === epSse.id);
            assert.strictEqual(view?.status, "connected");
            assert.strictEqual(
              view?.lastErrorCode,
              "endpoint_feature_unsupported",
            );
            assert.strictEqual(
              sseAttempts,
              1,
              "endpoint_feature_unsupported must not retry global SSE",
            );
          } finally {
            off();
          }

          // Future protocolVersion with changed descriptor schema still returns endpoint_incompatible.
          futureProto = true;
          const futureTest = await fetch(
            `http://127.0.0.1:${portA}/api/v1/endpoints/${epSse.id}/test`,
            { method: "POST", headers: authHeadersA() },
          );
          const futureBody = (await futureTest.json()) as {
            ok: boolean;
            code?: string;
            message?: string;
          };
          assert.strictEqual(futureBody.ok, false);
          assert.strictEqual(futureBody.code, "endpoint_incompatible");
          assert.match(futureBody.message ?? "", /protocol v99/i);
        } finally {
          sse404Server.closeAllConnections?.();
          await new Promise<void>((r) => sse404Server.close(() => r()));
        }
      });
    },
  );

  test("sleeping Private Dev Tunnel maps to retryable tunnel_offline (both expired and cached-ticket HTML 502), auto-recovers with full snapshot sync, distinguishes recreated tunnelId mismatch, and POST /api/v1/endpoints/wake enforces cooldown and auth", async function () {
    this.timeout(15_000);
    const sleepOrigin = "https://sleepy-23333.usw2.devtunnels.ms";
    let currentTunnelId = "sleepy1.usw2";
    let portActive = true;
    let html502Health = false;
    let html404Node = false;
    let html404Read = false;
    let html404Sse = false;
    let failHealthWithProxyEnv = false;
    let healthCallCount = 0;
    let requireSignIn = false;
    let issueCalls = 0;
    let nowMs = 1_000_000;

    const fakeProvider = {
      async issue(
        origin: string,
        id: string,
        _signal: AbortSignal,
      ): Promise<{ token: string; expiresAt: number }> {
        issueCalls += 1;
        const { TunnelAccessError } =
          await import("../../server/endpoints/devTunnelAccess");
        if (requireSignIn) {
          throw new TunnelAccessError(
            "tunnel_sign_in_required",
            "Sign in required in VS Code.",
          );
        }
        if (!portActive || origin !== sleepOrigin) {
          throw new TunnelAccessError(
            "tunnel_port_not_found",
            "No active forwarded port matched this address.",
          );
        }
        if (id !== currentTunnelId) {
          throw new TunnelAccessError(
            "tunnel_address_mismatch",
            "No active forwarded port matched this address.",
          );
        }
        return {
          token: `tok-sleep-${issueCalls}`,
          expiresAt: nowMs + 3_600_000,
        };
      },
      async resolveAndIssueSilent(origin: string) {
        const ticket = await fakeProvider.issue(
          origin,
          currentTunnelId,
          new AbortController().signal,
        );
        return {
          id: currentTunnelId,
          provider: "github" as const,
          ticket,
        };
      },
    };

    const peerNode = {
      nodeId: "bbbb2222-2222-4222-8222-222222222222",
      hostname: "sleepy-laptop",
      version: "3.3.0",
      platform: "darwin",
      pathSeparator: "/",
      protocolVersion: 1,
      authRequired: true,
    };
    const peerSessions: UnifiedSession[] = [
      {
        id: "codex:sleep-1",
        agentId: "codex",
        nativeId: "sleep-1",
        title: "Sleeping Laptop Task",
        cwd: "/Users/dev/repo",
        source: "cli",
        controlMode: "discovered",
        status: "idle",
        capabilities: {
          discoverSessions: true,
          liveTail: true,
          sendMessage: true,
          steerTurn: false,
          approveInteraction: false,
          interruptTurn: false,
          forkSession: false,
          renameSession: false,
          configureSession: false,
          createSession: true,
        },
        createdAt: "2026-12-30T00:00:00.000Z",
        updatedAt: "2026-12-30T00:01:00.000Z",
      },
    ];

    const jsonMock = mock.method(
      transport,
      "safePeerJsonRequest",
      async (input: transport.PeerJsonRequestInput) => {
        if (
          input.baseUrl === sleepOrigin &&
          !input.headers?.["X-Tunnel-Authorization"]
        ) {
          return {
            status: 401,
            headers: { "www-authenticate": "tunnel" },
            bodyText: "",
            target: normalizeAndValidateEndpointUrl(input.baseUrl),
          };
        }
        if (input.path === "/health") {
          healthCallCount += 1;
          if (failHealthWithProxyEnv) {
            throw new PeerTransportError(
              "network_error",
              "Sleeping laptop connection refused",
            );
          }
          if (html502Health) {
            return {
              status: 502,
              headers: { "content-type": "text/html; charset=utf-8" },
              bodyText: "<html><body>502 Bad Gateway</body></html>",
              target: normalizeAndValidateEndpointUrl(input.baseUrl),
            };
          }
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            bodyText: JSON.stringify({
              name: "Agent Maestro",
              nodeIdHash: computeNodeIdHash(peerNode.nodeId),
            }),
            target: normalizeAndValidateEndpointUrl(input.baseUrl),
          };
        }
        if (input.path === "/api/v1/podium/node") {
          if (html404Node) {
            return {
              status: 404,
              headers: { "content-type": "text/html; charset=utf-8" },
              bodyText: "<html><body>404 Tunnel Port Closed</body></html>",
              target: normalizeAndValidateEndpointUrl(input.baseUrl),
            };
          }
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            bodyText: JSON.stringify(peerNode),
            target: normalizeAndValidateEndpointUrl(input.baseUrl),
          };
        }
        if (input.path.startsWith("/api/v1/sessions")) {
          if (html404Read) {
            return {
              status: 404,
              headers: { "content-type": "text/html; charset=utf-8" },
              bodyText: "<html><body>404 Tunnel Port Closed</body></html>",
              target: normalizeAndValidateEndpointUrl(input.baseUrl),
            };
          }
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            bodyText: JSON.stringify(peerSessions),
            target: normalizeAndValidateEndpointUrl(input.baseUrl),
          };
        }
        return {
          status: 404,
          headers: { "content-type": "text/plain" },
          bodyText: "404 Not Found",
          target: normalizeAndValidateEndpointUrl(input.baseUrl),
        };
      },
    );
    let sseOpenCount = 0;
    let activeSseFail: (() => void) | undefined;
    const sseMock = mock.method(
      transport,
      "safePeerSseRequest",
      async (input: transport.PeerSseRequestInput) => {
        sseOpenCount += 1;
        if (html404Sse) {
          throw new PeerSseStatusError(
            404,
            { "content-type": "text/html; charset=utf-8" },
            "<html><body>404 Tunnel Port Closed</body></html>",
          );
        }
        input.onOpen?.(
          { status: 200, headers: {} },
          { pause() {}, resume() {} },
        );
        await new Promise<void>((resolve, reject) => {
          activeSseFail = () =>
            reject(
              new PeerTransportError("network_error", "Laptop entered sleep"),
            );
          input.signal?.addEventListener("abort", () => resolve(), {
            once: true,
          });
        });
      },
    );

    const ctx = createFakeContext("aaaa1111-1111-4111-8111-111111111111");
    const manager = new EndpointManager({
      context: ctx.context,
      getAuthRequired: () => true,
      tunnelProvider: fakeProvider,
      transportOptions: {
        env: { HTTPS_PROXY: "http://proxy.corp.local:8080" },
      },
      probeErrorFloorMs: 0,
      reconnectBackoffBaseMs: 30,
      wakeCooldownMs: 5_000,
      now: () => nowMs,
    });
    manager.resume();

    const wakeCtx = createFakeContext("cccc3333-3333-4333-8333-333333333333");
    const wakeManager = new EndpointManager({
      context: wakeCtx.context,
      getAuthRequired: () => true,
      tunnelProvider: fakeProvider,
      probeErrorFloorMs: 0,
      reconnectBackoffBaseMs: 60_000,
      wakeCooldownMs: 5_000,
      now: () => nowMs,
    });
    wakeManager.resume();

    try {
      // 1. Pair the private Dev Tunnel endpoint while laptop is awake.
      const created = await manager.createEndpoint(
        {
          name: "Sleepy Laptop",
          baseUrl: sleepOrigin,
          apiKey: PEER_B_KEY,
        },
        { allowSilentTunnelObo: true },
      );
      assert.strictEqual(created.privateTunnel, true);

      // 2. Laptop sleeps while ticket is expired: port absent maps to retryable
      //    unreachable/tunnel_offline (including on explicit Test) and keeps retrying.
      portActive = false;
      nowMs += 4_000_000;
      const callsBeforeSleep = issueCalls;
      let syncedSessionTitles: string[] = [];
      const off = manager.subscribeFederatedEvents((frame) => {
        if (
          frame.event === "endpoint_sessions_sync" &&
          frame.data.endpointId === created.id &&
          !frame.data.isCachedReplay
        ) {
          syncedSessionTitles = frame.data.sessions.map((s) => s.title);
        }
      });
      try {
        await waitForCondition(() => {
          const view = manager
            .listPublicEndpoints()
            .find((e) => e.id === created.id);
          return (
            view?.status === "unreachable" &&
            view.lastErrorCode === "tunnel_offline" &&
            issueCalls >= callsBeforeSleep + 2
          );
        }, 2_000);
        const sleepingView = manager
          .listPublicEndpoints()
          .find((e) => e.id === created.id);
        assert.strictEqual(sleepingView?.status, "unreachable");
        assert.strictEqual(sleepingView?.lastErrorCode, "tunnel_offline");
        assert.match(sleepingView?.lastError ?? "", /Machine may be offline/i);

        // Explicit ordinary Test while laptop is asleep MUST keep it retryable
        // tunnel_offline instead of flipping to terminal auth_error.
        const sleepTest = await manager.testSavedEndpoint(created.id);
        assert.strictEqual(sleepTest.ok, false);
        assert.strictEqual(sleepTest.code, "tunnel_offline");
        assert.strictEqual(
          manager.listPublicEndpoints().find((e) => e.id === created.id)
            ?.status,
          "unreachable",
        );

        // Foreground on-demand read while asleep also surfaces retryable tunnel_offline.
        await assert.rejects(
          () => manager.proxyGetSession(created.id, "codex:sleep-1"),
          (err: unknown) =>
            err instanceof Error &&
            "code" in err &&
            (err as { code?: string }).code === "tunnel_offline",
        );

        // 3. Laptop wakes up: background backoff automatically recovers AND completes
        //    a full valid `endpoint_sessions_sync` snapshot containing the peer session.
        portActive = true;
        await waitForCondition(
          () =>
            manager.listPublicEndpoints().find((e) => e.id === created.id)
              ?.status === "connected" &&
            syncedSessionTitles.includes("Sleeping Laptop Task"),
          2_000,
        );

        // 3b. Cached-ticket HTML 502 on /health, HTML 404 on /podium/node (step 2),
        //     HTML 404 on authenticated JSON read, and HTML 404 on global SSE open
        //     MUST all classify as retryable `tunnel_offline` (never terminal
        //     `tunnel_page`, `endpoint_incompatible`, or `501 endpoint_feature_unsupported`).
        html502Health = true;
        activeSseFail?.();
        await waitForCondition(() => {
          const view = manager
            .listPublicEndpoints()
            .find((e) => e.id === created.id);
          return (
            view?.status === "unreachable" &&
            view.lastErrorCode === "tunnel_offline"
          );
        }, 2_000);
        html502Health = false;
        syncedSessionTitles = [];
        await waitForCondition(
          () =>
            manager.listPublicEndpoints().find((e) => e.id === created.id)
              ?.status === "connected" &&
            syncedSessionTitles.includes("Sleeping Laptop Task"),
          2_000,
        );

        // Step 2 (/api/v1/podium/node) HTML 404 -> retryable tunnel_offline (not endpoint_incompatible).
        html404Node = true;
        activeSseFail?.();
        await waitForCondition(() => {
          const view = manager
            .listPublicEndpoints()
            .find((e) => e.id === created.id);
          return (
            view?.status === "unreachable" &&
            view.lastErrorCode === "tunnel_offline"
          );
        }, 2_000);
        html404Node = false;
        syncedSessionTitles = [];
        await waitForCondition(
          () =>
            manager.listPublicEndpoints().find((e) => e.id === created.id)
              ?.status === "connected" &&
            syncedSessionTitles.includes("Sleeping Laptop Task"),
          2_000,
        );

        // Global SSE open HTML 404 -> retryable tunnel_offline (not connected + endpoint_feature_unsupported).
        html404Sse = true;
        activeSseFail?.();
        await waitForCondition(() => {
          const view = manager
            .listPublicEndpoints()
            .find((e) => e.id === created.id);
          return (
            view?.status === "unreachable" &&
            view.lastErrorCode === "tunnel_offline"
          );
        }, 2_000);
        html404Sse = false;
        syncedSessionTitles = [];
        await waitForCondition(
          () =>
            manager.listPublicEndpoints().find((e) => e.id === created.id)
              ?.status === "connected" &&
            syncedSessionTitles.includes("Sleeping Laptop Task"),
          2_000,
        );

        // Authenticated read HTML 404 while global SSE stays live -> marks unreachable
        // (not 501), and wakeOfflineEndpoints() recovers `connected` via coalesced refresh
        // without restarting SSE!
        const opensBeforeReadDrop = sseOpenCount;
        html404Read = true;
        await assert.rejects(
          () => manager.listRemoteEndpointSessions(created.id),
          (err: unknown) =>
            err instanceof Error &&
            "code" in err &&
            (err as { code?: string }).code === "tunnel_offline",
        );
        assert.strictEqual(
          manager.listPublicEndpoints().find((e) => e.id === created.id)
            ?.status,
          "unreachable",
        );
        // Clear outage and confirm backed-off live-read recovery restores `connected`
        // automatically without any manual Refresh/Retry or SSE restart — even if
        // the first force-verified recovery handshake fails with a retryable
        // verification error (`proxy_unsupported` / `endpoint_unreachable`).
        html404Read = false;
        failHealthWithProxyEnv = true;
        const healthCallsBeforeRetry = healthCallCount;
        await waitForCondition(() => {
          const view = manager
            .listPublicEndpoints()
            .find((e) => e.id === created.id);
          return (
            healthCallCount > healthCallsBeforeRetry &&
            view?.status === "unreachable" &&
            view.lastErrorCode === "proxy_unsupported"
          );
        }, 2_000);
        // Once HTTP recovers, a subsequent scheduled live-read recovery attempt
        // MUST still fire and restore `connected` without restarting SSE.
        failHealthWithProxyEnv = false;
        await waitForCondition(
          () =>
            manager.listPublicEndpoints().find((e) => e.id === created.id)
              ?.status === "connected",
          2_000,
        );
        assert.strictEqual(
          sseOpenCount,
          opensBeforeReadDrop,
          "live-read recovery must restore connected without restarting SSE",
        );

        // Also verify wakeOfflineEndpoints() accelerates a live-SSE read outage immediately.
        html404Read = true;
        await assert.rejects(() =>
          manager.listRemoteEndpointSessions(created.id),
        );
        html404Read = false;
        assert.deepStrictEqual(manager.wakeOfflineEndpoints(), [created.id]);
        await waitForCondition(
          () =>
            manager.listPublicEndpoints().find((e) => e.id === created.id)
              ?.status === "connected",
          2_000,
        );
        assert.strictEqual(
          sseOpenCount,
          opensBeforeReadDrop,
          "wakeOfflineEndpoints must recover a live-SSE read outage without restarting SSE",
        );

        // 3b-proxy. Transport failure with HTTPS_PROXY set (`proxy_unsupported`)
        //           MUST remain retryable so sleeping peers still auto-recover.
        failHealthWithProxyEnv = true;
        activeSseFail?.();
        await waitForCondition(() => {
          const view = manager
            .listPublicEndpoints()
            .find((e) => e.id === created.id);
          return (
            view?.status === "unreachable" &&
            view.lastErrorCode === "proxy_unsupported"
          );
        }, 2_000);
        failHealthWithProxyEnv = false;
        syncedSessionTitles = [];
        await waitForCondition(
          () =>
            manager.listPublicEndpoints().find((e) => e.id === created.id)
              ?.status === "connected" &&
            syncedSessionTitles.includes("Sleeping Laptop Task"),
          2_000,
        );

        // 3c. Recreated tunnel under the same alias (different tunnelId) STILL maps
        //     to Action Required `auth_error` / `tunnel_address_mismatch` so Reconnect surfaces.
        currentTunnelId = "sleepy2-recreated.usw2";
        nowMs += 4_000_000;
        activeSseFail?.();
        await waitForCondition(() => {
          const view = manager
            .listPublicEndpoints()
            .find((e) => e.id === created.id);
          return (
            view?.status === "auth_error" &&
            view.lastErrorCode === "tunnel_address_mismatch"
          );
        }, 2_000);
        currentTunnelId = "sleepy1.usw2";
        const restoreTest = await manager.testSavedEndpoint(created.id);
        assert.strictEqual(restoreTest.ok, true);
        await waitForCondition(
          () =>
            manager.listPublicEndpoints().find((e) => e.id === created.id)
              ?.status === "connected",
          2_000,
        );

        // 4. Sign-in expiration (`tunnel_sign_in_required`) STILL maps immediately
        //    to terminal `auth_error` and stops retrying.
        requireSignIn = true;
        nowMs += 4_000_000;
        activeSseFail?.();
        await waitForCondition(() => {
          const view = manager
            .listPublicEndpoints()
            .find((e) => e.id === created.id);
          return (
            view?.status === "auth_error" &&
            view.lastErrorCode === "tunnel_sign_in_required"
          );
        }, 2_000);
        const callsAtAuthError = issueCalls;
        await new Promise((r) => setTimeout(r, 150));
        assert.strictEqual(
          issueCalls,
          callsAtAuthError,
          "tunnel_sign_in_required must remain non-retryable",
        );
        nowMs += 10_000;
        assert.deepStrictEqual(
          manager.wakeOfflineEndpoints(),
          [],
          "wakeOfflineEndpoints must never wake auth_error peers",
        );
      } finally {
        off();
      }

      // 5. Verify POST /api/v1/endpoints/wake cooldown while peer stays offline,
      //    recovery on wake, and authorization / peer-hop boundaries.
      requireSignIn = false;
      portActive = true;
      const wakeEp = await wakeManager.createEndpoint(
        {
          name: "Wake Target",
          baseUrl: sleepOrigin,
          apiKey: PEER_B_KEY,
        },
        { allowSilentTunnelObo: true },
      );
      const { registerPodiumRoutes } =
        await import("../../server/routes/podiumRoutes");
      const hub = new SessionHub([], { idleGraceMs: 0 });
      let federationAllowed = true;
      const podiumApp = new OpenAPIHono();
      registerPodiumRoutes(podiumApp, {
        hub,
        endpointManager: wakeManager,
        checkFederationAccess: () => federationAllowed,
      });
      const app = new OpenAPIHono();
      app.route("/api/v1", podiumApp);

      portActive = false;
      nowMs += 4_000_000;
      let wakeSyncedTitles: string[] = [];
      const offWake = wakeManager.subscribeFederatedEvents((frame) => {
        if (
          frame.event === "endpoint_sessions_sync" &&
          frame.data.endpointId === wakeEp.id &&
          !frame.data.isCachedReplay
        ) {
          wakeSyncedTitles = frame.data.sessions.map((s) => s.title);
        }
      });
      try {
        await waitForCondition(() => {
          const view = wakeManager
            .listPublicEndpoints()
            .find((e) => e.id === wakeEp.id);
          return (
            view?.status === "unreachable" &&
            view.lastErrorCode === "tunnel_offline" &&
            wakeManager.activeUpstreamSseCount === 0
          );
        }, 2_000);

        // Keep peer OFFLINE and verify cooldown explicitly (not masked by active/connected state):
        const callsBeforeCooldownWake = issueCalls;
        const wakeOffline1 = await app.request("/api/v1/endpoints/wake", {
          method: "POST",
        });
        assert.strictEqual(wakeOffline1.status, 200);
        assert.deepStrictEqual(await wakeOffline1.json(), {
          wokenIds: [wakeEp.id],
        });
        // Wait for that offline wake attempt to finish and re-enter backoff.
        await waitForCondition(
          () =>
            issueCalls > callsBeforeCooldownWake &&
            wakeManager.activeUpstreamSseCount === 0,
          2_000,
        );
        // Within 5s cooldown -> must be throttled even though sseAbort is undefined & status is unreachable.
        nowMs += 4_999;
        const wakeThrottled = await app.request("/api/v1/endpoints/wake", {
          method: "POST",
        });
        assert.strictEqual(wakeThrottled.status, 200);
        assert.deepStrictEqual(await wakeThrottled.json(), { wokenIds: [] });

        // Advance past 5s cooldown and verify that SSE open + failing snapshot
        // preserves the 5s wake cooldown instead of clearing it prematurely.
        nowMs += 1;
        portActive = true;
        html404Read = true;
        const wakeSnapshotFail = await app.request("/api/v1/endpoints/wake", {
          method: "POST",
        });
        assert.strictEqual(wakeSnapshotFail.status, 200);
        assert.deepStrictEqual(await wakeSnapshotFail.json(), {
          wokenIds: [wakeEp.id],
        });
        await waitForCondition(
          () =>
            wakeManager.listPublicEndpoints().find((e) => e.id === wakeEp.id)
              ?.status === "unreachable" &&
            wakeManager.activeUpstreamSseCount === 0,
          2_000,
        );
        nowMs += 2_000;
        const wakeStillThrottled = await app.request("/api/v1/endpoints/wake", {
          method: "POST",
        });
        assert.strictEqual(wakeStillThrottled.status, 200);
        assert.deepStrictEqual(await wakeStillThrottled.json(), {
          wokenIds: [],
        });

        // Advance past 5s cooldown and allow snapshot to succeed -> syncs full snapshot.
        nowMs += 3_000;
        html404Read = false;
        const wakeAfterCooldown = await app.request("/api/v1/endpoints/wake", {
          method: "POST",
        });
        assert.strictEqual(wakeAfterCooldown.status, 200);
        assert.deepStrictEqual(await wakeAfterCooldown.json(), {
          wokenIds: [wakeEp.id],
        });
        await waitForCondition(
          () =>
            wakeManager.listPublicEndpoints().find((e) => e.id === wakeEp.id)
              ?.status === "connected" &&
            wakeSyncedTitles.includes("Sleeping Laptop Task"),
          2_000,
        );
      } finally {
        offWake();
      }

      // Auth & peer-hop checks on POST /api/v1/endpoints/wake:
      const peerHopRes = await app.request("/api/v1/endpoints/wake", {
        method: "POST",
        headers: { "X-AM-Peer-Hop": "1" },
      });
      assert.strictEqual(peerHopRes.status, 400);
      const peerHopBody = (await peerHopRes.json()) as { code?: string };
      assert.strictEqual(peerHopBody.code, "peer_hop_forbidden");

      federationAllowed = false;
      const deniedRes = await app.request("/api/v1/endpoints/wake", {
        method: "POST",
      });
      assert.strictEqual(deniedRes.status, 403);
      const deniedBody = (await deniedRes.json()) as { code?: string };
      assert.strictEqual(deniedBody.code, "federation_admin_key_required");
      federationAllowed = true;

      // Stopped EndpointManager rejects wake with 503.
      await wakeManager.stop();
      const stoppedRes = await app.request("/api/v1/endpoints/wake", {
        method: "POST",
      });
      assert.strictEqual(stoppedRes.status, 503);
    } finally {
      manager.stop();
      wakeManager.stop();
      jsonMock.mock.restore();
      sseMock.mock.restore();
    }
  });

  test("M4 fleet parity: non-disruptive peer responder signaling (SSE headers + PUT, reciprocal loop-free), Fleet Away Mode with owner-pinned hook install & port_mismatch guard, and remote Copilot connector", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-m4-fleet-"));
    const claudeHomeA = path.join(tmpDir, "claude-a");
    const claudeHomeB = path.join(tmpDir, "claude-b");
    const copilotHomeA = path.join(tmpDir, "copilot-a");
    const copilotHomeB = path.join(tmpDir, "copilot-b");
    await Promise.all([
      fs.mkdir(claudeHomeA, { recursive: true }),
      fs.mkdir(claudeHomeB, { recursive: true }),
      fs.mkdir(copilotHomeA, { recursive: true }),
      fs.mkdir(copilotHomeB, { recursive: true }),
    ]);

    const portA = await findFreePort();
    const portB = await findFreePort();
    const fakeA = createFakeContext("1111aaaa-1111-4111-8111-111111111111");
    const fakeB = createFakeContext("2222bbbb-2222-4222-8222-222222222222");

    const proxyA = new ProxyServer(portA, fakeA.context, {
      getClaudeHome: () => claudeHomeA,
      getCopilotHome: () => copilotHomeA,
      queueHome: path.join(tmpDir, "q-a"),
      webDistDir: tmpDir,
      awayDisconnectGraceMs: 50,
      podiumSseKeepAliveMs: 250,
      endpointManagerOptions: {
        hostname: "primary-a",
        upstreamIdleGraceMs: 0,
        probeErrorFloorMs: 0,
      },
    });
    const proxyB = new ProxyServer(portB, fakeB.context, {
      getClaudeHome: () => claudeHomeB,
      getCopilotHome: () => copilotHomeB,
      queueHome: path.join(tmpDir, "q-b"),
      webDistDir: tmpDir,
      awayDisconnectGraceMs: 50,
      podiumSseKeepAliveMs: 250,
      endpointManagerOptions: {
        hostname: "peer-b",
        upstreamIdleGraceMs: 0,
        probeErrorFloorMs: 0,
      },
    });
    proxyA.setAdminApiKey(PRIMARY_KEY);
    proxyB.setAdminApiKey(PEER_B_KEY);

    const authA = {
      Authorization: `Bearer ${PRIMARY_KEY}`,
      "Content-Type": "application/json",
    };
    const authB = {
      Authorization: `Bearer ${PEER_B_KEY}`,
      "Content-Type": "application/json",
    };

    try {
      await proxyA.start();
      await proxyB.start();

      // 1. Local node info advertises M4 features.
      const nodeBRes = await fetch(
        `http://127.0.0.1:${portB}/api/v1/podium/node`,
        {
          headers: authB,
        },
      );
      assert.strictEqual(nodeBRes.status, 200);
      const nodeB = (await nodeBRes.json()) as {
        nodeId: string;
        features?: string[];
      };
      assert.ok(nodeB.features?.includes("peer_responder"));
      assert.ok(nodeB.features?.includes("remote_copilot_connector"));

      // Pair B on A and A on B (reciprocal) to verify loop-free responder propagation.
      const addBRes = await fetch(
        `http://127.0.0.1:${portA}/api/v1/endpoints`,
        {
          method: "POST",
          headers: authA,
          body: JSON.stringify({
            name: "Peer B",
            baseUrl: `http://127.0.0.1:${portB}`,
            apiKey: PEER_B_KEY,
          }),
        },
      );
      assert.strictEqual(addBRes.status, 201);
      const epB = (await addBRes.json()) as { id: string; nodeId: string };

      const addARes = await fetch(
        `http://127.0.0.1:${portB}/api/v1/endpoints`,
        {
          method: "POST",
          headers: authB,
          body: JSON.stringify({
            name: "Primary A",
            baseUrl: `http://127.0.0.1:${portA}`,
            apiKey: PRIMARY_KEY,
          }),
        },
      );
      assert.strictEqual(addARes.status, 201);

      // Strict 1-hop enforcement on PUT /api/v1/podium/peer-responder:
      const badHop = await fetch(
        `http://127.0.0.1:${portB}/api/v1/podium/peer-responder`,
        {
          method: "PUT",
          headers: { ...authB, "X-AM-Peer-Hop": "2" },
          body: JSON.stringify({ connectionId: "fake", active: true }),
        },
      );
      assert.strictEqual(badHop.status, 403);
      const missingConn = await fetch(
        `http://127.0.0.1:${portB}/api/v1/podium/peer-responder`,
        {
          method: "PUT",
          headers: { ...authB, "X-AM-Peer-Hop": "1" },
          body: JSON.stringify({ connectionId: "nonexistent", active: true }),
        },
      );
      assert.strictEqual(missingConn.status, 404);

      // Open an interactive browser SSE stream on Primary A (no browser on Peer B).
      const sseAbort = new AbortController();
      const sseRes = await fetch(`http://127.0.0.1:${portA}/api/v1/events`, {
        headers: { Authorization: `Bearer ${PRIMARY_KEY}` },
        signal: sseAbort.signal,
      });
      assert.strictEqual(sseRes.status, 200);
      const reader = sseRes.body!.getReader();
      await reader.read();

      const waitForPeerResponder = async (expected: boolean) => {
        const deadline = Date.now() + 3_000;
        while (Date.now() < deadline) {
          const s = await proxyB.getPodiumSettings();
          if (Boolean(s.peerResponderActive) === expected) {
            return;
          }
          await new Promise((r) => setTimeout(r, 20));
        }
        const finalSettings = await proxyB.getPodiumSettings();
        assert.strictEqual(
          Boolean(finalSettings.peerResponderActive),
          expected,
        );
      };

      // Peer B must observe peerResponderActive = true without having any local browser tab.
      await waitForPeerResponder(true);

      // 2. Port-mismatch guard on installClaudeHook: write a hook pointing to a
      //    different port in Peer B's Claude settings.json and confirm default
      //    install rejects with 409 port_mismatch while allowPortRepair: true succeeds.
      await fs.writeFile(
        path.join(claudeHomeB, "settings.json"),
        JSON.stringify({
          hooks: {
            PermissionRequest: [
              {
                hooks: [
                  {
                    type: "http",
                    url: "http://127.0.0.1:29999/api/v1/hooks/claude/permission-request",
                    headers: {
                      "X-Agent-Maestro-Hook-Managed": "1",
                      "X-Agent-Maestro-Hook-Secret": "stale",
                    },
                  },
                ],
              },
            ],
          },
        }),
        "utf8",
      );
      const blockedRepair = await fetch(
        `http://127.0.0.1:${portA}/api/v1/podium/hooks/claude/install`,
        {
          method: "POST",
          headers: authA,
          body: JSON.stringify({
            endpointId: epB.id,
            ownerNodeId: epB.nodeId,
          }),
        },
      );
      assert.strictEqual(blockedRepair.status, 409);
      const blockedBody = (await blockedRepair.json()) as { code?: string };
      assert.strictEqual(blockedBody.code, "port_mismatch");

      // 3. Fleet Away Mode ON with explicit owner-pinned targets (including allowPortRepair on B).
      //    Verify peer-hop requests are rejected with 400 peer_hop_forbidden.
      const fleetHop = await fetch(
        `http://127.0.0.1:${portA}/api/v1/podium/fleet/away-mode`,
        {
          method: "POST",
          headers: { ...authA, "X-AM-Peer-Hop": "1" },
          body: JSON.stringify({ awayMode: true }),
        },
      );
      assert.strictEqual(fleetHop.status, 400);

      const fleetOnRes = await fetch(
        `http://127.0.0.1:${portA}/api/v1/podium/fleet/away-mode`,
        {
          method: "POST",
          headers: authA,
          body: JSON.stringify({
            awayMode: true,
            hookInstallTargets: [
              {
                endpointId: "local",
                ownerNodeId: "1111aaaa-1111-4111-8111-111111111111",
              },
              {
                endpointId: epB.id,
                ownerNodeId: epB.nodeId,
                allowPortRepair: true,
              },
            ],
          }),
        },
      );
      assert.strictEqual(fleetOnRes.status, 200);
      const fleetOn = (await fleetOnRes.json()) as {
        awayMode: boolean;
        results: Array<{
          endpointId: string;
          ok: boolean;
          hookInstalled?: boolean;
          settings?: {
            awayMode: boolean;
            awayModeEffective: boolean;
            peerResponderActive?: boolean;
            claudeHook: { state: string };
          };
        }>;
      };
      const resLocal = fleetOn.results.find((r) => r.endpointId === "local");
      const resPeer = fleetOn.results.find((r) => r.endpointId === epB.id);
      assert.strictEqual(resLocal?.ok, true);
      assert.strictEqual(resLocal?.hookInstalled, true);
      assert.strictEqual(resLocal?.settings?.awayModeEffective, true);
      assert.strictEqual(resPeer?.ok, true);
      assert.strictEqual(resPeer?.hookInstalled, true);
      assert.strictEqual(resPeer?.settings?.awayMode, true);
      assert.strictEqual(resPeer?.settings?.awayModeEffective, true);
      assert.strictEqual(resPeer?.settings?.peerResponderActive, true);
      assert.strictEqual(resPeer?.settings?.claudeHook.state, "installed");

      // Turning Fleet Away OFF disables Away Mode while preserving installed hooks.
      const fleetOffRes = await fetch(
        `http://127.0.0.1:${portA}/api/v1/podium/fleet/away-mode`,
        {
          method: "POST",
          headers: authA,
          body: JSON.stringify({ awayMode: false }),
        },
      );
      assert.strictEqual(fleetOffRes.status, 200);
      const bAfterOff = await proxyB.getPodiumSettings();
      assert.strictEqual(bAfterOff.awayMode, false);
      assert.strictEqual(bAfterOff.claudeHook.state, "installed");

      // Closing Primary A's browser SSE tears down peer responder on Peer B (no reciprocal loop).
      sseAbort.abort();
      await waitForPeerResponder(false);
      // Primary A must also have no peer responder (reciprocal loop-free).
      const aFinal = await proxyA.getPodiumSettings();
      assert.strictEqual(aFinal.peerResponderActive, undefined);

      // 4. Remote Copilot connector management via Primary A with ownerNodeId pinning.
      const wrongOwnerConn = await fetch(
        `http://127.0.0.1:${portA}/api/v1/podium/copilot-extension/install`,
        {
          method: "POST",
          headers: authA,
          body: JSON.stringify({
            endpointId: epB.id,
            ownerNodeId: "wrong-node-id",
          }),
        },
      );
      assert.strictEqual(wrongOwnerConn.status, 409);

      const installConn = await fetch(
        `http://127.0.0.1:${portA}/api/v1/podium/copilot-extension/install`,
        {
          method: "POST",
          headers: authA,
          body: JSON.stringify({
            endpointId: epB.id,
            ownerNodeId: epB.nodeId,
          }),
        },
      );
      assert.strictEqual(installConn.status, 200);
      const connStatus = (await installConn.json()) as {
        status: string;
        connected: number;
      };
      assert.strictEqual(connStatus.status, "installed");

      const uninstallConn = await fetch(
        `http://127.0.0.1:${portA}/api/v1/podium/copilot-extension/uninstall`,
        {
          method: "POST",
          headers: authA,
          body: JSON.stringify({
            endpointId: epB.id,
            ownerNodeId: epB.nodeId,
          }),
        },
      );
      assert.strictEqual(uninstallConn.status, 200);
      assert.strictEqual(
        ((await uninstallConn.json()) as { status: string }).status,
        "absent",
      );
    } finally {
      await proxyA.stop().catch(() => undefined);
      await proxyB.stop().catch(() => undefined);
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("M5 Primary switch: metadata-only manifest routes, encrypted bundle import with self/duplicate skip, atomic capacity check, non-tunnel key exclusion, and pendingVerification nodeIdHash gate", async () => {
    const tunnelOrigin = "https://migpeer-23333.usw2.devtunnels.ms";
    const legacyOrigin = "https://legacy-23333.usw2.devtunnels.ms";
    const mismatchOrigin = "https://mismatch-23333.usw2.devtunnels.ms";
    const lanOrigin = "http://192.168.50.10:23333";

    const peerNodeId = "3333cccc-3333-4333-8333-333333333333";
    const legacyNodeId = "4444dddd-4444-4444-8444-444444444444";
    const mismatchNodeId = "5555eeee-5555-4555-8555-555555555555";
    const targetNodeId = "9999ffff-9999-4999-8999-999999999999";

    const sentAuthToOrigins: string[] = [];
    const fakeProvider = {
      async issue(origin: string) {
        return { token: `tok-${origin}`, expiresAt: Date.now() + 3_600_000 };
      },
      async listActive() {
        return [
          {
            origin: tunnelOrigin,
            port: 23333,
            cluster: "usw2",
            tunnelId: "migpeer",
            id: "migpeer.usw2",
            provider: "github" as const,
          },
          {
            origin: legacyOrigin,
            port: 23333,
            cluster: "usw2",
            tunnelId: "legacy",
            id: "legacy.usw2",
            provider: "github" as const,
          },
          {
            origin: mismatchOrigin,
            port: 23333,
            cluster: "usw2",
            tunnelId: "mismatch",
            id: "mismatch.usw2",
            provider: "github" as const,
          },
        ];
      },
    };

    const jsonMock = mock.method(
      transport,
      "safePeerJsonRequest",
      async (input: transport.PeerJsonRequestInput) => {
        if (input.headers?.Authorization) {
          sentAuthToOrigins.push(`${input.baseUrl}${input.path}`);
        }
        const target = normalizeAndValidateEndpointUrl(input.baseUrl);
        if (input.path === "/health") {
          if (input.baseUrl === tunnelOrigin) {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              bodyText: JSON.stringify({
                name: "Agent Maestro",
                nodeIdHash: computeNodeIdHash(peerNodeId),
              }),
              target,
            };
          }
          if (input.baseUrl === legacyOrigin) {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              bodyText: JSON.stringify({ name: "Agent Maestro" }),
              target,
            };
          }
          if (input.baseUrl === mismatchOrigin) {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              bodyText: JSON.stringify({
                name: "Agent Maestro",
                nodeIdHash: computeNodeIdHash(
                  "ffffffff-ffff-4fff-8fff-ffffffffffff",
                ),
              }),
              target,
            };
          }
        }
        if (input.path === "/api/v1/podium/node") {
          const nodeId =
            input.baseUrl === tunnelOrigin
              ? peerNodeId
              : input.baseUrl === legacyOrigin
                ? legacyNodeId
                : mismatchNodeId;
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            bodyText: JSON.stringify({
              nodeId,
              hostname: "migrated-peer",
              version: "3.3.0",
              platform: "linux",
              pathSeparator: "/",
              protocolVersion: 1,
              authRequired: true,
              features: ["peer_responder", "remote_copilot_connector"],
            }),
            target,
          };
        }
        return {
          status: 404,
          headers: { "content-type": "text/plain" },
          bodyText: "404 Not Found",
          target,
        };
      },
    );

    const ctx = createFakeContext(targetNodeId);
    const manager = new EndpointManager({
      context: ctx.context,
      getAuthRequired: () => true,
      tunnelProvider: fakeProvider,
      probeErrorFloorMs: 0,
      upstreamIdleGraceMs: 0,
      responderRetryBaseMs: 25,
    });
    manager.resume();

    try {
      // 1. Encrypted bundle import (`allowSecrets: true`) skips self, excludes LAN
      //    keys, and marks Private Dev Tunnel records `pendingVerification: true`.
      const report = await manager.importFleetEntries(
        [
          {
            name: "Self Primary",
            baseUrl: "https://self-23333.usw2.devtunnels.ms",
            nodeId: targetNodeId,
            privateTunnelId: "self.usw2",
            apiKey: "self-secret",
          },
          {
            name: "Migrated Tunnel",
            baseUrl: tunnelOrigin,
            nodeId: peerNodeId,
            privateTunnelId: "migpeer.usw2",
            apiKey: "imported-tunnel-key-1234",
          },
          {
            name: "Legacy Tunnel",
            baseUrl: legacyOrigin,
            nodeId: legacyNodeId,
            privateTunnelId: "legacy.usw2",
            apiKey: "legacy-tunnel-key-1234",
          },
          {
            name: "Mismatch Tunnel",
            baseUrl: mismatchOrigin,
            nodeId: mismatchNodeId,
            privateTunnelId: "mismatch.usw2",
            apiKey: "mismatch-tunnel-key-1234",
          },
          {
            name: "LAN Peer",
            baseUrl: lanOrigin,
            nodeId: "6666aaaa-6666-4666-8666-666666666666",
            apiKey: "lan-secret-must-not-be-stored",
          },
          {
            name: "Duplicate Peer",
            baseUrl: tunnelOrigin,
            nodeId: peerNodeId,
            privateTunnelId: "migpeer.usw2",
            apiKey: "dup-key",
          },
        ],
        { allowSecrets: true },
      );

      assert.strictEqual(report.skippedSelfCount, 1);
      assert.strictEqual(report.skippedDuplicateCount, 1);
      assert.strictEqual(report.importedCount, 3);
      assert.strictEqual(report.needsKeyCount, 1);

      const list = manager.listPublicEndpoints();
      const migEp = list.find((e) => e.baseUrl === tunnelOrigin)!;
      const legacyEp = list.find((e) => e.baseUrl === legacyOrigin)!;
      const mismatchEp = list.find((e) => e.baseUrl === mismatchOrigin)!;
      const lanEp = list.find((e) => e.baseUrl === lanOrigin)!;

      assert.strictEqual(migEp.pendingVerification, true);
      assert.strictEqual(migEp.hasApiKey, true);
      assert.strictEqual(
        lanEp.hasApiKey,
        false,
        "non-tunnel keys must never be stored on import",
      );

      // Reload from persisted globalState to verify `pendingVerification` survives restart.
      await manager.stop();
      manager.resume();
      assert.strictEqual(
        manager.listPublicEndpoints().find((e) => e.id === migEp.id)
          ?.pendingVerification,
        true,
      );

      // 2. Mismatch Tunnel: `/health` nodeIdHash mismatch rejects with node_mismatch
      //    BEFORE sending Authorization header!
      const mismatchTest = await manager.testSavedEndpoint(mismatchEp.id);
      assert.strictEqual(mismatchTest.ok, false);
      assert.strictEqual(mismatchTest.code, "node_mismatch");
      assert.ok(
        !sentAuthToOrigins.some((u) => u.startsWith(mismatchOrigin)),
        "credentials must NEVER be transmitted on pendingVerification nodeIdHash mismatch",
      );

      // 3. Legacy Tunnel (no nodeIdHash): returns terminal `confirmation_required`
      //    BEFORE sending Authorization header, and manual key re-entry clears it!
      const legacyTest = await manager.testSavedEndpoint(legacyEp.id);
      assert.strictEqual(legacyTest.ok, false);
      assert.strictEqual(legacyTest.code, "confirmation_required");
      assert.strictEqual(
        manager.listPublicEndpoints().find((e) => e.id === legacyEp.id)?.status,
        "auth_error",
      );
      assert.ok(
        !sentAuthToOrigins.some((u) => u.startsWith(legacyOrigin)),
        "credentials must NEVER be transmitted when legacy peer omits nodeIdHash",
      );

      // Explicit manual key re-entry via updateEndpoint confirms & clears pendingVerification.
      const confirmedLegacy = await manager.updateEndpoint(legacyEp.id, {
        apiKey: "legacy-tunnel-key-1234",
      });
      assert.strictEqual(confirmedLegacy.pendingVerification, undefined);
      assert.strictEqual(confirmedLegacy.status, "connected");

      // 4. Matching Migrated Tunnel: `/health` nodeIdHash matches -> sends key,
      //    completes `/podium/node` verification, and clears `pendingVerification`.
      const migTest = await manager.testSavedEndpoint(migEp.id);
      assert.strictEqual(migTest.ok, true);
      assert.strictEqual(
        manager.listPublicEndpoints().find((e) => e.id === migEp.id)
          ?.pendingVerification,
        undefined,
      );

      // 5. Browser metadata-only manifest routes require `canMutateHostConfig`
      //    and never include secrets.
      const { registerPodiumRoutes } =
        await import("../../server/routes/podiumRoutes");
      const hub = new SessionHub([], { idleGraceMs: 0 });
      let canMutate = false;
      const podiumApp = new OpenAPIHono();
      registerPodiumRoutes(podiumApp, {
        hub,
        endpointManager: manager,
        checkFederationAccess: () => true,
        canMutateHostConfig: () => canMutate,
      });
      const app = new OpenAPIHono();
      app.route("/api/v1", podiumApp);

      const deniedExport = await app.request(
        "/api/v1/endpoints/export-manifest",
        {
          method: "POST",
        },
      );
      assert.strictEqual(deniedExport.status, 403);

      canMutate = true;
      const exportRes = await app.request("/api/v1/endpoints/export-manifest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ includeSourceNode: true }),
      });
      assert.strictEqual(exportRes.status, 200);
      const manifestText = await exportRes.text();
      assert.ok(!manifestText.includes("imported-tunnel-key-1234"));
      assert.ok(!manifestText.includes("legacy-tunnel-key-1234"));
      const manifest = JSON.parse(manifestText) as {
        format: string;
        endpoints: Array<{ name: string }>;
      };
      assert.strictEqual(manifest.format, "agent-maestro-fleet-manifest");
      assert.strictEqual(manifest.endpoints.length, 4);

      // Importing the same manifest skips all duplicates cleanly.
      const reimportRes = await app.request(
        "/api/v1/endpoints/import-manifest",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: manifestText,
        },
      );
      assert.strictEqual(reimportRes.status, 200);
      const reimport = (await reimportRes.json()) as {
        importedCount: number;
        needsKeyCount: number;
        skippedDuplicateCount: number;
      };
      assert.strictEqual(reimport.importedCount, 0);
      assert.strictEqual(reimport.needsKeyCount, 0);
      assert.strictEqual(reimport.skippedDuplicateCount, 4);

      // 6. Manifest export/import 256 KiB cap, X-AM-Peer-Hop rejection, and
      //    sourceNode without baseUrl reported explicitly as skipped_no_url.
      const hugeBody = JSON.stringify({
        sourceName: "x".repeat(260 * 1024),
      });
      const hugeExport = await app.request(
        "/api/v1/endpoints/export-manifest",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: hugeBody,
        },
      );
      assert.strictEqual(hugeExport.status, 413);

      const hugeImport = await app.request(
        "/api/v1/endpoints/import-manifest",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            format: "agent-maestro-fleet-manifest",
            version: 1,
            exportedAt: "2026-12-31T00:00:00.000Z",
            endpoints: [
              {
                name: "Big",
                baseUrl: `https://${"a".repeat(260 * 1024)}.example.com`,
              },
            ],
          }),
        },
      );
      assert.strictEqual(hugeImport.status, 413);

      const peerHopImport = await app.request(
        "/api/v1/endpoints/import-manifest",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-AM-Peer-Hop": "1",
          },
          body: manifestText,
        },
      );
      assert.strictEqual(peerHopImport.status, 400);

      const noUrlImport = await app.request(
        "/api/v1/endpoints/import-manifest",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            format: "agent-maestro-fleet-manifest",
            version: 1,
            exportedAt: "2026-12-31T00:00:00.000Z",
            sourceNode: {
              nodeId: "7777aaaa-7777-4777-8777-777777777777",
              name: "Old Localhost Primary",
            },
            endpoints: [],
          }),
        },
      );
      assert.strictEqual(noUrlImport.status, 200);
      const noUrlBody = (await noUrlImport.json()) as {
        items: Array<{ outcome: string; name: string }>;
      };
      assert.strictEqual(noUrlBody.items[0]?.outcome, "skipped_no_url");
      assert.strictEqual(noUrlBody.items[0]?.name, "Old Localhost Primary");
    } finally {
      await manager.stop();
      jsonMock.mock.restore();
    }
  });

  test("M4/M5 regression: live SSE in-place PUT false->true->false, transient backoff + unknown sentResponder + tunnel ticket renewal, legacy 501 hook guard, fleet outcomeUnknown & offline target, import cluster validation, MAX_ENDPOINTS, and SecretStorage rollback", async function () {
    this.timeout(15_000);
    // 1. Live SSE in-place PUT (false -> true -> false -> transient 500 backoff -> recovery
    //    + Dev Tunnel expired-ticket renewal without disabling PUT sync).
    const tunnelOrigin = "https://respbox-23333.usw2.devtunnels.ms";
    const peerNodeId = "1212aaaa-1212-4121-8121-121212121212";
    const primaryNodeId = "3434bbbb-3434-4343-8343-343434343434";
    let issuedTickets = 0;
    let currentIssuedToken = "tok-initial";
    let currentTicketExpiresAt = Date.now() + 3_600_000;
    let sseOpenCount = 0;
    const putCalls: Array<{
      active: boolean;
      connectionId: string;
      tunnelAuth?: string;
      at: number;
    }> = [];
    let failNextPutsWith500 = 0;
    let rejectOldTicketOnce = false;
    let failHealthDisambiguationCount = 0;
    let sseKeepOpenResolve: (() => void) | undefined;

    const fakeProvider = {
      async issue() {
        issuedTickets++;
        currentIssuedToken = `tok-${issuedTickets}`;
        return {
          token: currentIssuedToken,
          expiresAt: currentTicketExpiresAt,
        };
      },
    };

    const jsonMock = mock.method(
      transport,
      "safePeerJsonRequest",
      async (input: transport.PeerJsonRequestInput) => {
        const target = normalizeAndValidateEndpointUrl(input.baseUrl);
        if (input.path === "/health") {
          if (failHealthDisambiguationCount > 0) {
            failHealthDisambiguationCount--;
            return {
              status: 429,
              headers: { "content-type": "application/json" },
              bodyText: JSON.stringify({ message: "Rate limited" }),
              target,
            };
          }
          if (
            rejectOldTicketOnce &&
            input.headers?.["X-Tunnel-Authorization"] === "tunnel tok-1"
          ) {
            return {
              status: 401,
              headers: { "content-type": "text/plain" },
              bodyText: "Tunnel unauthorized",
              target,
            };
          }
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            bodyText: JSON.stringify({
              name: "Agent Maestro",
              nodeIdHash: computeNodeIdHash(peerNodeId),
            }),
            target,
          };
        }
        if (input.path === "/api/v1/podium/node") {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            bodyText: JSON.stringify({
              nodeId: peerNodeId,
              hostname: "resp-peer",
              version: "3.3.0",
              platform: "linux",
              pathSeparator: "/",
              protocolVersion: 1,
              authRequired: true,
              features: ["peer_responder", "remote_copilot_connector"],
            }),
            target,
          };
        }
        if (
          input.path === "/api/v1/sessions" ||
          input.path.startsWith("/api/v1/sessions?")
        ) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            bodyText: "[]",
            target,
          };
        }
        if (
          input.path === "/api/v1/podium/peer-responder" &&
          input.method === "PUT"
        ) {
          const body = input.body as { connectionId: string; active: boolean };
          putCalls.push({
            active: body.active,
            connectionId: body.connectionId,
            tunnelAuth: input.headers?.["X-Tunnel-Authorization"],
            at: Date.now(),
          });
          if (
            rejectOldTicketOnce &&
            input.headers?.["X-Tunnel-Authorization"] === "tunnel tok-1"
          ) {
            return {
              status: 401,
              headers: { "content-type": "text/plain" },
              bodyText: "Tunnel token expired",
              target,
            };
          }
          if (failNextPutsWith500 > 0) {
            failNextPutsWith500--;
            return {
              status: 500,
              headers: { "content-type": "application/json" },
              bodyText: JSON.stringify({ message: "Transient error" }),
              target,
            };
          }
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            bodyText: JSON.stringify({
              ok: true,
              active: body.active,
            }),
            target,
          };
        }
        return {
          status: 404,
          headers: { "content-type": "text/plain" },
          bodyText: "Not found",
          target,
        };
      },
    );

    const sseMock = mock.method(
      transport,
      "safePeerSseRequest",
      async (input: transport.PeerSseRequestInput) => {
        sseOpenCount++;
        input.onOpen?.(
          { status: 200, headers: { "content-type": "text/event-stream" } },
          { pause() {}, resume() {} },
        );
        await new Promise<void>((resolve) => {
          sseKeepOpenResolve = resolve;
          input.signal?.addEventListener("abort", () => resolve(), {
            once: true,
          });
        });
      },
    );

    let directActive = false;
    const ctx = createFakeContext(primaryNodeId);
    const manager = new EndpointManager({
      context: ctx.context,
      getAuthRequired: () => true,
      getDirectResponderActive: () => directActive,
      tunnelProvider: fakeProvider,
      probeErrorFloorMs: 0,
      upstreamIdleGraceMs: 0,
      responderRetryBaseMs: 25,
    });
    manager.resume();

    try {
      const importRes = await manager.importFleetEntries(
        [
          {
            name: "Responder Peer",
            baseUrl: tunnelOrigin,
            nodeId: peerNodeId,
            privateTunnelId: "respbox.usw2",
            apiKey: PEER_B_KEY,
          },
        ],
        { allowSecrets: true },
      );
      const epId = importRes.items[0]!.endpointId!;

      // Track endpoint_status broadcasts to verify pendingVerification: false is broadcast.
      const statusEvents: Array<{
        endpointId: string;
        pendingVerification?: boolean;
      }> = [];
      const unsubscribe = manager.subscribeFederatedEvents((ev) => {
        if (ev.event === "endpoint_status") {
          statusEvents.push({
            endpointId: ev.data.endpointId,
            pendingVerification: ev.data.pendingVerification,
          });
        }
      });

      const waitUntil = async (fn: () => boolean, timeoutMs = 3_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (fn()) {
            return;
          }
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.ok(fn(), "Condition timed out");
      };

      await waitUntil(() => sseOpenCount === 1);
      // Clearing pendingVerification on live handshake must emit pendingVerification: false.
      assert.ok(
        statusEvents.some(
          (e) => e.endpointId === epId && e.pendingVerification === false,
        ),
        "clearing pendingVerification must broadcast via endpoint_status",
      );

      // Flip false -> true -> false on the SAME open SSE connection (zero SSE restarts).
      directActive = true;
      manager.setDirectResponderActive(true);
      await waitUntil(() => putCalls.some((c) => c.active === true));
      assert.strictEqual(sseOpenCount, 1, "SSE must stay open without restart");

      // Simulate 401 while /health disambiguation returns non-HTML 429 twice (covering
      // both pre- and post-classification probes): must NOT mark responderPutUnsupported;
      // must back off and then renew ticket & succeed on retry.
      const beforeInconclusive = putCalls.length;
      rejectOldTicketOnce = true;
      failHealthDisambiguationCount = 2;
      directActive = false;
      manager.setDirectResponderActive(false);
      await waitUntil(() =>
        putCalls
          .slice(beforeInconclusive)
          .some((c) => c.active === false && c.tunnelAuth === "tunnel tok-2"),
      );
      const inconclusiveSlice = putCalls.slice(beforeInconclusive);
      assert.ok(
        inconclusiveSlice.length >= 3,
        "must back off after inconclusive /health 429 and retry before ticket renewal",
      );
      assert.ok(
        inconclusiveSlice[1]!.at - inconclusiveSlice[0]!.at >= 15,
        "inconclusive health probe must schedule backoff rather than spinning immediately",
      );
      assert.strictEqual(
        sseOpenCount,
        1,
        "Ticket renewal on PUT must not restart SSE",
      );
      rejectOldTicketOnce = false;

      // Exercise > 4 consecutive 500s (beyond old 4-retry ceiling) with controlled 25ms base backoff:
      // assert actual increasing backoff elapsed time (catching any 0ms spin loop) and recovery.
      const beforeFailCount = putCalls.length;
      failNextPutsWith500 = 6;
      directActive = true;
      manager.setDirectResponderActive(true);
      await waitUntil(() => putCalls.length >= beforeFailCount + 7, 5_000);
      const retrySlice = putCalls.slice(beforeFailCount, beforeFailCount + 7);
      // 6 backoffs at 25, 50, 100, 200, 400, 800 ms => theoretical 1575 ms; assert >= 800ms
      // and late gap (>4th retry) >= 150ms so 0ms tight loops always fail.
      const totalRetryElapsed = retrySlice[6]!.at - retrySlice[0]!.at;
      const postFourthGap = retrySlice[6]!.at - retrySlice[5]!.at;
      assert.ok(
        totalRetryElapsed >= 800,
        `expected exponential backoff across 6 failures (>=800ms), got ${totalRetryElapsed}ms`,
      );
      assert.ok(
        postFourthGap >= 150,
        `expected backed-off gap after 4th failure (>=150ms), got ${postFourthGap}ms`,
      );
      const afterRecoveryCount = putCalls.length;
      await new Promise((r) => setTimeout(r, 150));
      assert.strictEqual(
        putCalls.length,
        afterRecoveryCount,
        "confirmed 200 { ok: true } PUT after >4 retries must converge and stop retrying",
      );

      // Simulate an ambiguous failure on true -> false, then revert desired BACK to true
      // BEFORE recovery: because sentResponder became undefined on the failed false attempt,
      // reverting desired back to true must STILL dispatch PUT(true)!
      const beforeRevertCount = putCalls.length;
      failNextPutsWith500 = 1;
      directActive = false;
      manager.setDirectResponderActive(false);
      await waitUntil(() => putCalls.length >= beforeRevertCount + 1, 2_000);
      // Immediately revert desired back to true while failed false is pending retry.
      directActive = true;
      manager.setDirectResponderActive(true);
      await waitUntil(
        () => putCalls.slice(beforeRevertCount).length >= 2,
        2_000,
      );
      const revertSlice = putCalls.slice(beforeRevertCount);
      assert.deepStrictEqual(
        revertSlice.slice(0, 2).map((c) => c.active),
        [false, true],
        "reversing desired state before recovery must immediately dispatch PUT(true) without retrying PUT(false)",
      );
      const settledPutCount = putCalls.length;
      await new Promise((r) => setTimeout(r, 150));
      assert.strictEqual(
        putCalls.length,
        settledPutCount,
        "post-revert confirmed PUT(true) must converge with zero further retries",
      );

      sseKeepOpenResolve?.();
      unsubscribe();
    } finally {
      await manager.stop();
      jsonMock.mock.restore();
      sseMock.mock.restore();
    }

    // 2. Import validation: mismatched privateTunnelId cluster fails before persist,
    //    MAX_ENDPOINTS pre-check rejects atomically, and globalState.update failure rolls back SecretStorage.
    const ctx2 = createFakeContext("5656cccc-5656-4565-8565-565656565656");
    let failGlobalUpdate = false;
    const origUpdate = ctx2.context.globalState.update.bind(
      ctx2.context.globalState,
    );
    ctx2.context.globalState.update = async (key: string, value: unknown) => {
      if (failGlobalUpdate) {
        throw new Error("Simulated globalState write failure");
      }
      return origUpdate(key, value);
    };
    const mgr2 = new EndpointManager({
      context: ctx2.context,
      getAuthRequired: () => true,
      probeErrorFloorMs: 0,
      upstreamIdleGraceMs: 0,
      responderRetryBaseMs: 25,
    });
    mgr2.resume();
    try {
      const badCluster = await mgr2.importFleetEntries(
        [
          {
            name: "Bad Cluster",
            baseUrl: "https://box-23333.usw2.devtunnels.ms",
            nodeId: "7878dddd-7878-4787-8787-787878787878",
            privateTunnelId: "box.aue",
            apiKey: "should-not-store",
          },
        ],
        { allowSecrets: true },
      );
      assert.strictEqual(badCluster.failedCount, 1);
      assert.strictEqual(mgr2.listPublicEndpoints().length, 0);
      assert.strictEqual(ctx2.secretStore.size, 0);

      // MAX_ENDPOINTS pre-check rejects batch atomically before writing anything.
      const seventeen = Array.from({ length: 17 }, (_, i) => ({
        name: `Host ${i}`,
        baseUrl: `http://192.168.10.${i + 1}:23333`,
      }));
      await assert.rejects(
        () => mgr2.importFleetEntries(seventeen, { allowSecrets: false }),
        (err: unknown) =>
          err instanceof Error &&
          (err as { code?: string }).code === "max_endpoints_reached",
      );
      assert.strictEqual(mgr2.listPublicEndpoints().length, 0);

      // SecretStorage rollback when globalState.update throws.
      failGlobalUpdate = true;
      await assert.rejects(() =>
        mgr2.importFleetEntries(
          [
            {
              name: "Rollback Tunnel",
              baseUrl: "https://rb-23333.usw2.devtunnels.ms",
              nodeId: "8989eeee-8989-4898-8898-898989898989",
              privateTunnelId: "rb.usw2",
              apiKey: "must-roll-back-secret",
            },
          ],
          { allowSecrets: true },
        ),
      );
      assert.strictEqual(mgr2.listPublicEndpoints().length, 0);
      assert.strictEqual(
        ctx2.secretStore.size,
        0,
        "SecretStorage entries must be rolled back when globalState.update fails",
      );
    } finally {
      await mgr2.stop();
    }

    // 3. Legacy peer without `peer_responder` rejects single-host proxyInstallClaudeHook with 501,
    //    and Fleet Away Mode reconciles `endpoint_outcome_unknown` on hook install + reports offline target.
    const { registerPodiumRoutes } =
      await import("../../server/routes/podiumRoutes");
    const legacyCtx = createFakeContext("abab1111-abab-4aba-8aba-abababababab");
    const legacyPeerId = "cdcd2222-cdcd-4cdc-8cdc-cdcdcdcdcdcd";
    const modernPeerId = "efef3333-efef-4efe-8efe-efefefefefef";
    const legacyOrigin = "http://192.168.77.10:23333";
    const modernOrigin = "http://192.168.77.11:23333";
    const offlineOrigin = "http://192.168.77.12:23333";
    let downgradeModernPeer = false;
    const proxiedOwnerPins: Array<{
      method?: string;
      path: string;
      ownerNodeId?: string;
    }> = [];

    const routeJsonMock = mock.method(
      transport,
      "safePeerJsonRequest",
      async (input: transport.PeerJsonRequestInput) => {
        const target = normalizeAndValidateEndpointUrl(input.baseUrl);
        if (input.path === "/health") {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            bodyText: JSON.stringify({ name: "Agent Maestro" }),
            target,
          };
        }
        if (input.path === "/api/v1/podium/node") {
          const isLegacy = input.baseUrl === legacyOrigin;
          const features =
            isLegacy || (input.baseUrl === modernOrigin && downgradeModernPeer)
              ? undefined
              : ["peer_responder"];
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            bodyText: JSON.stringify({
              nodeId: isLegacy ? legacyPeerId : modernPeerId,
              hostname: isLegacy ? "legacy-host" : "modern-host",
              version: isLegacy ? "3.2.0" : "3.3.0",
              platform: "linux",
              pathSeparator: "/",
              protocolVersion: 1,
              authRequired: true,
              ...(features ? { features } : {}),
            }),
            target,
          };
        }
        if (
          input.baseUrl === modernOrigin &&
          input.path === "/api/v1/podium/hooks/claude/install"
        ) {
          proxiedOwnerPins.push({
            method: input.method,
            path: input.path,
            ownerNodeId: (input.body as { ownerNodeId?: string } | undefined)
              ?.ownerNodeId,
          });
          throw new PeerTransportError("timeout", "Request timed out", {
            afterDispatch: true,
          });
        }
        if (
          input.baseUrl === modernOrigin &&
          input.path.startsWith("/api/v1/podium/hooks/claude") &&
          input.method === "DELETE"
        ) {
          const parsedUrl = new URL(`http://peer${input.path}`);
          proxiedOwnerPins.push({
            method: input.method,
            path: input.path,
            ownerNodeId: parsedUrl.searchParams.get("ownerNodeId") ?? undefined,
          });
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            bodyText: JSON.stringify({
              serverInstanceId: "peer-modern",
              version: 1,
              awayMode: false,
              awayModeEffective: false,
              activeClients: 0,
              claudeHook: {
                installed: false,
                state: "not_installed",
                settingsPath: "/home/user/.claude/settings.json",
                expectedUrl:
                  "http://127.0.0.1:23333/api/v1/hooks/claude/permission-request",
              },
            }),
            target,
          };
        }
        if (
          input.baseUrl === modernOrigin &&
          input.path === "/api/v1/podium/settings" &&
          input.method === "GET"
        ) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            bodyText: JSON.stringify({
              serverInstanceId: "peer-modern",
              version: 1,
              awayMode: false,
              awayModeEffective: false,
              activeClients: 0,
              claudeHook: {
                installed: true,
                state: "installed",
                settingsPath: "/home/user/.claude/settings.json",
                expectedUrl:
                  "http://127.0.0.1:23333/api/v1/hooks/claude/permission-request",
              },
            }),
            target,
          };
        }
        if (
          (input.baseUrl === legacyOrigin || input.baseUrl === modernOrigin) &&
          input.path === "/api/v1/podium/settings" &&
          input.method === "PUT"
        ) {
          proxiedOwnerPins.push({
            method: input.method,
            path: input.path,
            ownerNodeId: (input.body as { ownerNodeId?: string } | undefined)
              ?.ownerNodeId,
          });
          const isLegacy = input.baseUrl === legacyOrigin;
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            bodyText: JSON.stringify({
              serverInstanceId: isLegacy ? "peer-legacy" : "peer-modern",
              version: 1,
              awayMode: true,
              awayModeEffective: false,
              activeClients: 0,
              claudeHook: {
                installed: !isLegacy,
                state: isLegacy ? "not_installed" : "installed",
                settingsPath: "/home/user/.claude/settings.json",
                expectedUrl:
                  "http://127.0.0.1:23333/api/v1/hooks/claude/permission-request",
              },
            }),
            target,
          };
        }
        return {
          status: 404,
          headers: { "content-type": "text/plain" },
          bodyText: "Not found",
          target,
        };
      },
    );

    const routeMgr = new EndpointManager({
      context: legacyCtx.context,
      getAuthRequired: () => true,
      probeErrorFloorMs: 0,
      upstreamIdleGraceMs: 0,
      responderRetryBaseMs: 25,
    });
    routeMgr.resume();
    try {
      const legacyEp = await routeMgr.createEndpoint({
        name: "Legacy Peer",
        baseUrl: legacyOrigin,
        apiKey: PEER_B_KEY,
      });
      const modernEp = await routeMgr.createEndpoint({
        name: "Modern Peer",
        baseUrl: modernOrigin,
        apiKey: PEER_B_KEY,
      });
      const offlineImported = await routeMgr.importFleetEntries(
        [{ name: "Offline Peer", baseUrl: offlineOrigin }],
        { allowSecrets: false },
      );
      const offlineEpId = offlineImported.items[0]!.endpointId!;

      // Single-host proxyInstallClaudeHook must return 501 for legacy peer without peer_responder,
      // AND also re-check features from the fresh forced handshake if a modern peer downgraded.
      await assert.rejects(
        () =>
          routeMgr.proxyInstallClaudeHook(legacyEp.id, {
            ownerNodeId: legacyPeerId,
          }),
        (err: unknown) =>
          err instanceof Error &&
          (err as { status?: number; code?: string }).status === 501 &&
          (err as { code?: string }).code === "endpoint_feature_unsupported",
      );
      downgradeModernPeer = true;
      await assert.rejects(
        () =>
          routeMgr.proxyInstallClaudeHook(modernEp.id, {
            ownerNodeId: modernPeerId,
          }),
        (err: unknown) =>
          err instanceof Error &&
          (err as { status?: number; code?: string }).status === 501 &&
          (err as { code?: string }).code === "endpoint_feature_unsupported",
      );
      downgradeModernPeer = false;
      // Restore cached modernPeer features via testSavedEndpoint before Fleet Away Mode check.
      await routeMgr.testSavedEndpoint(modernEp.id);

      // Fleet Away Mode reconciles hook-install timeout as outcomeUnknown with refreshed settings,
      // flags legacy peer upgradeRequired + hookNeedsInstall, and reports offline target as skipped.
      const hub = new SessionHub([], { idleGraceMs: 0 });
      const podiumApp = new OpenAPIHono();
      const localSettings = {
        serverInstanceId: "test-server",
        version: 1,
        awayMode: true,
        awayModeEffective: true,
        activeClients: 1,
        claudeHook: {
          installed: false,
          state: "not_installed" as const,
          settingsPath: "/tmp/settings.json",
          expectedUrl:
            "http://127.0.0.1:23333/api/v1/hooks/claude/permission-request",
        },
      };
      registerPodiumRoutes(podiumApp, {
        hub,
        endpointManager: routeMgr,
        checkFederationAccess: () => true,
        canMutateHostConfig: () => true,
        settingsController: {
          getPodiumSettings: async () => localSettings,
          setAwayMode: async () => localSettings,
          installClaudeHook: async () => localSettings,
          uninstallClaudeHook: async () => localSettings,
        },
      });
      const app = new OpenAPIHono();
      app.route("/api/v1", podiumApp);

      const fleetRes = await app.request("/api/v1/podium/fleet/away-mode", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          awayMode: true,
          hookInstallTargets: [
            { endpointId: modernEp.id, ownerNodeId: modernPeerId },
            { endpointId: legacyEp.id, ownerNodeId: legacyPeerId },
            {
              endpointId: offlineEpId,
              ownerNodeId: "00000000-0000-4000-8000-000000000000",
            },
          ],
        }),
      });
      assert.strictEqual(fleetRes.status, 200);
      const fleetBody = (await fleetRes.json()) as {
        results: Array<{
          endpointId: string;
          ok: boolean;
          skipped?: boolean;
          outcomeUnknown?: boolean;
          upgradeRequired?: boolean;
          hookNeedsInstall?: boolean;
          message?: string;
          settings?: { claudeHook: { state: string } };
        }>;
      };
      const localRes = fleetBody.results.find((r) => r.endpointId === "local");
      const modernRes = fleetBody.results.find(
        (r) => r.endpointId === modernEp.id,
      );
      const legacyRes = fleetBody.results.find(
        (r) => r.endpointId === legacyEp.id,
      );
      const offlineRes = fleetBody.results.find(
        (r) => r.endpointId === offlineEpId,
      );

      assert.strictEqual(localRes?.hookNeedsInstall, true);
      assert.ok(
        localRes?.message?.includes("Claude hook still needs installation"),
        "hookNeedsInstall must populate an explicit warning message",
      );
      assert.strictEqual(modernRes?.ok, false);
      assert.strictEqual(modernRes?.outcomeUnknown, true);
      assert.strictEqual(modernRes?.settings?.claudeHook.state, "installed");
      assert.strictEqual(legacyRes?.upgradeRequired, true);
      assert.strictEqual(legacyRes?.hookNeedsInstall, true);
      assert.strictEqual(offlineRes?.skipped, true);

      // Downgrade modernPeer (omitting `features`) while cached features still hold
      // `peer_responder`: Fleet Away Mode without hook target must detect the downgrade
      // from proxySetAwayMode's forced handshake and report upgradeRequired without pendingResponder.
      downgradeModernPeer = true;
      const downgradedFleetRes = await app.request(
        "/api/v1/podium/fleet/away-mode",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ awayMode: true }),
        },
      );
      assert.strictEqual(downgradedFleetRes.status, 200);
      const downgradedBody = (await downgradedFleetRes.json()) as {
        results: Array<{
          endpointId: string;
          ok: boolean;
          upgradeRequired?: boolean;
          pendingResponder?: boolean;
        }>;
      };
      const downgradedModern = downgradedBody.results.find(
        (r) => r.endpointId === modernEp.id,
      );
      assert.strictEqual(downgradedModern?.ok, true);
      assert.strictEqual(downgradedModern?.upgradeRequired, true);
      assert.strictEqual(downgradedModern?.pendingResponder, undefined);
      downgradeModernPeer = false;

      // Verify all three proxied mutations forwarded the confirmed ownerNodeId to the peer.
      await routeMgr.proxyUninstallClaudeHook(modernEp.id, {
        ownerNodeId: modernPeerId,
      });
      assert.ok(
        proxiedOwnerPins.some(
          (p) =>
            p.method === "POST" &&
            p.path === "/api/v1/podium/hooks/claude/install" &&
            p.ownerNodeId === modernPeerId,
        ),
        "proxyInstallClaudeHook must forward ownerNodeId in request body",
      );
      assert.ok(
        proxiedOwnerPins.some(
          (p) =>
            p.method === "PUT" &&
            p.path === "/api/v1/podium/settings" &&
            p.ownerNodeId === modernPeerId,
        ),
        "proxySetAwayMode must forward ownerNodeId in request body",
      );
      assert.ok(
        proxiedOwnerPins.some(
          (p) =>
            p.method === "DELETE" &&
            p.path.startsWith("/api/v1/podium/hooks/claude?") &&
            p.ownerNodeId === modernPeerId,
        ),
        "proxyUninstallClaudeHook must forward ownerNodeId in query string",
      );
    } finally {
      await routeMgr.stop();
      routeJsonMock.mock.restore();
    }

    // 4. secret_locked masks port_mismatch on installClaudeHook without allowPortRepair.
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-hook-locked-"));
    const claudeHome = path.join(tmpDir, "claude");
    await fs.mkdir(claudeHome, { recursive: true });
    await fs.writeFile(
      path.join(claudeHome, "settings.json"),
      JSON.stringify({
        hooks: {
          PermissionRequest: [
            {
              hooks: [
                {
                  type: "http",
                  url: "http://127.0.0.1:29999/api/v1/hooks/claude/permission-request",
                  headers: {
                    "X-Agent-Maestro-Hook-Managed": "1",
                    "X-Agent-Maestro-Hook-Secret": "existing-secret",
                  },
                },
              ],
            },
          ],
        },
      }),
      "utf8",
    );
    const lockedPort = await findFreePort();
    const lockedCtx = createFakeContext("f0f04444-f0f0-4f0f-8f0f-f0f0f0f0f0f0");
    lockedCtx.setSecretLocked(true);
    const lockedProxy = new ProxyServer(lockedPort, lockedCtx.context, {
      getClaudeHome: () => claudeHome,
      queueHome: path.join(tmpDir, "q"),
      webDistDir: tmpDir,
    });
    try {
      await lockedProxy.start();
      await assert.rejects(
        () => lockedProxy.installClaudeHook(),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "port_mismatch",
        "installClaudeHook must reject port_mismatch even when SecretStorage is locked",
      );
    } finally {
      await lockedProxy.stop().catch(() => undefined);
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("global SSE cleans up federated listener when synchronous bootstrap snapshot overflows queue (F1)", async () => {
    const { registerPodiumRoutes } =
      await import("../../server/routes/podiumRoutes");
    const hub = new SessionHub([], { idleGraceMs: 0 });
    const ctx = createFakeContext("f1f10000-0000-4000-8000-000000000001");
    const manager = new EndpointManager({
      context: ctx.context,
      getAuthRequired: () => true,
      upstreamIdleGraceMs: 0,
    });
    manager.resume();

    // Seed an enabled endpoint with a cached sessions snapshot whose serialized
    // SSE frame exceeds MAX_SSE_QUEUED_BYTES (4 MiB) so subscribeFederatedEvents
    // synchronously triggers queue_overflow -> done() before returning the
    // unsubscribe handle.
    const hugeTitle = "x".repeat(256 * 1024);
    const hugeSessions: UnifiedSession[] = Array.from(
      { length: 20 },
      (_, idx) => ({
        id: makeFederatedSessionId("ep-overflow", `codex:s-${idx}`),
        agentId: "codex",
        nativeId: `s-${idx}`,
        endpointId: "ep-overflow",
        title: `${hugeTitle}-${idx}`,
        cwd: "/tmp/demo",
        source: "native",
        controlMode: "managed",
        status: "idle",
        createdAt: "2026-12-14T00:00:00.000Z",
        updatedAt: "2026-12-14T00:00:00.000Z",
        capabilities: {
          discoverSessions: true,
          liveTail: true,
          sendMessage: true,
          steerTurn: false,
          approveInteraction: false,
          interruptTurn: true,
          forkSession: false,
          renameSession: false,
          configureSession: false,
          createSession: false,
        },
      }),
    );
    const fakeState = {
      record: {
        id: "ep-overflow",
        name: "Overflow Peer",
        baseUrl: "http://192.168.99.10:23333",
        enabled: true,
        addedAt: "2026-12-14T00:00:00.000Z",
      },
      status: "connected",
      generation: 1,
      syncVersion: 1,
      sseOpenEpoch: 1,
      sseConnected: true,
      syncingSnapshot: false,
      syncedAt: Date.now(),
      sessionsCache: hugeSessions,
      liveReadRecoveryAttempt: 0,
      reconnectAttempt: 0,
      syncBuffer: [],
      syncBufferBytes: 0,
      syncDeletedIds: new Set<string>(),
      activeSessionStreams: 0,
      sessionStreamControllers: new Set<AbortController>(),
      responderRetryAttempt: 0,
    };
    const internalMgr = manager as unknown as {
      endpoints: Map<string, unknown>;
      federatedListeners: Set<unknown>;
      ensureAllUpstreamSseStarted: () => void;
    };
    internalMgr.endpoints.set("ep-overflow", fakeState);
    // Avoid real network connect attempts when ensureAllUpstreamSseStarted runs.
    internalMgr.ensureAllUpstreamSseStarted = () => undefined;

    const podiumApp = new OpenAPIHono();
    registerPodiumRoutes(podiumApp, {
      hub,
      endpointManager: manager,
      checkFederationAccess: () => true,
    });
    const app = new OpenAPIHono();
    app.route("/api/v1", podiumApp);

    const warnSpy = mock.method(logger, "warn");
    try {
      const res = await app.request("http://127.0.0.1:23333/api/v1/events", {
        headers: { accept: "text/event-stream" },
      });
      assert.strictEqual(res.status, 200);
      // Assert overflow warning AND listener removal BEFORE cancelling the response
      // so ordinary stream abort cleanup cannot mask a non-overflowing fixture.
      await waitForCondition(
        () =>
          warnSpy.mock.calls.some((call) =>
            String(call.arguments[0] ?? "").includes(
              "exceeding queued byte limit",
            ),
          ),
        1_000,
      );
      assert.strictEqual(
        internalMgr.federatedListeners.size,
        0,
        "federated listener must be unsubscribed immediately when synchronous bootstrap snapshot triggers queue overflow",
      );
      await res.body?.cancel().catch(() => undefined);
    } finally {
      warnSpy.mock.restore();
      await manager.stop();
      hub.dispose();
    }
  });

  test("runRemoteSessionStream guards stale 502 status updates with sseOpenEpoch and emits retryable stream_dropped on recovery (D3)", async () => {
    const peerNodeId = "d3d30000-0000-4000-8000-000000000001";
    const ctx = createFakeContext("d3d31111-0000-4000-8000-000000000002");
    const peerOrigin = "http://192.168.99.20:23333";

    const jsonMock = mock.method(
      transport,
      "safePeerJsonRequest",
      async (input: transport.PeerJsonRequestInput) => {
        const target = normalizeAndValidateEndpointUrl(input.baseUrl);
        if (input.path === "/health") {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            bodyText: JSON.stringify({ name: "Agent Maestro" }),
            target,
          };
        }
        if (input.path === "/api/v1/podium/node") {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            bodyText: JSON.stringify({
              nodeId: peerNodeId,
              hostname: "peer-d3",
              version: "3.0.0",
              platform: "linux",
              pathSeparator: "/",
              protocolVersion: 1,
              authRequired: true,
            }),
            target,
          };
        }
        return {
          status: 404,
          headers: {},
          bodyText: "{}",
          target,
        };
      },
    );

    let managerRef: EndpointManager | undefined;
    let endpointIdRef = "";
    let sseFailureMode:
      "recovered_http_500" | "unchanged_http_500" | "recovered_op_error" =
      "recovered_http_500";
    const sseMock = mock.method(transport, "safePeerSseRequest", async () => {
      const state = (
        managerRef as unknown as {
          endpoints: Map<
            string,
            {
              status: string;
              sseConnected: boolean;
              sseOpenEpoch: number;
              syncingSnapshot: boolean;
              lastError?: string;
              lastErrorCode?: string;
            }
          >;
        }
      ).endpoints.get(endpointIdRef)!;
      if (
        sseFailureMode === "recovered_http_500" ||
        sseFailureMode === "recovered_op_error"
      ) {
        // Simulate global upstream SSE reconnecting (bumping sseOpenEpoch and
        // marking connected) while this session stream open fails.
        state.sseConnected = true;
        state.syncingSnapshot = false;
        state.sseOpenEpoch += 1;
        state.status = "connected";
        state.lastError = undefined;
        state.lastErrorCode = undefined;
      }
      if (sseFailureMode === "recovered_op_error") {
        // Mirrors a retryable 502 EndpointOperationError rethrown from
        // `ensureVerifiedPeer` during private-tunnel ticket renewal.
        const err = new EndpointOperationError(
          502,
          "endpoint_unreachable",
          "Remote endpoint unreachable during ticket renewal",
        );
        throw err;
      }
      throw new PeerSseStatusError(
        500,
        { "content-type": "text/plain" },
        "upstream internal error",
      );
    });

    const manager = new EndpointManager({
      context: ctx.context,
      getAuthRequired: () => true,
      upstreamIdleGraceMs: 0,
    });
    managerRef = manager;
    manager.resume();

    try {
      const added = await manager.createEndpoint({
        name: "Peer D3",
        baseUrl: peerOrigin,
        apiKey: PEER_B_KEY,
      });
      endpointIdRef = added.id;

      // 1) Stale 502 after sseOpenEpoch advanced must NOT downgrade the endpoint
      //    and must emit retryable `stream_dropped` so browser backoff recovers.
      const preparedRecovered = await manager.prepareRemoteSessionStream(
        endpointIdRef,
        "codex:s1",
      );
      const recoveredFrames: Array<{
        event: string;
        data: { code?: string };
      }> = [];
      const ctrl1 = new AbortController();
      await manager.runRemoteSessionStream({
        prepared: preparedRecovered,
        remoteSessionId: "codex:s1",
        afterSeq: 0,
        signal: ctrl1.signal,
        emitFrame: (event, data) =>
          recoveredFrames.push({ event, data: data as { code?: string } }),
      });

      const recoveredErr = recoveredFrames.find(
        (f) => f.event === "peer_error",
      );
      assert.strictEqual(
        recoveredErr?.data.code,
        "stream_dropped",
        "suppressed stale 502 on a recovered peer must emit retryable stream_dropped",
      );
      const viewAfterRecovered = manager
        .listPublicEndpoints()
        .find((e) => e.id === endpointIdRef);
      assert.strictEqual(
        viewAfterRecovered?.status,
        "connected",
        "stale 502 from session stream must not downgrade endpoint after sseOpenEpoch advanced",
      );
      assert.strictEqual(viewAfterRecovered?.lastErrorCode, undefined);

      // 2) Stale retryable 502 EndpointOperationError (e.g. from ticket renewal)
      //    after sseOpenEpoch advanced must also emit retryable `stream_dropped`.
      sseFailureMode = "recovered_op_error";
      const preparedOpRecovered = await manager.prepareRemoteSessionStream(
        endpointIdRef,
        "codex:s1",
      );
      const opRecoveredFrames: Array<{
        event: string;
        data: { code?: string };
      }> = [];
      const ctrlOp = new AbortController();
      await manager.runRemoteSessionStream({
        prepared: preparedOpRecovered,
        remoteSessionId: "codex:s1",
        afterSeq: 0,
        signal: ctrlOp.signal,
        emitFrame: (event, data) =>
          opRecoveredFrames.push({ event, data: data as { code?: string } }),
      });

      const opRecoveredErr = opRecoveredFrames.find(
        (f) => f.event === "peer_error",
      );
      assert.strictEqual(
        opRecoveredErr?.data.code,
        "stream_dropped",
        "retryable 502 EndpointOperationError on a recovered peer must emit retryable stream_dropped",
      );
      const viewAfterOpRecovered = manager
        .listPublicEndpoints()
        .find((e) => e.id === endpointIdRef);
      assert.strictEqual(viewAfterOpRecovered?.status, "connected");

      // 3) Control: without an sseOpenEpoch advance, the same HTTP 500 -> 502
      //    must still downgrade the endpoint to `unreachable` and emit `endpoint_unreachable`.
      sseFailureMode = "unchanged_http_500";
      const preparedUnchanged = await manager.prepareRemoteSessionStream(
        endpointIdRef,
        "codex:s1",
      );
      const unchangedFrames: Array<{
        event: string;
        data: { code?: string };
      }> = [];
      const ctrl2 = new AbortController();
      await manager.runRemoteSessionStream({
        prepared: preparedUnchanged,
        remoteSessionId: "codex:s1",
        afterSeq: 0,
        signal: ctrl2.signal,
        emitFrame: (event, data) =>
          unchangedFrames.push({ event, data: data as { code?: string } }),
      });

      const unchangedErr = unchangedFrames.find(
        (f) => f.event === "peer_error",
      );
      assert.strictEqual(
        unchangedErr?.data.code,
        "endpoint_unreachable",
        "genuine 502 without sseOpenEpoch advance must emit endpoint_unreachable",
      );
      const viewAfterUnchanged = manager
        .listPublicEndpoints()
        .find((e) => e.id === endpointIdRef);
      assert.strictEqual(
        viewAfterUnchanged?.status,
        "unreachable",
        "genuine 502 without sseOpenEpoch advance must still downgrade endpoint status",
      );
      assert.strictEqual(
        viewAfterUnchanged?.lastErrorCode,
        "endpoint_unreachable",
      );
    } finally {
      await manager.stop();
      sseMock.mock.restore();
      jsonMock.mock.restore();
    }
  });
});
