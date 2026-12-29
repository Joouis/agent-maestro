import { OpenAPIHono } from "@hono/zod-openapi";
import * as assert from "assert";
import * as fs from "fs/promises";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

import {
  CLAUDE_HOOK_MANAGED_HEADER,
  CLAUDE_HOOK_SECRET_HEADER,
  CLAUDE_PERMISSION_HOOK_PATH,
  getClaudeSettingsPath,
} from "../../agents/drivers/claudeHookConfig";
import type { PodiumSettings } from "../../agents/types";
import { ProxyServer } from "../../server/ProxyServer";
import { SESSION_COOKIE_NAME } from "../../server/middleware/authMiddleware";
import {
  CLAUDE_HOOK_SECRET_KEY,
  PODIUM_AWAY_MODE_STATE_KEY,
} from "../../utils/constant";
import { localRequest } from "./localRequest";

const ADMIN = "admin-key-hook-tests-0123456789";
const LLM = "llm-key-hook-tests-0123456789";

function createMockContext(
  options: {
    initialSecrets?: Record<string, string>;
    initialGlobalState?: Record<string, unknown>;
    failSecretStore?: boolean;
    failSecretGet?: boolean;
  } = {},
) {
  const secretStore = new Map<string, string>(
    Object.entries(options.initialSecrets ?? {}),
  );
  const globalStore = new Map<string, unknown>(
    Object.entries(options.initialGlobalState ?? {}),
  );
  const emitter = new vscode.EventEmitter<vscode.SecretStorageChangeEvent>();
  const storeCalls: Array<{ key: string; value: string }> = [];
  const deleteCalls: string[] = [];

  const context = {
    secrets: {
      get: async (key: string) => {
        if (options.failSecretGet) {
          throw new Error("Keychain locked");
        }
        return secretStore.get(key);
      },
      store: async (key: string, value: string) => {
        storeCalls.push({ key, value });
        if (options.failSecretStore) {
          throw new Error("Keychain store failed");
        }
        secretStore.set(key, value);
        emitter.fire({ key });
      },
      delete: async (key: string) => {
        deleteCalls.push(key);
        secretStore.delete(key);
        emitter.fire({ key });
      },
      onDidChange: emitter.event,
    },
    globalState: {
      get: <T>(key: string, defaultValue?: T) =>
        globalStore.has(key) ? (globalStore.get(key) as T) : defaultValue,
      update: async (key: string, value: unknown) => {
        if (value === undefined) {
          globalStore.delete(key);
        } else {
          globalStore.set(key, value);
        }
      },
    },
  } as unknown as vscode.ExtensionContext;

  return {
    context,
    secretStore,
    globalStore,
    storeCalls,
    deleteCalls,
    fireSecretChange(key: string) {
      emitter.fire({ key });
    },
    dispose() {
      emitter.dispose();
    },
  };
}

function getApp(proxy: ProxyServer): OpenAPIHono {
  return (proxy as unknown as { app: OpenAPIHono }).app;
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Could not get free port")));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

function sendRawHttpPost(
  port: number,
  urlPath: string,
  headers: Record<string, string>,
  body: string | Buffer,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: urlPath,
        method: "POST",
        headers,
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk.toString()));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: data }),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

async function waitFor<T>(
  predicate: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 3_000,
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await predicate();
    if (val) {
      return val;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for condition");
}

suite("Podium Phase 3b Hook & Settings Routes", () => {
  let tmpDir: string;
  let claudeHome: string;
  let workspaceDir: string;

  setup(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-podium-hook-routes-"));
    claudeHome = path.join(tmpDir, "claude-home");
    workspaceDir = path.join(tmpDir, "workspace");
    await fs.mkdir(path.join(claudeHome, "projects"), { recursive: true });
    await fs.mkdir(workspaceDir, { recursive: true });
  });

  teardown(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test("Copilot connector is local-only and cannot use browser or Admin authentication", async () => {
    const mock = createMockContext();
    const proxy = new ProxyServer(33333, mock.context, {
      getCopilotHome: () => tmpDir,
    });
    const app = getApp(proxy);
    const post = (
      route: string,
      headers: Record<string, string>,
      ip = "127.0.0.1",
    ) =>
      app.request(
        "http://127.0.0.1:33333/api/v1/" + route,
        { method: "POST", headers: { host: "127.0.0.1:33333", ...headers } },
        { incoming: { socket: { remoteAddress: ip } } } as never,
      );
    const origin = { Origin: "http://127.0.0.1:33333" };
    const manage = "podium/copilot-extension/install";
    const connector = "hooks/copilot";
    try {
      assert.equal(
        (await post(connector, { Authorization: "Bearer " + ADMIN })).status,
        401,
      );
      for (const method of ["GET", "OPTIONS"]) {
        const result = await app.request(
          "http://127.0.0.1:33333/api/v1/" + connector,
          { method, headers: { host: "127.0.0.1:33333" } },
          { incoming: { socket: { remoteAddress: "127.0.0.1" } } } as never,
        );
        assert.equal(result.status, 405);
      }
      assert.equal((await post(connector, origin)).status, 403);
      assert.equal((await post(connector, {}, "192.0.2.10")).status, 403);
      for (const headers of [
        { "X-Forwarded-Host": "test.devtunnels.ms" },
        { "X-AM-Peer-Hop": "1" },
        { Via: "proxy" },
      ] as Record<string, string>[]) {
        assert.equal((await post(connector, headers)).status, 403);
        assert.equal(
          (await post(manage, { ...origin, ...headers })).status,
          403,
        );
      }
      assert.equal((await post(manage, {})).status, 403);
      assert.equal(mock.storeCalls.length, 0);
    } finally {
      await proxy.stop();
      mock.dispose();
    }
  });

  test("pre-parse hook guard rejects non-loopback, missing socket, proxy headers (incl. X-Forwarded-Port), bad Host, Origin, bad/locked secret, and oversized bodies", async () => {
    const mock = createMockContext();
    const proxy = new ProxyServer(23333, mock.context, {
      getClaudeHome: () => claudeHome,
    });
    const secret = "valid-hook-secret-abcdef0123456789";
    proxy.setClaudeHookSecretForTest({ status: "set", value: secret });
    const app = getApp(proxy);

    const req = (
      headers: Record<string, string>,
      body = "{ not json",
      remoteAddress?: string,
    ) =>
      app.request(
        `http://127.0.0.1:23333${CLAUDE_PERMISSION_HOOK_PATH}`,
        {
          method: "POST",
          headers,
          body,
        },
        remoteAddress !== undefined
          ? ({ incoming: { socket: { remoteAddress } } } as never)
          : undefined,
      );

    // 1. Missing socket binding -> 403 (fail closed)
    assert.strictEqual(
      (
        await req({
          host: "127.0.0.1:23333",
          [CLAUDE_HOOK_SECRET_HEADER]: secret,
        })
      ).status,
      403,
    );

    // 2. Non-loopback peer -> 403
    assert.strictEqual(
      (
        await req(
          { host: "127.0.0.1:23333", [CLAUDE_HOOK_SECRET_HEADER]: secret },
          "{}",
          "192.168.1.50",
        )
      ).status,
      403,
    );

    // 3. Proxy forwarding headers over loopback (Dev Tunnel simulation) -> 403
    const proxyHeadersList: Array<Record<string, string>> = [
      { "x-forwarded-for": "203.0.113.5" },
      { "x-forwarded-host": "abc.devtunnels.ms" },
      { "x-forwarded-proto": "https" },
      { "x-forwarded-port": "443" },
      { forwarded: "for=203.0.113.5" },
      { via: "1.1 tunnel" },
    ];
    for (const badHeader of proxyHeadersList) {
      const res = await req(
        {
          host: "127.0.0.1:23333",
          [CLAUDE_HOOK_SECRET_HEADER]: secret,
          ...badHeader,
        },
        "{ not json",
        "127.0.0.1",
      );
      assert.strictEqual(
        res.status,
        403,
        `Expected 403 for ${JSON.stringify(badHeader)}`,
      );
    }

    // 4. Untrusted Host headers (including .devtunnels.ms, sub.localhost, and out-of-range port) -> 403
    for (const badHost of [
      "abc.devtunnels.ms",
      "sub.localhost:23333",
      "192.168.1.5:23333",
      "localhost:99999",
    ]) {
      const res = await req(
        { host: badHost, [CLAUDE_HOOK_SECRET_HEADER]: secret },
        "{ not json",
        "127.0.0.1",
      );
      assert.strictEqual(res.status, 403, `Expected 403 for Host ${badHost}`);
    }

    // 4b. Non-POST requests (including CORS preflight OPTIONS with Origin) are rejected by the hook guard
    const getLoopback = await app.fetch(
      new Request(`http://127.0.0.1:23333${CLAUDE_PERMISSION_HOOK_PATH}`, {
        method: "GET",
        headers: { host: "127.0.0.1:23333" },
      }),
      { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
    );
    assert.strictEqual(getLoopback.status, 405);
    const getRemote = await app.fetch(
      new Request(`http://127.0.0.1:23333${CLAUDE_PERMISSION_HOOK_PATH}`, {
        method: "GET",
        headers: { host: "127.0.0.1:23333" },
      }),
      { incoming: { socket: { remoteAddress: "192.168.1.9" } } },
    );
    assert.strictEqual(getRemote.status, 403);
    const optionsPreflight = await app.fetch(
      new Request(`http://127.0.0.1:23333${CLAUDE_PERMISSION_HOOK_PATH}`, {
        method: "OPTIONS",
        headers: {
          host: "127.0.0.1:23333",
          origin: "http://127.0.0.1:23333",
          "access-control-request-method": "POST",
        },
      }),
      { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
    );
    assert.strictEqual(optionsPreflight.status, 403);

    // 5. Any Origin header (even same-origin localhost) -> 403
    assert.strictEqual(
      (
        await req(
          {
            host: "127.0.0.1:23333",
            origin: "http://127.0.0.1:23333",
            [CLAUDE_HOOK_SECRET_HEADER]: secret,
          },
          "{ not json",
          "127.0.0.1",
        )
      ).status,
      403,
    );

    // 6. Wrong or missing secret -> 401 BEFORE JSON parsing (malformed JSON must NOT return 400!)
    assert.strictEqual(
      (
        await req(
          { host: "127.0.0.1:23333", [CLAUDE_HOOK_SECRET_HEADER]: "wrong" },
          "{ not json",
          "127.0.0.1",
        )
      ).status,
      401,
    );
    assert.strictEqual(
      (await req({ host: "127.0.0.1:23333" }, "{ not json", "127.0.0.1"))
        .status,
      401,
    );

    // 7. IPv6 ::1 and IPv4-mapped ::ffff:127.0.0.1 succeed past guard -> 400 on malformed JSON
    for (const addr of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
      const res = await req(
        { host: "[::1]:23333", [CLAUDE_HOOK_SECRET_HEADER]: secret },
        "{ not json",
        addr,
      );
      assert.strictEqual(
        res.status,
        400,
        `Expected guard pass (400 JSON) for ${addr}`,
      );
    }

    // 8. Oversized payload (>512 KiB) -> 413
    const huge = "x".repeat(520 * 1024);
    assert.strictEqual(
      (
        await req(
          {
            host: "127.0.0.1:23333",
            "content-type": "application/json",
            [CLAUDE_HOOK_SECRET_HEADER]: secret,
          },
          huge,
          "127.0.0.1",
        )
      ).status,
      413,
    );

    // 9. Locked secret -> 503
    proxy.setClaudeHookSecretForTest({ status: "locked" });
    assert.strictEqual(
      (
        await req(
          { host: "127.0.0.1:23333", [CLAUDE_HOOK_SECRET_HEADER]: secret },
          "{}",
          "127.0.0.1",
        )
      ).status,
      503,
    );

    // 10. Hook endpoint is omitted from /openapi.json
    const docRes = await localRequest(
      app,
      "http://127.0.0.1:23333/openapi.json",
      {
        headers: { host: "127.0.0.1:23333" },
      },
    );
    assert.strictEqual(docRes.status, 200);
    const doc = (await docRes.json()) as { paths: Record<string, unknown> };
    assert.strictEqual(doc.paths[CLAUDE_PERMISSION_HOOK_PATH], undefined);
    assert.ok(doc.paths["/api/v1/podium/settings"]);

    await proxy.stop();
    mock.dispose();
  });

  test("management routes honor local access, Admin/cookie, remote LLM-only (403), and locked-key (503) policies, and SecretStorage failure never writes settings.json", async () => {
    const mock = createMockContext();
    const proxy = new ProxyServer(23333, mock.context, {
      getClaudeHome: () => claudeHome,
    });
    const app = getApp(proxy);

    // Keyless: GET /podium/settings works
    const resKeyless = await localRequest(
      app,
      "http://127.0.0.1:23333/api/v1/podium/settings",
      { headers: { host: "127.0.0.1:23333" } },
    );
    assert.strictEqual(resKeyless.status, 200);
    const s0 = (await resKeyless.json()) as PodiumSettings;
    assert.strictEqual(s0.awayMode, false);
    assert.strictEqual(s0.claudeHook.state, "not_installed");

    // A model credential cannot grant remote control access.
    proxy.setLlmApiKey(LLM);
    assert.strictEqual(
      (
        await app.request("http://127.0.0.1:23333/api/v1/podium/settings", {
          headers: { host: "127.0.0.1:23333", "x-api-key": LLM },
        })
      ).status,
      403,
    );

    // Locked admin key -> 503
    const lockedMock = createMockContext({ failSecretGet: true });
    const lockedProxy = new ProxyServer(23333, lockedMock.context, {
      getClaudeHome: () => claudeHome,
    });
    await lockedProxy.restoreApiKeys();
    assert.strictEqual(
      (
        await getApp(lockedProxy).request(
          "http://127.0.0.1:23333/api/v1/podium/settings",
          { headers: { host: "127.0.0.1:23333" } },
        )
      ).status,
      503,
    );
    await lockedProxy.stop();
    lockedMock.dispose();

    // Admin key set -> requires Admin key or cookie
    proxy.setAdminApiKey(ADMIN);
    assert.strictEqual(
      (
        await app.request("http://127.0.0.1:23333/api/v1/podium/settings", {
          headers: { host: "127.0.0.1:23333" },
        })
      ).status,
      401,
    );

    // Login via session cookie and install/toggle/uninstall
    const loginRes = await app.request(
      "http://127.0.0.1:23333/api/v1/auth/session",
      {
        method: "POST",
        headers: {
          host: "127.0.0.1:23333",
          "content-type": "application/json",
        },
        body: JSON.stringify({ apiKey: ADMIN }),
      },
    );
    assert.strictEqual(loginRes.status, 200);
    const setCookie = loginRes.headers.get("set-cookie") ?? "";
    const cookieMatch = setCookie.match(
      new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`),
    );
    assert.ok(cookieMatch);
    const cookieHeader = `${SESSION_COOKIE_NAME}=${cookieMatch[1]}`;

    // Install hook via cookie
    const installRes = await app.request(
      "http://127.0.0.1:23333/api/v1/podium/hooks/claude/install",
      {
        method: "POST",
        headers: { host: "127.0.0.1:23333", cookie: cookieHeader },
      },
    );
    assert.strictEqual(installRes.status, 200);
    const afterInstall = (await installRes.json()) as PodiumSettings;
    assert.strictEqual(afterInstall.claudeHook.installed, true);
    assert.strictEqual(afterInstall.claudeHook.state, "installed");
    assert.ok(mock.secretStore.get(CLAUDE_HOOK_SECRET_KEY));

    // Toggle Away Mode ON -> persisted to globalState
    const toggleRes = await app.request(
      "http://127.0.0.1:23333/api/v1/podium/settings",
      {
        method: "PUT",
        headers: {
          host: "127.0.0.1:23333",
          cookie: cookieHeader,
          "content-type": "application/json",
        },
        body: JSON.stringify({ awayMode: true }),
      },
    );
    assert.strictEqual(toggleRes.status, 200);
    const afterToggle = (await toggleRes.json()) as PodiumSettings;
    assert.strictEqual(afterToggle.awayMode, true);
    assert.strictEqual(afterToggle.awayModeEffective, false); // 0 connected SSE clients!
    assert.strictEqual(mock.globalStore.get(PODIUM_AWAY_MODE_STATE_KEY), true);

    // Uninstall hook -> removes settings entry, deletes secret, resets awayMode to false
    const delRes = await app.request(
      "http://127.0.0.1:23333/api/v1/podium/hooks/claude",
      {
        method: "DELETE",
        headers: { host: "127.0.0.1:23333", cookie: cookieHeader },
      },
    );
    assert.strictEqual(delRes.status, 200);
    const afterDel = (await delRes.json()) as PodiumSettings;
    assert.strictEqual(afterDel.claudeHook.state, "not_installed");
    assert.strictEqual(afterDel.awayMode, false);
    assert.strictEqual(mock.secretStore.get(CLAUDE_HOOK_SECRET_KEY), undefined);
    assert.strictEqual(mock.globalStore.get(PODIUM_AWAY_MODE_STATE_KEY), false);

    await proxy.stop();
    mock.dispose();

    // SecretStorage.store failure must NOT write settings.json
    const failHome = path.join(tmpDir, "claude-home-fail");
    await fs.mkdir(failHome, { recursive: true });
    const failMock = createMockContext({ failSecretStore: true });
    const failProxy = new ProxyServer(23333, failMock.context, {
      getClaudeHome: () => failHome,
    });
    const failRes = await localRequest(
      getApp(failProxy),
      "http://127.0.0.1:23333/api/v1/podium/hooks/claude/install",
      {
        method: "POST",
        headers: { host: "127.0.0.1:23333" },
      },
    );
    assert.strictEqual(failRes.status, 503);
    await assert.rejects(() => fs.stat(getClaudeSettingsPath(failHome)));
    await failProxy.stop();
    failMock.dispose();
  });

  test("proxy-only zero-impact: restoreClaudeHookSecret never writes SecretStorage or settings.json", async () => {
    const mock = createMockContext();
    const proxy = new ProxyServer(23333, mock.context, {
      getClaudeHome: () => claudeHome,
    });
    await proxy.restoreClaudeHookSecret();
    assert.strictEqual(mock.storeCalls.length, 0);
    assert.strictEqual(proxy.getClaudeHookSecretState().status, "unset");
    await assert.rejects(() => fs.stat(getClaudeSettingsPath(claudeHome)));
    await proxy.stop();
    mock.dispose();
  });

  test("real TCP HTTP/1.1 lifecycle: SSE stays alive across GET end, TCP close decrements activeClients, live hook round-trip, chunked 413, cross-window secret deletion, and restart rebind", async () => {
    const port = await getFreePort();
    const mock = createMockContext();
    const proxy = new ProxyServer(port, mock.context, {
      getClaudeHome: () => claudeHome,
      queueHome: tmpDir,
      awayDisconnectGraceMs: 80,
    });
    const secretWatch = proxy.watchApiKeySecrets();
    await proxy.restoreClaudeHookSecret();
    const started = await proxy.start();
    assert.strictEqual(started.started, true);

    try {
      // Install hook & turn on Away Mode
      const installed = await proxy.installClaudeHook();
      assert.strictEqual(installed.claudeHook.installed, true);
      const hookSecret = mock.secretStore.get(CLAUDE_HOOK_SECRET_KEY)!;
      assert.ok(hookSecret);
      await proxy.setAwayMode(true);

      // 1. Open real HTTP/1.1 GET SSE stream to /api/v1/events
      const sseEvents: PodiumSettings[] = [];
      const openSseClient = () =>
        new Promise<{ close: () => void }>((resolve, reject) => {
          const req = http.request(
            {
              host: "127.0.0.1",
              port,
              path: "/api/v1/events",
              method: "GET",
              headers: {
                host: `127.0.0.1:${port}`,
                accept: "text/event-stream",
              },
            },
            (res) => {
              assert.strictEqual(res.statusCode, 200);
              let buf = "";
              let resolved = false;
              res.on("data", (chunk) => {
                buf += chunk.toString();
                const frames = buf.split("\n\n");
                buf = frames.pop() ?? "";
                for (const frame of frames) {
                  if (frame.includes("event: podium_state")) {
                    const dataLine = frame
                      .split("\n")
                      .find((l) => l.startsWith("data: "));
                    if (dataLine) {
                      sseEvents.push(
                        JSON.parse(
                          dataLine.slice("data: ".length),
                        ) as PodiumSettings,
                      );
                    }
                  }
                  if (!resolved && frame.includes(": connected")) {
                    resolved = true;
                    resolve({
                      close: () => {
                        req.destroy();
                      },
                    });
                  }
                }
              });
            },
          );
          req.on("error", (err) => {
            if ((err as NodeJS.ErrnoException).code !== "ECONNRESET") {
              reject(err);
            }
          });
          req.end();
        });

      const client1 = await openSseClient();
      // Confirm SSE stream stays open (does NOT prematurely close on incoming.close!)
      await new Promise((r) => setTimeout(r, 80));
      const snap1 = await proxy.getPodiumSettings();
      assert.strictEqual(snap1.activeClients, 1);
      assert.strictEqual(snap1.awayModeEffective, true);

      // Second client increments to 2 and broadcasts monotonic version
      const client2 = await openSseClient();
      await waitFor(() => sseEvents.find((e) => e.activeClients === 2));

      // Close client2 -> real TCP close decrements activeClients back to 1
      client2.close();
      await waitFor(() => {
        const last = sseEvents.at(-1);
        return last && last.activeClients === 1 ? last : false;
      });

      // Verify monotonic versions across broadcasts
      for (let i = 1; i < sseEvents.length; i++) {
        assert.strictEqual(
          sseEvents[i].serverInstanceId,
          sseEvents[0].serverInstanceId,
        );
        assert.ok(sseEvents[i].version >= sseEvents[i - 1].version);
      }

      // 2. Chunked body exceeding 512 KiB -> 413
      const chunked413 = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port,
            path: CLAUDE_PERMISSION_HOOK_PATH,
            method: "POST",
            headers: {
              host: `127.0.0.1:${port}`,
              "transfer-encoding": "chunked",
              "content-type": "application/json",
              [CLAUDE_HOOK_SECRET_HEADER]: hookSecret,
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.write(Buffer.alloc(300 * 1024, "a"));
        req.write(Buffer.alloc(300 * 1024, "b"));
        req.end();
      });
      assert.strictEqual(chunked413, 413);

      // 3. Live hook round-trip: POST hook -> Podium approves -> hook receives decision JSON
      const sid = "sess-live-http-1";
      const hookPromise = sendRawHttpPost(
        port,
        CLAUDE_PERMISSION_HOOK_PATH,
        {
          host: `127.0.0.1:${port}`,
          "content-type": "application/json",
          [CLAUDE_HOOK_SECRET_HEADER]: hookSecret,
          [CLAUDE_HOOK_MANAGED_HEADER]: "",
        },
        JSON.stringify({
          session_id: sid,
          cwd: workspaceDir,
          hook_event_name: "PermissionRequest",
          tool_name: "Bash",
          tool_input: { command: "echo live-ok" },
        }),
      );

      let pendingReqId = "";
      await waitFor(() => {
        const hub = (
          proxy as unknown as {
            sessionHub: {
              getPendingInteractions: (
                id: string,
              ) => Array<{ requestId: string }>;
            };
          }
        ).sessionHub;
        const list = hub.getPendingInteractions(`claude:${sid}`);
        if (list.length > 0) {
          pendingReqId = list[0].requestId;
          return true;
        }
        return false;
      });

      const replyRes = await sendRawHttpPost(
        port,
        `/api/v1/sessions/${encodeURIComponent(`claude:${sid}`)}/interactions/${encodeURIComponent(pendingReqId)}`,
        {
          host: `127.0.0.1:${port}`,
          "content-type": "application/json",
        },
        JSON.stringify({ kind: "approval", decision: "accept" }),
      );
      assert.strictEqual(replyRes.status, 200);

      const hookOutcome = await hookPromise;
      assert.strictEqual(hookOutcome.status, 200);
      assert.deepStrictEqual(JSON.parse(hookOutcome.body), {
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: { behavior: "allow" },
        },
      });

      // 4. Restart while a client is connected AND a hook is held:
      // held hook immediately gets 200 {}, server cleanly rebinds port, awayMode persists,
      // and no stale disconnect grace timer fires!
      const sidRestart = "sess-live-restart-1";
      const heldBeforeRestart = sendRawHttpPost(
        port,
        CLAUDE_PERMISSION_HOOK_PATH,
        {
          host: `127.0.0.1:${port}`,
          "content-type": "application/json",
          [CLAUDE_HOOK_SECRET_HEADER]: hookSecret,
        },
        JSON.stringify({
          session_id: sidRestart,
          cwd: workspaceDir,
          hook_event_name: "PermissionRequest",
          tool_name: "Bash",
          tool_input: { command: "echo restart" },
        }),
      );
      await waitFor(() => {
        const hub = (
          proxy as unknown as {
            sessionHub: {
              getPendingInteractions: (
                id: string,
              ) => Array<{ requestId: string }>;
            };
          }
        ).sessionHub;
        return hub.getPendingInteractions(`claude:${sidRestart}`).length > 0;
      });

      const restarted = await proxy.restart();
      assert.strictEqual(restarted.started, true);
      client1.close();

      const restartHookResult = await heldBeforeRestart;
      assert.strictEqual(restartHookResult.status, 200);
      assert.deepStrictEqual(JSON.parse(restartHookResult.body), {});

      const afterRestartSettings = await proxy.getPodiumSettings();
      assert.strictEqual(afterRestartSettings.awayMode, true);
      assert.strictEqual(afterRestartSettings.activeClients, 0);
      assert.strictEqual(
        (proxy as unknown as { disconnectGraceTimer?: NodeJS.Timeout })
          .disconnectGraceTimer,
        undefined,
      );

      // 5. Cross-window secret deletion via secrets.onDidChange expires held prompts & rejects old secret with 401
      const clientAfter = await openSseClient();
      const sidRevoke = "sess-live-revoke-1";
      const heldBeforeRevoke = sendRawHttpPost(
        port,
        CLAUDE_PERMISSION_HOOK_PATH,
        {
          host: `127.0.0.1:${port}`,
          "content-type": "application/json",
          [CLAUDE_HOOK_SECRET_HEADER]: hookSecret,
        },
        JSON.stringify({
          session_id: sidRevoke,
          cwd: workspaceDir,
          hook_event_name: "PermissionRequest",
          tool_name: "Bash",
          tool_input: { command: "echo revoke" },
        }),
      );
      await waitFor(() => {
        const hub = (
          proxy as unknown as {
            sessionHub: {
              getPendingInteractions: (
                id: string,
              ) => Array<{ requestId: string }>;
            };
          }
        ).sessionHub;
        return hub.getPendingInteractions(`claude:${sidRevoke}`).length > 0;
      });

      // Another window deletes the secret from SecretStorage
      await mock.context.secrets.delete(CLAUDE_HOOK_SECRET_KEY);
      const revokeOutcome = await heldBeforeRevoke;
      assert.strictEqual(revokeOutcome.status, 200);
      assert.deepStrictEqual(JSON.parse(revokeOutcome.body), {});

      const postRevoke = await sendRawHttpPost(
        port,
        CLAUDE_PERMISSION_HOOK_PATH,
        {
          host: `127.0.0.1:${port}`,
          "content-type": "application/json",
          [CLAUDE_HOOK_SECRET_HEADER]: hookSecret,
        },
        JSON.stringify({
          session_id: sidRevoke,
          cwd: workspaceDir,
          hook_event_name: "PermissionRequest",
          tool_name: "Bash",
          tool_input: { command: "echo after" },
        }),
      );
      assert.strictEqual(postRevoke.status, 401);

      // 6. Disconnect grace period: brief reconnect preserves held hook,
      // full grace expiry (>80ms) releases it with 200 {}.
      const reinstalled = await proxy.installClaudeHook();
      assert.strictEqual(reinstalled.claudeHook.installed, true);
      const freshSecret = mock.secretStore.get(CLAUDE_HOOK_SECRET_KEY)!;
      await proxy.setAwayMode(true);

      const sidGrace = "sess-live-grace-1";
      const heldGrace = sendRawHttpPost(
        port,
        CLAUDE_PERMISSION_HOOK_PATH,
        {
          host: `127.0.0.1:${port}`,
          "content-type": "application/json",
          [CLAUDE_HOOK_SECRET_HEADER]: freshSecret,
        },
        JSON.stringify({
          session_id: sidGrace,
          cwd: workspaceDir,
          hook_event_name: "PermissionRequest",
          tool_name: "Bash",
          tool_input: { command: "echo grace" },
        }),
      );
      await waitFor(() => {
        const hub = (
          proxy as unknown as {
            sessionHub: {
              getPendingInteractions: (
                id: string,
              ) => Array<{ requestId: string }>;
            };
          }
        ).sessionHub;
        return hub.getPendingInteractions(`claude:${sidGrace}`).length > 0;
      });

      // Disconnect last client briefly and reconnect before 80ms -> hook survives!
      clientAfter.close();
      await waitFor(
        async () => (await proxy.getPodiumSettings()).activeClients === 0,
      );
      const clientReconnect = await openSseClient();
      await new Promise((r) => setTimeout(r, 110));
      const stillPending = (
        proxy as unknown as {
          sessionHub: {
            getPendingInteractions: (
              id: string,
            ) => Array<{ requestId: string }>;
          };
        }
      ).sessionHub.getPendingInteractions(`claude:${sidGrace}`);
      assert.strictEqual(stillPending.length, 1);

      // Now disconnect permanently -> after 80ms grace, held hook settles with 200 {}
      clientReconnect.close();
      const graceResult = await heldGrace;
      assert.strictEqual(graceResult.status, 200);
      assert.deepStrictEqual(JSON.parse(graceResult.body), {});
    } finally {
      secretWatch.dispose();
      await proxy.stop();
      mock.dispose();
    }
  });

  test("SecretStorage edge cases: no-op refresh does not drop held hook, uninstall delete failure still broadcasts state, and install rolls back secret on settings write failure", async () => {
    const mock = createMockContext();
    const proxy = new ProxyServer(38922, mock.context, {
      getClaudeHome: () => claudeHome,
    });
    const secretWatch = proxy.watchApiKeySecrets();
    const hub = (
      proxy as unknown as {
        sessionHub: {
          subscribeGlobal: (cb: () => void) => () => void;
          subscribePodiumState: (cb: (s: PodiumSettings) => void) => () => void;
          getPendingInteractions: (id: string) => Array<{ requestId: string }>;
          respondInteraction: (
            sessionId: string,
            requestId: string,
            reply: { kind: "approval"; decision: "accept" },
          ) => Promise<void>;
        };
      }
    ).sessionHub;

    try {
      const offGlobal = hub.subscribeGlobal(() => undefined);
      const broadcasts: PodiumSettings[] = [];
      const offState = hub.subscribePodiumState((s) => broadcasts.push(s));

      // 1. Install hook & arm Away Mode
      const installed = await proxy.installClaudeHook();
      assert.strictEqual(installed.claudeHook.state, "installed");
      const secret = mock.secretStore.get(CLAUDE_HOOK_SECRET_KEY)!;
      await proxy.setAwayMode(true);

      // 2. Admit a hook concurrently, then fire a no-op refreshClaudeHookSecret
      // (simulating delayed SecretStorage onDidChange self-echo with unchanged value).
      // The held hook MUST NOT be dropped and generation must not change.
      const sid = "sess-noop-refresh";
      const app = getApp(proxy);
      const hookPromise = app.fetch(
        new Request(`http://127.0.0.1:38922${CLAUDE_PERMISSION_HOOK_PATH}`, {
          method: "POST",
          headers: {
            host: "127.0.0.1:38922",
            "content-type": "application/json",
            [CLAUDE_HOOK_SECRET_HEADER]: secret,
          },
          body: JSON.stringify({
            session_id: sid,
            cwd: workspaceDir,
            hook_event_name: "PermissionRequest",
            tool_name: "Bash",
            tool_input: { command: "echo stay" },
          }),
        }),
        { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
      );

      const pending = await waitFor(
        () => hub.getPendingInteractions(`claude:${sid}`)[0],
      );
      await proxy.refreshClaudeHookSecret();
      assert.strictEqual(hub.getPendingInteractions(`claude:${sid}`).length, 1);

      // Approve to settle cleanly
      await hub.respondInteraction(`claude:${sid}`, pending.requestId, {
        kind: "approval",
        decision: "accept",
      });
      const hookBody = (await (await hookPromise).json()) as {
        hookSpecificOutput?: { decision?: { behavior?: string } };
      };
      assert.strictEqual(
        hookBody.hookSpecificOutput?.decision?.behavior,
        "allow",
      );

      // 2b. Turning Away Mode OFF releases pending hooks synchronously BEFORE
      // globalState.update resolves (and even if globalState.update rejects).
      const sidSyncOff = "sess-sync-away-off";
      const heldSyncOff = app.fetch(
        new Request(`http://127.0.0.1:38922${CLAUDE_PERMISSION_HOOK_PATH}`, {
          method: "POST",
          headers: {
            host: "127.0.0.1:38922",
            "content-type": "application/json",
            [CLAUDE_HOOK_SECRET_HEADER]: secret,
          },
          body: JSON.stringify({
            session_id: sidSyncOff,
            cwd: workspaceDir,
            hook_event_name: "PermissionRequest",
            tool_name: "Bash",
            tool_input: { command: "echo sync-off" },
          }),
        }),
        { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
      );
      await waitFor(
        () => hub.getPendingInteractions(`claude:${sidSyncOff}`)[0],
      );
      const origGlobalUpdate = mock.context.globalState.update;
      let releaseGlobalUpdate!: () => void;
      mock.context.globalState.update = () =>
        new Promise<void>((resolve) => {
          releaseGlobalUpdate = resolve;
        });
      const toggleOffPromise = proxy.setAwayMode(false);
      // Pending hook MUST already be released BEFORE globalState.update completes!
      assert.strictEqual(
        hub.getPendingInteractions(`claude:${sidSyncOff}`).length,
        0,
      );
      assert.deepStrictEqual(await (await heldSyncOff).json(), {});
      releaseGlobalUpdate();
      await toggleOffPromise;
      mock.context.globalState.update = origGlobalUpdate;
      await proxy.setAwayMode(true);

      // 3. Uninstall when SecretStorage.delete throws: settings.json is cleaned,
      // error is surfaced, AND podium_state broadcast still fires with awayMode=false!
      const origDelete = mock.context.secrets.delete;
      mock.context.secrets.delete = async () => {
        throw new Error("keychain delete failed");
      };
      const countBeforeUninstall = broadcasts.length;
      await assert.rejects(() => proxy.uninstallClaudeHook());
      const afterFailBroadcast = await waitFor(() =>
        broadcasts
          .slice(countBeforeUninstall)
          .find(
            (b) =>
              b.awayMode === false && b.claudeHook.state === "not_installed",
          ),
      );
      assert.strictEqual(afterFailBroadcast.awayMode, false);
      assert.strictEqual(afterFailBroadcast.claudeHook.state, "not_installed");
      mock.context.secrets.delete = origDelete;
      await mock.context.secrets.delete(CLAUDE_HOOK_SECRET_KEY);

      // 3b. Uninstall when globalState.update throws STILL deletes the secret
      // from SecretStorage so a restart cannot restore the revoked secret!
      await proxy.installClaudeHook();
      assert.strictEqual(mock.secretStore.has(CLAUDE_HOOK_SECRET_KEY), true);
      const origUpdateFail = mock.context.globalState.update;
      mock.context.globalState.update = async () => {
        throw new Error("globalState persist failed");
      };
      await assert.rejects(() => proxy.uninstallClaudeHook());
      assert.strictEqual(mock.secretStore.has(CLAUDE_HOOK_SECRET_KEY), false);
      mock.context.globalState.update = origUpdateFail;

      // 4. Install failure while writing settings.json rolls back SecretStorage
      // instead of leaving an orphaned secret behind.
      if (process.platform !== "win32") {
        const readOnlyHome = path.join(tmpDir, "ro-claude-home");
        await fs.mkdir(readOnlyHome, { recursive: true });
        await fs.writeFile(
          path.join(readOnlyHome, "settings.json"),
          "{}",
          "utf8",
        );
        const mockRo = createMockContext();
        const proxyRo = new ProxyServer(38923, mockRo.context, {
          getClaudeHome: () => readOnlyHome,
        });
        try {
          // Make settings.json read-only AND dir read-only after lock? Easier: replace
          // settings.json with a symlink between inspect and write isn't deterministic;
          // instead make settings.json a non-writable directory? inspect catches non-file.
          // Make the directory read-only so lock acquisition fails before store, OR
          // test rollback directly via chmod after storing. Here verify clean failure
          // when SecretStorage.store succeeds and settings.json write fails by turning
          // settings.json into a symlink inside secrets.store.
          const origStore = mockRo.context.secrets.store;
          const target = path.join(tmpDir, "symlink-target.json");
          await fs.writeFile(target, "{}", "utf8");
          mockRo.context.secrets.store = async (key, value) => {
            await origStore(key, value);
            await fs.unlink(path.join(readOnlyHome, "settings.json"));
            await fs.symlink(target, path.join(readOnlyHome, "settings.json"));
          };
          await assert.rejects(() => proxyRo.installClaudeHook());
          // Secret must be rolled back (unset)
          assert.strictEqual(
            mockRo.secretStore.has(CLAUDE_HOOK_SECRET_KEY),
            false,
          );
          assert.strictEqual(
            proxyRo.getClaudeHookSecretState().status,
            "unset",
          );
        } finally {
          await proxyRo.stop();
          mockRo.dispose();
        }
      }

      offState();
      offGlobal();
    } finally {
      secretWatch.dispose();
      await proxy.stop();
      mock.dispose();
    }
  });
});
