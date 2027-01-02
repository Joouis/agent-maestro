import { OpenAPIHono } from "@hono/zod-openapi";
import * as assert from "assert";
import { createECDH, randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";

import type { AgentDriver } from "../../agents/driver";
import { SessionHub } from "../../agents/sessionHub";
import type { AgentId, SessionDelta, UnifiedSession } from "../../agents/types";
import { ProxyServer } from "../../server/ProxyServer";
import type { EndpointManager } from "../../server/endpoints/endpointManager";
import type { ApiKeys } from "../../server/middleware/authMiddleware";
import {
  NotificationManager,
  NotificationOperationError,
  type PodiumPushPayload,
  isBackgroundDeliveryEligible,
  isSafePodiumSessionId,
} from "../../server/notifications/notificationManager";
import {
  PushTransportError,
  type WebPushHttpRequest,
  type WebPushHttpResponse,
} from "../../server/notifications/pushTransport";
import { decryptWebPushPayload } from "./webPushCrypto.test";

interface MockSecretStorage {
  secrets: vscode.SecretStorage;
  map: Map<string, string>;
  getCalls: string[];
  storeCalls: string[];
  deleteCalls: string[];
  failGetKeys: Set<string>;
  failStoreKeys: Set<string>;
}

function createMockSecretStorage(): MockSecretStorage {
  const map = new Map<string, string>();
  const getCalls: string[] = [];
  const storeCalls: string[] = [];
  const deleteCalls: string[] = [];
  const failGetKeys = new Set<string>();
  const failStoreKeys = new Set<string>();
  const listeners = new Set<(e: vscode.SecretStorageChangeEvent) => void>();

  const secrets: vscode.SecretStorage = {
    async get(key: string) {
      getCalls.push(key);
      if (failGetKeys.has(key) || failGetKeys.has("*")) {
        throw new Error("Keychain locked");
      }
      return map.get(key);
    },
    async store(key: string, value: string) {
      storeCalls.push(key);
      if (failStoreKeys.has(key) || failStoreKeys.has("*")) {
        throw new Error("Keychain write failed");
      }
      map.set(key, value);
      for (const listener of listeners) {
        listener({ key });
      }
    },
    async delete(key: string) {
      deleteCalls.push(key);
      map.delete(key);
      for (const listener of listeners) {
        listener({ key });
      }
    },
    async keys() {
      return Array.from(map.keys());
    },
    onDidChange(listener: (e: vscode.SecretStorageChangeEvent) => void) {
      listeners.add(listener);
      return {
        dispose: () => {
          listeners.delete(listener);
        },
      };
    },
  };

  return {
    secrets,
    map,
    getCalls,
    storeCalls,
    deleteCalls,
    failGetKeys,
    failStoreKeys,
  };
}

function createMockContext(
  storageDir: string,
  mockSecrets: MockSecretStorage,
): vscode.ExtensionContext {
  const globalStore = new Map<string, unknown>();
  return {
    extensionPath: process.cwd(),
    globalStorageUri: vscode.Uri.file(storageDir),
    secrets: mockSecrets.secrets,
    globalState: {
      keys: () => Array.from(globalStore.keys()),
      get: <T>(key: string, defaultValue?: T) =>
        (globalStore.has(key) ? globalStore.get(key) : defaultValue) as T,
      update: async (key: string, value: unknown) => {
        if (value === undefined) {
          globalStore.delete(key);
        } else {
          globalStore.set(key, value);
        }
      },
      setKeysForSync: () => undefined,
    },
  } as unknown as vscode.ExtensionContext;
}

function createClientKeys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const privateKey = ecdh.getPrivateKey();
  const publicKey = ecdh.getPublicKey(undefined, "uncompressed");
  const auth = randomBytes(16);
  return {
    privateKey,
    publicKey,
    auth,
    p256dh: publicKey.toString("base64url"),
    authB64: auth.toString("base64url"),
  };
}

function makeSession(overrides: Partial<UnifiedSession> = {}): UnifiedSession {
  const agentId: AgentId = overrides.agentId ?? "codex";
  const nativeId = overrides.nativeId ?? "sess-1";
  return {
    id: overrides.id ?? `${agentId}:${nativeId}`,
    agentId,
    nativeId,
    title: overrides.title ?? "SUPER SECRET REPO /etc/passwd",
    cwd: overrides.cwd ?? "/secret/workspace/path",
    source: overrides.source ?? "cli",
    controlMode: "managed",
    status: overrides.status ?? "running",
    capabilities: {
      discoverSessions: true,
      liveTail: true,
      sendMessage: true,
      steerTurn: false,
      approveInteraction: true,
      interruptTurn: true,
      forkSession: false,
      renameSession: true,
      configureSession: false,
      createSession: true,
    },
    createdAt: "2026-12-12T00:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-12T00:01:00.000Z",
    ...(overrides.lineage ? { lineage: overrides.lineage } : {}),
    ...(overrides.pendingInteractions
      ? { pendingInteractions: overrides.pendingInteractions }
      : {}),
    ...(overrides.lastError ? { lastError: overrides.lastError } : {}),
    ...(overrides.endpointId ? { endpointId: overrides.endpointId } : {}),
    ...(overrides.endpointName ? { endpointName: overrides.endpointName } : {}),
  };
}

function createControllableHub(initialSessions: UnifiedSession[] = []) {
  let sessions = [...initialSessions];
  let emitSessionCb: ((delta: SessionDelta) => void) | undefined;
  let watchCount = 0;

  const driver: AgentDriver = {
    id: "codex",
    async probe() {
      return {
        id: "codex",
        displayName: "Codex",
        installed: true,
        storageReadable: true,
        sessionCount: sessions.length,
        capabilities: makeSession().capabilities,
        warnings: [],
      };
    },
    async listSessions() {
      return [...sessions];
    },
    async getSession(nativeId) {
      return sessions.find((s) => s.nativeId === nativeId);
    },
    async getEvents() {
      return [];
    },
    startWatching(onSession) {
      watchCount++;
      emitSessionCb = onSession;
    },
    stopWatching() {
      emitSessionCb = undefined;
    },
  };

  const hub = new SessionHub([driver], { idleGraceMs: 0 });
  return {
    hub,
    getWatchCount: () => watchCount,
    emitDelta(delta: SessionDelta) {
      if (delta.type === "session_upsert" && delta.session) {
        sessions = [
          ...sessions.filter((s) => s.id !== delta.session!.id),
          delta.session,
        ];
      } else if (delta.type === "session_removed") {
        sessions = sessions.filter((s) => s.id !== delta.sessionId);
      }
      emitSessionCb?.(delta);
    },
  };
}

function createFakeEndpointManager() {
  const listeners = new Set<(event: unknown) => void>();
  let bgClients = 0;

  const fake = {
    subscribeFederatedEvents(listener: (event: unknown) => void) {
      bgClients++;
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        bgClients = Math.max(0, bgClients - 1);
      };
    },
  };

  return {
    manager: fake as unknown as EndpointManager,
    getBgClients: () => bgClients,
    emit(event: unknown) {
      for (const listener of listeners) {
        listener(event);
      }
    },
  };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

suite("NotificationManager & Podium Notifications API", () => {
  let tmpDir: string;

  setup(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-notif-test-"));
  });

  teardown(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test("enforces zero-idle invariant: 0 subscriptions => 0 SecretStorage calls, 0 watchers, 0 background clients", async () => {
    const secrets = createMockSecretStorage();
    const ctx = createMockContext(tmpDir, secrets);
    const { hub, getWatchCount } = createControllableHub();
    const ep = createFakeEndpointManager();
    const keys: ApiKeys = {
      admin: { status: "set", value: "admin-secret-0123456789" },
      llm: { status: "unset" },
    };

    const mgr = new NotificationManager({
      context: ctx,
      port: 34001,
      storageDir: tmpDir,
      endpointManager: ep.manager,
      getApiKeys: () => keys,
      sendPushFn: async () => ({ status: 201, headers: {} }),
    });

    await mgr.start(hub);
    // Pure startup with 0 subscriptions MUST touch ZERO SecretStorage keys & attach ZERO watchers
    assert.strictEqual(secrets.getCalls.length, 0);
    assert.strictEqual(secrets.storeCalls.length, 0);
    assert.strictEqual(getWatchCount(), 0);
    assert.strictEqual(ep.getBgClients(), 0);
    assert.strictEqual(hub.interactiveGlobalClientCount, 0);
    assert.strictEqual(mgr.hasActiveApprovalPushSubscriber(), false);

    // Explicit GET /config (when user opens Notifications modal) checks for existing VAPID
    // without creating one and leaves storeCalls at 0.
    const cfg = await mgr.getConfig();
    assert.strictEqual(cfg.subscriptions.length, 0);
    assert.strictEqual(cfg.vapidPublicKey, null);
    assert.strictEqual(secrets.storeCalls.length, 0);

    mgr.stop();
  });

  test("isolates per-port disk files and port-scoped VAPID keys across concurrent ports", async () => {
    const secrets = createMockSecretStorage();
    const ctx = createMockContext(tmpDir, secrets);
    const hubA = createControllableHub();
    const hubB = createControllableHub();
    const epA = createFakeEndpointManager();
    const epB = createFakeEndpointManager();
    const keys: ApiKeys = {
      admin: { status: "set", value: "admin-secret-0123456789" },
      llm: { status: "unset" },
    };

    const mgrA = new NotificationManager({
      context: ctx,
      port: 23333,
      storageDir: tmpDir,
      endpointManager: epA.manager,
      getApiKeys: () => keys,
      sendPushFn: async () => ({ status: 201, headers: {} }),
    });
    const mgrB = new NotificationManager({
      context: ctx,
      port: 33333,
      storageDir: tmpDir,
      endpointManager: epB.manager,
      getApiKeys: () => keys,
      sendPushFn: async () => ({ status: 201, headers: {} }),
    });

    await mgrA.start(hubA.hub);
    await mgrB.start(hubB.hub);

    const { vapidPublicKey: vapidA } = await mgrA.ensurePublicVapidKey();
    const { vapidPublicKey: vapidB } = await mgrB.ensurePublicVapidKey();
    assert.notStrictEqual(vapidA, vapidB);

    const clientA = createClientKeys();
    const clientB = createClientKeys();
    await mgrA.upsertSubscription(
      {
        endpoint: "https://fcm.googleapis.com/fcm/send/port-a",
        keys: { p256dh: clientA.p256dh, auth: clientA.authB64 },
        label: "Phone A",
      },
      mgrA.authGeneration,
    );
    await mgrB.upsertSubscription(
      {
        endpoint: "https://fcm.googleapis.com/fcm/send/port-b",
        keys: { p256dh: clientB.p256dh, auth: clientB.authB64 },
        label: "Phone B",
      },
      mgrB.authGeneration,
    );

    const files = (await fs.readdir(tmpDir)).sort();
    assert.ok(files.includes("podium-push-subs-23333.json"));
    assert.ok(files.includes("podium-push-subs-33333.json"));

    const cfgA = await mgrA.getConfig();
    const cfgB = await mgrB.getConfig();
    assert.strictEqual(cfgA.subscriptions.length, 1);
    assert.strictEqual(cfgA.subscriptions[0].label, "Phone A");
    assert.strictEqual(cfgB.subscriptions.length, 1);
    assert.strictEqual(cfgB.subscriptions[0].label, "Phone B");

    // Verify plaintext file contains ZERO raw endpoints, keys, or Admin API key hashes
    const rawFile = await fs.readFile(
      path.join(tmpDir, "podium-push-subs-23333.json"),
      "utf8",
    );
    assert.ok(!rawFile.includes("port-a"));
    assert.ok(!rawFile.includes(clientA.p256dh));
    assert.ok(!rawFile.includes(clientA.authB64));
    assert.ok(!rawFile.includes("admin-secret-0123456789"));

    mgrA.stop();
    mgrB.stop();
  });

  test("rejects enrolling server's own VAPID public key even on very first enrollment", async () => {
    const secrets = createMockSecretStorage();
    const ctx = createMockContext(tmpDir, secrets);
    const { hub } = createControllableHub();
    const ep = createFakeEndpointManager();
    const keys: ApiKeys = {
      admin: { status: "set", value: "admin-secret-0123456789" },
      llm: { status: "unset" },
    };
    const mgr = new NotificationManager({
      context: ctx,
      port: 34002,
      storageDir: tmpDir,
      endpointManager: ep.manager,
      getApiKeys: () => keys,
      sendPushFn: async () => ({ status: 201, headers: {} }),
    });
    await mgr.start(hub);
    const { vapidPublicKey: vapidKey } = await mgr.ensurePublicVapidKey();

    // Simulate a fresh manager that hasn't cached VAPID in memory yet
    mgr.stop();
    const mgr2 = new NotificationManager({
      context: ctx,
      port: 34002,
      storageDir: tmpDir,
      endpointManager: ep.manager,
      getApiKeys: () => keys,
      sendPushFn: async () => ({ status: 201, headers: {} }),
    });
    await mgr2.start(hub);

    await assert.rejects(
      () =>
        mgr2.upsertSubscription(
          {
            endpoint: "https://fcm.googleapis.com/fcm/send/self-key",
            keys: {
              p256dh: vapidKey,
              auth: randomBytes(16).toString("base64url"),
            },
          },
          mgr2.authGeneration,
        ),
      (err: unknown) =>
        err instanceof NotificationOperationError &&
        err.status === 400 &&
        err.code === "invalid_push_keys",
    );
    mgr2.stop();
  });

  test("returns 503 notifications_secret_locked when SecretStorage throws on read", async () => {
    const secrets = createMockSecretStorage();
    secrets.failGetKeys.add("*");
    const ctx = createMockContext(tmpDir, secrets);
    const { hub } = createControllableHub();
    const ep = createFakeEndpointManager();
    const keys: ApiKeys = {
      admin: { status: "set", value: "admin-secret-0123456789" },
      llm: { status: "unset" },
    };
    const mgr = new NotificationManager({
      context: ctx,
      port: 34003,
      storageDir: tmpDir,
      endpointManager: ep.manager,
      getApiKeys: () => keys,
    });
    await mgr.start(hub);

    await assert.rejects(
      () => mgr.ensurePublicVapidKey(),
      (err: unknown) =>
        err instanceof NotificationOperationError &&
        err.status === 503 &&
        err.code === "notifications_secret_locked",
    );
    mgr.stop();
  });

  test("enforces non-repeating keyed authRevisionId across rotation and unset->set->unset", async () => {
    const secrets = createMockSecretStorage();
    const ctx = createMockContext(tmpDir, secrets);
    const { hub, emitDelta } = createControllableHub();
    const ep = createFakeEndpointManager();
    let keys: ApiKeys = {
      admin: { status: "unset" },
      llm: { status: "unset" },
    };
    const sent: WebPushHttpRequest[] = [];
    const mgr = new NotificationManager({
      context: ctx,
      port: 34004,
      storageDir: tmpDir,
      endpointManager: ep.manager,
      getApiKeys: () => keys,
      sendPushFn: async (req) => {
        sent.push(req);
        return { status: 201, headers: {} };
      },
    });
    await mgr.start(hub);

    const client = createClientKeys();
    const { subscription } = await mgr.upsertSubscription(
      {
        endpoint: "https://fcm.googleapis.com/fcm/send/auth-rev",
        keys: { p256dh: client.p256dh, auth: client.authB64 },
      },
      mgr.authGeneration,
    );
    assert.strictEqual(subscription.reauthRequired, false);

    // Reload with SAME unset state -> still matched (NOT reauthRequired)
    mgr.stop();
    await mgr.start(hub);
    let cfg = await mgr.getConfig();
    assert.strictEqual(cfg.subscriptions[0].reauthRequired, false);

    // unset -> set(K1): must mark reauthRequired: true and detach watchers
    keys = {
      admin: { status: "set", value: "admin-key-K1-0123456789" },
      llm: { status: "unset" },
    };
    mgr.onApiKeysChanged();
    await waitFor(() => !mgr.hasActiveApprovalPushSubscriber());
    cfg = await mgr.getConfig();
    assert.strictEqual(cfg.subscriptions[0].reauthRequired, true);
    assert.strictEqual(ep.getBgClients(), 0);

    // set(K1) -> unset: because authRevisionId is non-repeating, old unset sub MUST STAY reauthRequired: true!
    keys = {
      admin: { status: "unset" },
      llm: { status: "unset" },
    };
    mgr.onApiKeysChanged();
    cfg = await mgr.getConfig();
    assert.strictEqual(cfg.subscriptions[0].reauthRequired, true);
    assert.strictEqual(ep.getBgClients(), 0);

    // Triggering session event must send ZERO pushes while reauthRequired
    emitDelta({
      type: "session_upsert",
      sessionId: "codex:s1",
      session: makeSession({
        status: "waiting_approval",
        pendingInteractions: [
          {
            requestId: "r1",
            sessionId: "codex:s1",
            ts: "2026-12-12T00:02:00.000Z",
            kind: "command_approval",
            title: "Run rm -rf",
          },
        ],
      }),
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.strictEqual(sent.length, 0);

    // Verify authGeneration guard rejects enrollment if auth rotated mid-flight
    const staleGen = mgr.authGeneration;
    mgr.onApiKeysChanged();
    await assert.rejects(
      () =>
        mgr.upsertSubscription(
          {
            endpoint: "https://fcm.googleapis.com/fcm/send/mid-rot",
            keys: { p256dh: client.p256dh, auth: client.authB64 },
          },
          staleGen,
        ),
      (err: unknown) =>
        err instanceof NotificationOperationError &&
        err.status === 409 &&
        err.code === "auth_state_changed",
    );

    mgr.stop();
  });

  test("delivers redacted RFC 8291 payloads for approval, question, error, removed, turnComplete, and remote sessions", async () => {
    const secrets = createMockSecretStorage();
    const ctx = createMockContext(tmpDir, secrets);
    const { hub, emitDelta } = createControllableHub();
    const ep = createFakeEndpointManager();
    const keys: ApiKeys = {
      admin: { status: "set", value: "admin-secret-0123456789" },
      llm: { status: "unset" },
    };

    const delivered: Array<{
      req: WebPushHttpRequest;
      payload: PodiumPushPayload;
    }> = [];
    const client = createClientKeys();

    const mgr = new NotificationManager({
      context: ctx,
      port: 34005,
      storageDir: tmpDir,
      endpointManager: ep.manager,
      getApiKeys: () => keys,
      sendPushFn: async (req) => {
        const plain = decryptWebPushPayload(
          req.body,
          client.privateKey,
          client.auth,
        );
        delivered.push({
          req,
          payload: JSON.parse(plain.toString("utf8")) as PodiumPushPayload,
        });
        return { status: 201, headers: {} };
      },
    });
    await mgr.start(hub);

    // Enroll with turnComplete enabled so we can verify all 4 event types
    const { subscription } = await mgr.upsertSubscription(
      {
        endpoint: "https://fcm.googleapis.com/fcm/send/trigger-test",
        keys: { p256dh: client.p256dh, auth: client.authB64 },
        preferences: {
          approval: true,
          error: true,
          turnComplete: true,
          muted: false,
        },
      },
      mgr.authGeneration,
    );

    // Wait for local watcher baseline sync to finish
    await waitFor(() => ep.getBgClients() === 1);
    await new Promise((r) => setTimeout(r, 30));

    // 1. Approval (with sensitive title/cwd/command that MUST NOT leak!)
    emitDelta({
      type: "session_upsert",
      sessionId: "codex:sess-1",
      session: makeSession({
        id: "codex:sess-1",
        nativeId: "sess-1",
        title: "TOP_SECRET_PROMPT_LEAK",
        cwd: "/home/secret/repo",
        status: "waiting_approval",
        pendingInteractions: [
          {
            requestId: "req-1",
            sessionId: "codex:sess-1",
            ts: "2026-12-12T00:02:00.000Z",
            kind: "command_approval",
            title: "sudo cat /etc/shadow",
          },
        ],
      }),
    });
    await waitFor(() => delivered.length >= 1);
    assert.strictEqual(delivered[0].payload.kind, "approval");
    assert.strictEqual(delivered[0].payload.title, "Codex · Approval needed");
    assert.strictEqual(delivered[0].payload.body, "Tap to review in Podium.");
    assert.strictEqual(delivered[0].payload.sessionId, "codex:sess-1");
    assert.strictEqual(
      delivered[0].payload.url,
      "/podium?session=codex%3Asess-1",
    );
    assert.strictEqual(delivered[0].req.headers.Urgency, "high");
    const serialized0 = JSON.stringify(delivered[0].payload);
    assert.ok(!serialized0.includes("TOP_SECRET_PROMPT_LEAK"));
    assert.ok(!serialized0.includes("/home/secret/repo"));
    assert.ok(!serialized0.includes("/etc/shadow"));

    // Duplicate same requestId MUST be deduplicated
    emitDelta({
      type: "session_upsert",
      sessionId: "codex:sess-1",
      session: makeSession({
        id: "codex:sess-1",
        nativeId: "sess-1",
        status: "waiting_approval",
        pendingInteractions: [
          {
            requestId: "req-1",
            sessionId: "codex:sess-1",
            ts: "2026-12-12T00:02:00.000Z",
            kind: "command_approval",
            title: "sudo cat /etc/shadow",
          },
        ],
      }),
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(delivered.length, 1);

    // 2. Question (user_input interaction kind maps to "question" even if status is waiting_approval)
    emitDelta({
      type: "session_upsert",
      sessionId: "codex:sess-1",
      session: makeSession({
        id: "codex:sess-1",
        nativeId: "sess-1",
        status: "waiting_approval",
        pendingInteractions: [
          {
            requestId: "req-2",
            sessionId: "codex:sess-1",
            ts: "2026-12-12T00:03:00.000Z",
            kind: "user_input",
            title: "Pick an option",
          },
        ],
      }),
    });
    await waitFor(() => delivered.length >= 2);
    assert.strictEqual(delivered[1].payload.kind, "question");
    assert.strictEqual(delivered[1].payload.title, "Codex · Input needed");

    // 3. Running -> idle triggers turn_complete
    emitDelta({
      type: "session_upsert",
      sessionId: "codex:sess-1",
      session: makeSession({
        id: "codex:sess-1",
        nativeId: "sess-1",
        status: "running",
      }),
    });
    emitDelta({
      type: "session_upsert",
      sessionId: "codex:sess-1",
      session: makeSession({
        id: "codex:sess-1",
        nativeId: "sess-1",
        status: "idle",
      }),
    });
    await waitFor(() => delivered.length >= 3);
    assert.strictEqual(delivered[2].payload.kind, "turn_complete");
    assert.strictEqual(delivered[2].payload.title, "Codex · Reply finished");
    assert.strictEqual(delivered[2].req.headers.Urgency, "normal");

    // 4. session_removed with reason -> error with generic /podium URL (no dead sessionId)
    emitDelta({
      type: "session_removed",
      sessionId: "codex:sess-1",
      reason: "Process crashed with SIGSEGV",
    });
    await waitFor(() => delivered.length >= 4);
    assert.strictEqual(delivered[3].payload.kind, "error");
    assert.strictEqual(delivered[3].payload.url, "/podium");
    assert.strictEqual(delivered[3].payload.sessionId, undefined);
    assert.ok(!JSON.stringify(delivered[3].payload).includes("SIGSEGV"));

    // 5. Remote endpoint aggregation via EndpointManager events (with liveRequestKeys baseline)
    ep.emit({
      event: "endpoint_sessions_sync",
      data: {
        endpointId: "ep12345678",
        sessions: [
          makeSession({
            id: "ep:ep12345678:claude:remote-1",
            agentId: "claude",
            nativeId: "remote-1",
            endpointId: "ep12345678",
            endpointName: "MySecretLaptop",
            status: "waiting_approval",
            pendingInteractions: [
              {
                requestId: "r-old",
                sessionId: "ep:ep12345678:claude:remote-1",
                ts: "2026-12-12T00:00:00.000Z",
                kind: "command_approval",
                title: "old",
              },
            ],
          }),
        ],
        liveRequestKeys: [],
      },
    });
    // Baseline session with r-old must NOT fire
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(delivered.length, 4);

    ep.emit({
      event: "session_upsert",
      data: {
        type: "session_upsert",
        sessionId: "ep:ep12345678:claude:remote-1",
        session: makeSession({
          id: "ep:ep12345678:claude:remote-1",
          agentId: "claude",
          nativeId: "remote-1",
          endpointId: "ep12345678",
          endpointName: "MySecretLaptop",
          status: "waiting_approval",
          pendingInteractions: [
            {
              requestId: "r-old",
              sessionId: "ep:ep12345678:claude:remote-1",
              ts: "2026-12-12T00:00:00.000Z",
              kind: "command_approval",
              title: "old",
            },
            {
              requestId: "r-new",
              sessionId: "ep:ep12345678:claude:remote-1",
              ts: "2026-12-12T00:05:00.000Z",
              kind: "command_approval",
              title: "secret cmd",
            },
          ],
        }),
      },
    });
    await waitFor(() => delivered.length >= 5);
    assert.strictEqual(delivered[4].payload.kind, "approval");
    assert.strictEqual(
      delivered[4].payload.title,
      "Remote · Claude Code · Approval needed",
    );
    assert.strictEqual(delivered[4].payload.body, "Tap to review in Podium.");
    assert.strictEqual(
      delivered[4].payload.sessionId,
      "ep:ep12345678:claude:remote-1",
    );
    assert.ok(!JSON.stringify(delivered[4].payload).includes("MySecretLaptop"));

    // 6. Muting the only subscription tears down background watchers & Away Mode responder
    await mgr.updateSubscription(subscription.id, {
      preferences: { muted: true },
    });
    assert.strictEqual(ep.getBgClients(), 0);
    assert.strictEqual(mgr.hasActiveApprovalPushSubscriber(), false);

    mgr.stop();
  });

  test("deduplicates native waits by request across updates and keeps both kinds private on paired sessions", async () => {
    const { hub } = createControllableHub();
    const ep = createFakeEndpointManager();
    const client = createClientKeys();
    const received: PodiumPushPayload[] = [];
    const mgr = new NotificationManager({
      context: createMockContext(tmpDir, createMockSecretStorage()),
      port: 34042,
      storageDir: tmpDir,
      endpointManager: ep.manager,
      getApiKeys: () => ({
        admin: { status: "set", value: "admin-secret-0123456789" },
        llm: { status: "unset" },
      }),
      sendPushFn: async (req) => {
        received.push(
          JSON.parse(
            decryptWebPushPayload(
              req.body,
              client.privateKey,
              client.auth,
            ).toString("utf8"),
          ) as PodiumPushPayload,
        );
        return { status: 201, headers: {} };
      },
    });
    await mgr.start(hub);
    try {
      await mgr.upsertSubscription(
        {
          endpoint: "https://fcm.googleapis.com/fcm/send/native-waits",
          keys: { p256dh: client.p256dh, auth: client.authB64 },
        },
        mgr.authGeneration,
      );
      await waitFor(() => ep.getBgClients() === 1);
      const endpointId = "ep12345678";
      const sessions = (
        ["codex", "claude", "copilot", "antigravity"] as const
      ).map((agentId) => ({
        ...makeSession({
          id: `ep:${endpointId}:${agentId}:native`,
          agentId,
          nativeId: "native",
          endpointId,
          status: "waiting_question",
        }),
        observedRequestId: "secret-old",
      }));
      ep.emit({
        event: "endpoint_sessions_sync",
        data: { endpointId, sessions, liveRequestKeys: [] },
      });
      const update = (session: UnifiedSession) =>
        ep.emit({
          event: "session_upsert",
          data: { type: "session_upsert", sessionId: session.id, session },
        });
      for (const row of sessions) {
        update({ ...row, updatedAt: "2026-12-15T01:10:00.000Z" });
        const question = { ...row, observedRequestId: "secret-new" };
        update(question);
        update({ ...question, updatedAt: "2026-12-15T01:11:00.000Z" });
        const approval = {
          ...row,
          status: "waiting_approval" as const,
          pendingInteractions: [
            {
              sessionId: row.id,
              requestId: "secret-approval",
              kind: "command_approval" as const,
              title: "secret-command",
              ts: row.updatedAt,
            },
          ],
        };
        update(approval);
        update(approval);
      }
      await waitFor(() => received.length >= 8);
      await new Promise((r) => setTimeout(r, 40));
      assert.strictEqual(received.length, 8);
      for (const row of sessions) {
        assert.deepStrictEqual(
          received
            .filter((n) => n.sessionId === row.id)
            .map((n) => n.kind)
            .sort(),
          ["approval", "question"],
        );
      }
      const live = {
        ...sessions[0],
        id: "ep:live1234:codex:other",
        endpointId: "live1234",
        nativeId: "other",
        observedRequestId: "secret-synced",
      };
      ep.emit({
        event: "endpoint_sessions_sync",
        data: {
          endpointId: "live1234",
          sessions: [live],
          liveRequestKeys: [
            `${live.id}:observed:waiting_question:secret-synced`,
          ],
        },
      });
      await waitFor(() => received.length >= 9);
      assert.strictEqual(received[8].kind, "question");
      update({ ...live, updatedAt: "2026-12-15T01:12:00.000Z" });
      const permission = {
        ...sessions[2],
        observedRequestId: "secret-permission",
        status: "waiting_approval" as const,
      };
      update(permission);
      update({ ...permission, updatedAt: "2026-12-15T01:13:00.000Z" });
      await waitFor(() => received.length >= 10);
      await new Promise((r) => setTimeout(r, 35));
      assert.strictEqual(received.length, 10);
      assert.strictEqual(received[9].kind, "approval");
      assert.ok(!JSON.stringify(received).includes("secret"));

      // Sleep / wake cycle: unreachable (`tunnel_offline`) MUST preserve
      // `endpointSeeded` so waking laptops never re-push historical alerts,
      // while genuinely new requests arriving on wake DO push once.
      ep.emit({
        event: "endpoint_status",
        data: {
          endpointId,
          status: "unreachable",
          lastErrorCode: "tunnel_offline",
          lastError: "Machine may be offline",
        },
      });
      ep.emit({
        event: "endpoint_status",
        data: { endpointId, status: "connected" },
      });
      const wakeNewApprovalRow = {
        ...sessions[0],
        status: "waiting_approval" as const,
        updatedAt: "2026-12-15T02:00:00.000Z",
        pendingInteractions: [
          {
            sessionId: sessions[0].id,
            requestId: "secret-approval",
            kind: "command_approval" as const,
            title: "secret-command",
            ts: sessions[0].updatedAt,
          },
          {
            sessionId: sessions[0].id,
            requestId: "secret-approval-after-wake",
            kind: "command_approval" as const,
            title: "new-command-after-wake",
            ts: "2026-12-15T02:00:00.000Z",
          },
        ],
      };
      ep.emit({
        event: "endpoint_sessions_sync",
        data: {
          endpointId,
          sessions: [
            wakeNewApprovalRow,
            ...sessions.slice(1).map((row) => ({
              ...row,
              status: "waiting_approval" as const,
              pendingInteractions: [
                {
                  sessionId: row.id,
                  requestId: "secret-approval",
                  kind: "command_approval" as const,
                  title: "secret-command",
                  ts: row.updatedAt,
                },
              ],
            })),
          ],
          liveRequestKeys: [],
        },
      });
      await waitFor(() => received.length >= 11);
      await new Promise((r) => setTimeout(r, 40));
      assert.strictEqual(
        received.length,
        11,
        "waking from unreachable/tunnel_offline must push only the 1 genuinely new approval, never re-pushing historical remote alerts",
      );
      assert.strictEqual(received[10].kind, "approval");
      assert.strictEqual(received[10].sessionId, sessions[0].id);
    } finally {
      mgr.stop();
    }
  });

  test("handles 410 auto-prune, 403 vapid_mismatch, >=5 failures retirement, and late-response secretRef guard", async () => {
    const secrets = createMockSecretStorage();
    const ctx = createMockContext(tmpDir, secrets);
    const { hub } = createControllableHub();
    const ep = createFakeEndpointManager();
    const keys: ApiKeys = {
      admin: { status: "set", value: "admin-secret-0123456789" },
      llm: { status: "unset" },
    };

    let nextStatus = 201;
    let deferredSend: { resolve: (r: WebPushHttpResponse) => void } | undefined;
    let deferNext = false;

    const sendPushFn = async (): Promise<WebPushHttpResponse> => {
      if (deferNext) {
        deferNext = false;
        return await new Promise<WebPushHttpResponse>((resolve) => {
          deferredSend = { resolve };
        });
      }
      return { status: nextStatus, headers: {} };
    };

    const mgr = new NotificationManager({
      context: ctx,
      port: 34006,
      storageDir: tmpDir,
      endpointManager: ep.manager,
      getApiKeys: () => keys,
      sendPushFn,
    });
    await mgr.start(hub);

    const client1 = createClientKeys();
    const { subscription: sub1 } = await mgr.upsertSubscription(
      {
        endpoint: "https://fcm.googleapis.com/fcm/send/sub1",
        keys: { p256dh: client1.p256dh, auth: client1.authB64 },
      },
      mgr.authGeneration,
    );

    // 1. Late 410 from OLD secretRef MUST NOT delete a concurrently renewed subscription!
    deferNext = true;
    const testPromise = mgr.sendTestNotification(sub1.id);
    await waitFor(() => deferredSend !== undefined);

    const client1Renewed = createClientKeys();
    const renewed = await mgr.upsertSubscription(
      {
        endpoint: "https://fcm.googleapis.com/fcm/send/sub1-new",
        previousEndpoint: "https://fcm.googleapis.com/fcm/send/sub1",
        replaceOnly: true,
        keys: { p256dh: client1Renewed.p256dh, auth: client1Renewed.authB64 },
      },
      mgr.authGeneration,
    );
    assert.strictEqual(renewed.subscription.id, sub1.id);

    // Resolve the OLD request with 410 Gone
    deferredSend!.resolve({ status: 410, headers: {} });
    await testPromise;

    // Renewed subscription MUST STILL EXIST!
    let cfg = await mgr.getConfig();
    assert.strictEqual(cfg.subscriptions.length, 1);
    assert.strictEqual(cfg.subscriptions[0].id, sub1.id);
    assert.strictEqual(cfg.subscriptions[0].lastErrorCode, undefined);

    // 2. 403 marks vapid_mismatch (does NOT delete)
    nextStatus = 403;
    const r403 = await mgr.sendTestNotification(sub1.id);
    assert.strictEqual(r403.ok, false);
    if (!r403.ok) {
      assert.strictEqual(r403.code, "vapid_mismatch");
    }
    cfg = await mgr.getConfig();
    assert.strictEqual(cfg.subscriptions.length, 1);
    assert.strictEqual(cfg.subscriptions[0].lastErrorCode, "vapid_mismatch");

    // 3. 5 consecutive failures retire the subscription from responders (without deleting)
    nextStatus = 502;
    for (let i = 0; i < 4; i++) {
      await mgr.sendTestNotification(sub1.id);
    }
    cfg = await mgr.getConfig();
    assert.strictEqual(cfg.subscriptions[0].consecutiveFailures, 5);
    assert.strictEqual(mgr.hasActiveApprovalPushSubscriber(), false);
    assert.strictEqual(ep.getBgClients(), 0);

    // 4. 410 Gone on current secretRef auto-prunes subscription and deletes its secret
    nextStatus = 410;
    const r410 = await mgr.sendTestNotification(sub1.id);
    assert.strictEqual(r410.ok, false);
    if (!r410.ok) {
      assert.strictEqual(r410.removed, true);
    }
    cfg = await mgr.getConfig();
    assert.strictEqual(cfg.subscriptions.length, 0);

    // 5. replaceOnly on a deleted device returns 404 (never resurrects)
    await assert.rejects(
      () =>
        mgr.upsertSubscription(
          {
            endpoint: "https://fcm.googleapis.com/fcm/send/resurrect",
            previousEndpoint: "https://fcm.googleapis.com/fcm/send/sub1-new",
            replaceOnly: true,
            keys: { p256dh: client1.p256dh, auth: client1.authB64 },
          },
          mgr.authGeneration,
        ),
      (err: unknown) =>
        err instanceof NotificationOperationError &&
        err.status === 404 &&
        err.code === "subscription_not_found",
    );

    mgr.stop();
  });

  test("validates isSafePodiumSessionId against malformed or traversal IDs", () => {
    assert.strictEqual(isSafePodiumSessionId("codex:abc-123_XYZ"), true);
    assert.strictEqual(
      isSafePodiumSessionId("ep:ep12345678:claude:sess-99"),
      true,
    );
    assert.strictEqual(isSafePodiumSessionId(""), false);
    assert.strictEqual(isSafePodiumSessionId("codex:../escape"), false);
    assert.strictEqual(isSafePodiumSessionId("codex:foo/bar"), false);
    assert.strictEqual(isSafePodiumSessionId("codex:.leadingdot"), false);
    assert.strictEqual(isSafePodiumSessionId("https://evil.com"), false);
    assert.strictEqual(
      isSafePodiumSessionId("ep:a:ep:b:codex:double-hop"),
      false,
    );
  });

  test("local notification eligibility is independent of an LLM-only credential", () => {
    const admin = { status: "unset" } as const;
    assert.ok(
      isBackgroundDeliveryEligible({
        admin,
        llm: { status: "set", value: "model-only" },
      }),
    );
    assert.strictEqual(
      isBackgroundDeliveryEligible({ admin, llm: { status: "locked" } }),
      false,
    );
  });

  test("persists Admin key transitions even while LLM key is set so K1->unset->K1 never reauthorizes old devices", async () => {
    const secrets = createMockSecretStorage();
    const ctx = createMockContext(tmpDir, secrets);
    const { hub } = createControllableHub();
    const ep = createFakeEndpointManager();
    let keys: ApiKeys = {
      admin: { status: "set", value: "admin-key-K1-0123456789" },
      llm: { status: "set", value: "llm-key-0123456789" },
    };
    const mgr = new NotificationManager({
      context: ctx,
      port: 34007,
      storageDir: tmpDir,
      endpointManager: ep.manager,
      getApiKeys: () => keys,
      sendPushFn: async () => ({ status: 201, headers: {} }),
    });
    await mgr.start(hub);

    const client = createClientKeys();
    await mgr.upsertSubscription(
      {
        endpoint: "https://fcm.googleapis.com/fcm/send/k1-cycle",
        keys: { p256dh: client.p256dh, auth: client.authB64 },
      },
      mgr.authGeneration,
    );

    // Clear Admin key while LLM key remains set
    keys = {
      admin: { status: "unset" },
      llm: { status: "set", value: "llm-key-0123456789" },
    };
    mgr.onApiKeysChanged();
    // Wait for async revision persistence to commit the "unset" revision
    await new Promise((r) => setTimeout(r, 40));

    // Restore the exact same Admin key K1 -> old device MUST remain reauthRequired: true!
    keys = {
      admin: { status: "set", value: "admin-key-K1-0123456789" },
      llm: { status: "set", value: "llm-key-0123456789" },
    };
    mgr.onApiKeysChanged();
    await new Promise((r) => setTimeout(r, 40));

    const cfg = await mgr.getConfig();
    assert.strictEqual(cfg.subscriptions[0].reauthRequired, true);
    assert.strictEqual(mgr.hasActiveApprovalPushSubscriber(), false);
    mgr.stop();
  });

  test("preserves lastAcceptedAt on identical re-enrollment and enforces scheduled 7d responder expiry timer", async () => {
    const secrets = createMockSecretStorage();
    const ctx = createMockContext(tmpDir, secrets);
    const { hub } = createControllableHub();
    const ep = createFakeEndpointManager();
    const keys: ApiKeys = {
      admin: { status: "set", value: "admin-secret-0123456789" },
      llm: { status: "unset" },
    };
    let fakeNow = Date.parse("2026-12-12T00:00:00.000Z");
    let responderChanges = 0;

    const mgr = new NotificationManager({
      context: ctx,
      port: 34008,
      storageDir: tmpDir,
      endpointManager: ep.manager,
      getApiKeys: () => keys,
      now: () => fakeNow,
      sendPushFn: async () => ({ status: 201, headers: {} }),
    });
    mgr.onApprovalResponderChange(() => {
      responderChanges++;
    });
    await mgr.start(hub);

    const client = createClientKeys();
    const endpoint = "https://fcm.googleapis.com/fcm/send/idempotent";
    const { subscription: sub } = await mgr.upsertSubscription(
      {
        endpoint,
        keys: { p256dh: client.p256dh, auth: client.authB64 },
        label: "Phone 1",
      },
      mgr.authGeneration,
    );
    await mgr.sendTestNotification(sub.id);
    assert.strictEqual(mgr.hasActiveApprovalPushSubscriber(), true);

    // Re-submitting exact same endpoint & keys under same authRevision preserves lastAcceptedAt
    const reEnrolled = await mgr.upsertSubscription(
      {
        endpoint,
        keys: { p256dh: client.p256dh, auth: client.authB64 },
        label: "Phone 1 Renamed",
      },
      mgr.authGeneration,
    );
    assert.ok(reEnrolled.subscription.lastAcceptedAt);
    assert.strictEqual(mgr.hasActiveApprovalPushSubscriber(), true);

    // Advance virtual clock past 7-day responder freshness -> responder becomes false
    fakeNow += 7 * 24 * 60 * 60 * 1000 + 1000;
    assert.strictEqual(mgr.hasActiveApprovalPushSubscriber(), false);
    assert.ok(responderChanges >= 1);

    mgr.stop();
  });

  test("ignores cached peer replay after unmute, handles disabled->empty sync, and delivers bufferedRemovedErrors", async () => {
    const secrets = createMockSecretStorage();
    const ctx = createMockContext(tmpDir, secrets);
    const { hub } = createControllableHub();
    const ep = createFakeEndpointManager();
    const keys: ApiKeys = {
      admin: { status: "set", value: "admin-secret-0123456789" },
      llm: { status: "unset" },
    };
    const delivered: PodiumPushPayload[] = [];
    const client = createClientKeys();

    const mgr = new NotificationManager({
      context: ctx,
      port: 34009,
      storageDir: tmpDir,
      endpointManager: ep.manager,
      getApiKeys: () => keys,
      sendPushFn: async (req) => {
        const plain = decryptWebPushPayload(
          req.body,
          client.privateKey,
          client.auth,
        );
        delivered.push(JSON.parse(plain.toString("utf8")) as PodiumPushPayload);
        return { status: 201, headers: {} };
      },
    });
    await mgr.start(hub);

    await mgr.upsertSubscription(
      {
        endpoint: "https://fcm.googleapis.com/fcm/send/remote-sync",
        keys: { p256dh: client.p256dh, auth: client.authB64 },
      },
      mgr.authGeneration,
    );
    await waitFor(() => ep.getBgClients() === 1);

    // 1. Cached replay must NOT mark endpoint seeded
    ep.emit({
      event: "endpoint_sessions_sync",
      data: {
        endpointId: "ep12345678",
        generation: 1,
        isCachedReplay: true,
        sessions: [
          makeSession({
            id: "ep:ep12345678:claude:old",
            agentId: "claude",
            nativeId: "old",
            endpointId: "ep12345678",
            status: "idle",
          }),
        ],
      },
    });

    // 2. First fresh snapshot has an approval that occurred while muted (NOT in liveRequestKeys)
    // plus a bufferedRemovedError from live syncBuffer
    ep.emit({
      event: "endpoint_sessions_sync",
      data: {
        endpointId: "ep12345678",
        generation: 2,
        sessions: [
          makeSession({
            id: "ep:ep12345678:claude:old",
            agentId: "claude",
            nativeId: "old",
            endpointId: "ep12345678",
            status: "waiting_approval",
            pendingInteractions: [
              {
                requestId: "while-muted",
                sessionId: "ep:ep12345678:claude:old",
                ts: "2026-12-12T00:00:00.000Z",
                kind: "command_approval",
                title: "old",
              },
            ],
          }),
        ],
        bufferedRemovedErrors: [
          {
            sessionId: "ep:ep12345678:codex:crashed-1",
            reason: "Turn 1 crash",
          },
        ],
      },
    });
    await waitFor(() => delivered.length >= 1);
    // Only the bufferedRemovedError fires (NOT the stale while-muted approval)
    assert.strictEqual(delivered.length, 1);
    assert.strictEqual(delivered[0].kind, "error");
    assert.strictEqual(delivered[0].title, "Remote · Codex · Run error");
    assert.strictEqual(delivered[0].url, "/podium");

    // 3. Disabled -> empty sync ignored -> re-enabled fresh sync seeds silently
    ep.emit({
      event: "endpoint_status",
      data: { endpointId: "ep12345678", status: "disabled" },
    });
    ep.emit({
      event: "endpoint_sessions_sync",
      data: { endpointId: "ep12345678", generation: 3, sessions: [] },
    });
    ep.emit({
      event: "endpoint_status",
      data: { endpointId: "ep12345678", status: "connected" },
    });
    ep.emit({
      event: "endpoint_sessions_sync",
      data: {
        endpointId: "ep12345678",
        generation: 4,
        sessions: [
          makeSession({
            id: "ep:ep12345678:claude:after-enable",
            agentId: "claude",
            nativeId: "after-enable",
            endpointId: "ep12345678",
            status: "waiting_approval",
            pendingInteractions: [
              {
                requestId: "r-reseed",
                sessionId: "ep:ep12345678:claude:after-enable",
                ts: "2026-12-12T00:10:00.000Z",
                kind: "command_approval",
                title: "seeded",
              },
            ],
          }),
        ],
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(delivered.length, 1);

    mgr.stop();
  });

  test("exposes full Podium REST API, enforces X-AM-Peer-Hop 400, keyless non-loopback 403, and Away Mode coordination", async () => {
    const webDir = path.join(tmpDir, "web");
    await fs.mkdir(webDir, { recursive: true });
    await fs.writeFile(path.join(webDir, "index.html"), "<html></html>");

    // Start a real loopback push receiver
    const receivedBodies: Buffer[] = [];
    const mockReceiver = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        receivedBodies.push(Buffer.concat(chunks));
        res.writeHead(201);
        res.end();
      });
    });
    await new Promise<void>((resolve) =>
      mockReceiver.listen(0, "127.0.0.1", resolve),
    );
    const receiverPort = (mockReceiver.address() as AddressInfo).port;

    const secrets = createMockSecretStorage();
    const ctx = createMockContext(tmpDir, secrets);
    const { hub } = createControllableHub();

    const proxy = new ProxyServer(34099, ctx, {
      webDistDir: webDir,
      sessionHub: hub,
      notificationManagerOptions: {
        storageDir: tmpDir,
        transportOptions: { allowLoopbackForTesting: true },
      },
    });
    const notifMgr = proxy.getNotificationManager();
    const secretWatchDisposable = proxy.watchApiKeySecrets();
    await notifMgr.start(hub);
    const app = (proxy as unknown as { app: OpenAPIHono }).app;

    try {
      // 1. Remote Podium must sign in before accessing notification endpoints.
      const remoteCfgRes = await app.request("/api/v1/notifications/config", {
        headers: {
          Host: "demo-34099.usw2.devtunnels.ms",
          "X-Forwarded-Proto": "https",
        },
      });
      assert.strictEqual(remoteCfgRes.status, 403);

      const remoteVapidRes = await app.request(
        "/api/v1/notifications/vapid-key",
        {
          method: "POST",
          headers: {
            Host: "demo-34099.usw2.devtunnels.ms",
            "X-Forwarded-Proto": "https",
            Origin: "https://demo-34099.usw2.devtunnels.ms",
          },
        },
      );
      assert.strictEqual(remoteVapidRes.status, 403);
      // Configure Admin before checking the peer-hop restriction and notification operations.
      (
        proxy as unknown as { updateApiKeys: (keys: ApiKeys) => void }
      ).updateApiKeys({
        admin: { status: "set", value: "admin-key-0123456789" },
        llm: { status: "unset" },
      });
      // 2. X-AM-Peer-Hop: 1 -> 400 on notification endpoints
      const peerHopRes = await app.request("/api/v1/notifications/config", {
        headers: {
          Host: "127.0.0.1:34099",
          Authorization: "Bearer admin-key-0123456789",
          "X-AM-Peer-Hop": "1",
        },
      });
      assert.strictEqual(peerHopRes.status, 400);

      const authHeaders = {
        Host: "127.0.0.1:34099",
        Origin: "http://127.0.0.1:34099",
        Authorization: "Bearer admin-key-0123456789",
        "Content-Type": "application/json",
      };

      const vapidRes = await app.request("/api/v1/notifications/vapid-key", {
        method: "POST",
        headers: authHeaders,
      });
      assert.strictEqual(vapidRes.status, 200);
      const { vapidPublicKey } = (await vapidRes.json()) as {
        vapidPublicKey: string;
      };
      assert.strictEqual(vapidPublicKey.length, 87);

      const client = createClientKeys();
      const endpoint = `http://127.0.0.1:${receiverPort}/push`;
      const createRes = await app.request(
        "/api/v1/notifications/subscriptions",
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            endpoint,
            keys: { p256dh: client.p256dh, auth: client.authB64 },
            label: "iPhone 16",
          }),
        },
      );
      assert.strictEqual(createRes.status, 201);
      const created = (await createRes.json()) as {
        id: string;
        label: string;
        registeredOrigin?: string;
      };
      assert.strictEqual(created.label, "iPhone 16");
      assert.strictEqual(created.registeredOrigin, "http://127.0.0.1:34099");

      // Lookup by endpoint
      const lookupRes = await app.request(
        "/api/v1/notifications/subscriptions/lookup",
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ endpoint }),
        },
      );
      assert.strictEqual(lookupRes.status, 200);
      const lookupData = (await lookupRes.json()) as {
        subscription: { id: string } | null;
      };
      assert.strictEqual(lookupData.subscription?.id, created.id);

      // Send real encrypted test push and verify RFC 8291 decryption at mock receiver
      const testRes = await app.request(
        `/api/v1/notifications/subscriptions/${created.id}/test`,
        { method: "POST", headers: authHeaders },
      );
      assert.strictEqual(testRes.status, 200);
      const testJson = (await testRes.json()) as {
        ok: boolean;
        status?: number;
      };
      assert.strictEqual(testJson.ok, true);
      assert.strictEqual(testJson.status, 201);
      assert.strictEqual(receivedBodies.length, 1);
      const decryptedTest = JSON.parse(
        decryptWebPushPayload(
          receivedBodies[0],
          client.privateKey,
          client.auth,
        ).toString("utf8"),
      ) as PodiumPushPayload;
      assert.strictEqual(decryptedTest.kind, "test");
      assert.strictEqual(decryptedTest.url, "/podium");

      // Verify Away Mode integration: pushResponderActive is true even with 0 browser tabs
      const settingsRes = await app.request("/api/v1/podium/settings", {
        headers: authHeaders,
      });
      assert.strictEqual(settingsRes.status, 200);
      const settingsJson = (await settingsRes.json()) as {
        pushResponderActive?: boolean;
      };
      assert.strictEqual(settingsJson.pushResponderActive, true);

      // PATCH preferences & rename
      const patchRes = await app.request(
        `/api/v1/notifications/subscriptions/${created.id}`,
        {
          method: "PATCH",
          headers: authHeaders,
          body: JSON.stringify({
            label: "Work Phone",
            preferences: { turnComplete: true },
          }),
        },
      );
      assert.strictEqual(patchRes.status, 200);
      const patched = (await patchRes.json()) as {
        label: string;
        preferences: { turnComplete: boolean };
      };
      assert.strictEqual(patched.label, "Work Phone");
      assert.strictEqual(patched.preferences.turnComplete, true);

      // Bulk DELETE revokes all devices and resets pushResponderActive
      const delAllRes = await app.request(
        "/api/v1/notifications/subscriptions",
        { method: "DELETE", headers: authHeaders },
      );
      assert.strictEqual(delAllRes.status, 200);
      const delAllJson = (await delAllRes.json()) as { deletedCount: number };
      assert.strictEqual(delAllJson.deletedCount, 1);

      const settingsAfter = (await (
        await app.request("/api/v1/podium/settings", { headers: authHeaders })
      ).json()) as { pushResponderActive?: boolean };
      assert.strictEqual(Boolean(settingsAfter.pushResponderActive), false);
    } finally {
      secretWatchDisposable.dispose();
      notifMgr.stop();
      await new Promise<void>((resolve) => mockReceiver.close(() => resolve()));
    }
  });

  test("enforces max 8 concurrent pushes during slot handoff and seeds already-active peer upstream", async () => {
    const secrets = createMockSecretStorage();
    const ctx = createMockContext(tmpDir, secrets);
    const { hub } = createControllableHub();
    const ep = createFakeEndpointManager();
    const keys: ApiKeys = {
      admin: { status: "set", value: "admin-secret-0123456789" },
      llm: { status: "unset" },
    };

    let inFlight = 0;
    let peakInFlight = 0;
    const resolvers: Array<() => void> = [];

    const mgr = new NotificationManager({
      context: ctx,
      port: 34010,
      storageDir: tmpDir,
      endpointManager: ep.manager,
      getApiKeys: () => keys,
      sendPushFn: async () => {
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
        inFlight--;
        return { status: 201, headers: {} };
      },
    });
    await mgr.start(hub);

    // Enroll 9 devices so a single event saturates all 8 concurrent slots + queues 1
    const subIds: string[] = [];
    for (let i = 0; i < 9; i++) {
      const c = createClientKeys();
      const { subscription } = await mgr.upsertSubscription(
        {
          endpoint: `https://fcm.googleapis.com/fcm/send/slot-${i}`,
          keys: { p256dh: c.p256dh, auth: c.authB64 },
        },
        mgr.authGeneration,
      );
      subIds.push(subscription.id);
    }
    await waitFor(() => ep.getBgClients() === 1);

    // Emit cached replay with upstreamActive: true -> MUST seed immediately so subsequent live deltas fire!
    ep.emit({
      event: "endpoint_sessions_sync",
      data: {
        endpointId: "ep99999999",
        generation: 1,
        isCachedReplay: true,
        upstreamActive: true,
        sessions: [],
      },
    });
    ep.emit({
      event: "session_upsert",
      data: {
        type: "session_upsert",
        sessionId: "ep:ep99999999:codex:burst-1",
        session: makeSession({
          id: "ep:ep99999999:codex:burst-1",
          endpointId: "ep99999999",
          status: "error",
          lastError: "boom",
          updatedAt: new Date().toISOString(),
        }),
      },
    });
    await waitFor(() => resolvers.length === 8);
    assert.strictEqual(peakInFlight, 8);

    // Park a manual test push while all 8 slots are full
    const testPromise = mgr.sendTestNotification(subIds[0]);
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(peakInFlight, 8);

    // Release all 10 pushes (9 burst + 1 manual test) -> handed directly without ever exceeding 8
    let released = 0;
    while (released < 10) {
      await waitFor(() => resolvers.length > 0);
      resolvers.shift()!();
      released++;
    }
    await testPromise;
    assert.strictEqual(peakInFlight, 8);
    mgr.stop();
  });

  test("preserves Admin-key enrollments across ProxyServer reload, handles async SecretStorage echoes, and recovers degraded/malformed states", async () => {
    const secrets = createMockSecretStorage();
    const adminSecret = "reload-admin-secret-0123456789";
    await secrets.secrets.store("agent-maestro.adminApiKey", adminSecret);

    // Emit onDidChange asynchronously (matching real VS Code IPC timing after store() resolves)
    const asyncListeners = new Set<
      (e: vscode.SecretStorageChangeEvent) => void
    >();
    const asyncSecrets: vscode.SecretStorage = {
      get: (key) => secrets.secrets.get(key),
      keys: () => secrets.secrets.keys(),
      async store(key, value) {
        secrets.storeCalls.push(key);
        if (secrets.failStoreKeys.has(key) || secrets.failStoreKeys.has("*")) {
          throw new Error("Keychain write failed");
        }
        secrets.map.set(key, value);
        setTimeout(() => {
          for (const l of asyncListeners) {
            l({ key });
          }
        }, 5);
      },
      async delete(key) {
        secrets.deleteCalls.push(key);
        secrets.map.delete(key);
        setTimeout(() => {
          for (const l of asyncListeners) {
            l({ key });
          }
        }, 5);
      },
      onDidChange(listener) {
        asyncListeners.add(listener);
        return { dispose: () => asyncListeners.delete(listener) };
      },
    };

    const ctx = createMockContext(tmpDir, {
      ...secrets,
      secrets: asyncSecrets,
    });
    const port = 34011;

    // Boot 1: restoreApiKeys() -> start() -> enroll -> verify async IPC echo does not cause 409!
    const proxy1 = new ProxyServer(port, ctx);
    const watch1 = proxy1.watchApiKeySecrets();
    await proxy1.restoreApiKeys();
    const mgr1 = proxy1.getNotificationManager();
    const { hub: hub1 } = createControllableHub();
    await mgr1.start(hub1);

    const client = createClientKeys();
    const enrolled = await mgr1.upsertSubscription(
      {
        endpoint: "https://fcm.googleapis.com/fcm/send/reload-test",
        keys: { p256dh: client.p256dh, auth: client.authB64 },
        label: "Phone",
      },
      mgr1.authGeneration,
    );
    assert.strictEqual(enrolled.created, true);
    assert.strictEqual(enrolled.subscription.reauthRequired, false);

    // Wait for delayed async IPC echoes from secrets.store() to arrive and confirm no revocation
    await new Promise((r) => setTimeout(r, 25));
    const cfgBeforeReload = await mgr1.getConfig();
    assert.strictEqual(cfgBeforeReload.subscriptions.length, 1);
    assert.strictEqual(cfgBeforeReload.subscriptions[0]?.reauthRequired, false);
    assert.strictEqual(cfgBeforeReload.vapidReady, true);

    watch1.dispose();
    mgr1.stop();

    // Boot 2: fresh ProxyServer on same port with SAME Admin API key via restoreApiKeys()
    const proxy2 = new ProxyServer(port, ctx);
    const watch2 = proxy2.watchApiKeySecrets();
    await proxy2.restoreApiKeys();
    const mgr2 = proxy2.getNotificationManager();
    const { hub: hub2 } = createControllableHub();
    await mgr2.start(hub2);

    const cfgAfterReload = await mgr2.getConfig();
    assert.strictEqual(cfgAfterReload.subscriptions.length, 1);
    assert.strictEqual(
      cfgAfterReload.subscriptions[0]?.reauthRequired,
      false,
      "Normal VS Code reload with unchanged Admin API key must NOT revoke subscriptions",
    );

    // Reject oversized (>255 char) hostname at enrollment so disk metadata never becomes unloadable
    const longHost = `${"a".repeat(61)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.example.com`;
    await assert.rejects(
      () =>
        mgr2.upsertSubscription(
          {
            endpoint: `https://${longHost}/push/1`,
            keys: { p256dh: client.p256dh, auth: client.authB64 },
          },
          mgr2.authGeneration,
        ),
      (err: unknown) =>
        err instanceof NotificationOperationError && err.status === 400,
    );

    // Stop proxy2 -> Admin key change while stopped must persist fresh auth revision immediately
    mgr2.stop();
    await proxy2.setAdminApiKey("different-admin-secret-9876543210");
    await waitFor(() => {
      const raw = secrets.map.get(`agent-maestro.podiumPushAuthState.${port}`);
      return Boolean(raw && !raw.includes(enrolled.subscription.id));
    });
    // Even if key returns to original before reload, original subscription stays permanently revoked!
    await proxy2.setAdminApiKey(adminSecret);
    await new Promise((r) => setTimeout(r, 25));
    watch2.dispose();

    const proxy3 = new ProxyServer(port, ctx);
    await proxy3.restoreApiKeys();
    const mgr3 = proxy3.getNotificationManager();
    const { hub: hub3 } = createControllableHub();
    await mgr3.start(hub3);
    const cfgAfterStoppedRotation = await mgr3.getConfig();
    assert.strictEqual(
      cfgAfterStoppedRotation.subscriptions[0]?.reauthRequired,
      true,
      "Admin key rotation while stopped must survive window reload and prevent reactivation",
    );
    mgr3.stop();
  });

  test("preserves malformed metadata file on load error, recovers via explicit clear, and cancels revoked device in-flight push", async () => {
    const secrets = createMockSecretStorage();
    const ctx = createMockContext(tmpDir, secrets);
    const { hub } = createControllableHub();
    const ep = createFakeEndpointManager();
    const keys: ApiKeys = {
      admin: { status: "unset" },
      llm: { status: "unset" },
    };
    const port = 34012;
    const filePath = path.join(tmpDir, `podium-push-subs-${port}.json`);
    await fs.writeFile(
      filePath,
      JSON.stringify({ v: 1, subscriptions: [{ bad: true }] }),
    );

    let abortedCount = 0;
    let releasePush: (() => void) | undefined;
    const mgr = new NotificationManager({
      context: ctx,
      port,
      storageDir: tmpDir,
      endpointManager: ep.manager,
      getApiKeys: () => keys,
      sendPushFn: async (req) => {
        await new Promise<void>((resolve, reject) => {
          releasePush = resolve;
          req.signal?.addEventListener("abort", () => {
            abortedCount++;
            reject(new PushTransportError("aborted", "cancelled"));
          });
        });
        return { status: 201, headers: {} };
      },
    });

    await mgr.start(hub);
    // Malformed metadata fails closed 503 and preserves file contents
    await assert.rejects(
      () => mgr.getConfig(),
      (err: unknown) =>
        err instanceof NotificationOperationError &&
        err.status === 503 &&
        err.code === "notifications_storage_unavailable",
    );
    assert.ok((await fs.readFile(filePath, "utf8")).includes('"bad":true'));

    // Explicit clear with ownership recovers the malformed file cleanly
    await mgr.clearAllSubscriptions({ requireStartedOwnership: true });
    const recoveredCfg = await mgr.getConfig();
    assert.strictEqual(recoveredCfg.subscriptions.length, 0);

    // Enroll a device, start an in-flight test push, then delete the device -> aborts in-flight push
    const client = createClientKeys();
    const { subscription } = await mgr.upsertSubscription(
      {
        endpoint: "https://fcm.googleapis.com/fcm/send/revoke-inflight",
        keys: { p256dh: client.p256dh, auth: client.authB64 },
      },
      mgr.authGeneration,
    );
    const testPromise = mgr.sendTestNotification(subscription.id);
    await waitFor(() => Boolean(releasePush));
    await mgr.deleteSubscription(subscription.id);
    const testResult = await testPromise;
    assert.strictEqual(testResult.ok, false);
    assert.strictEqual(abortedCount, 1);

    // After stop(), requireStartedOwnership rejects with 409 port_ownership_lost
    mgr.stop();
    await assert.rejects(
      () => mgr.clearAllSubscriptions({ requireStartedOwnership: true }),
      (err: unknown) =>
        err instanceof NotificationOperationError &&
        err.status === 409 &&
        err.code === "port_ownership_lost",
    );
  });

  test("invalidates existing subscriptions when missing VAPID is regenerated, and allows re-enable after 5 failures", async () => {
    const secrets = createMockSecretStorage();
    const ctx = createMockContext(tmpDir, secrets);
    const { hub } = createControllableHub();
    const ep = createFakeEndpointManager();
    const keys: ApiKeys = {
      admin: { status: "unset" },
      llm: { status: "unset" },
    };
    const port = 34013;
    let statusToReturn = 201;

    const mgr = new NotificationManager({
      context: ctx,
      port,
      storageDir: tmpDir,
      endpointManager: ep.manager,
      getApiKeys: () => keys,
      sendPushFn: async () => ({ status: statusToReturn, headers: {} }),
    });
    await mgr.start(hub);

    const client = createClientKeys();
    const { subscription } = await mgr.upsertSubscription(
      {
        endpoint: "https://fcm.googleapis.com/fcm/send/vapid-regen",
        keys: { p256dh: client.p256dh, auth: client.authB64 },
      },
      mgr.authGeneration,
    );
    // Verify accepted delivery -> Away Mode armed
    const firstTest = await mgr.sendTestNotification(subscription.id);
    assert.strictEqual(firstTest.ok, true);
    assert.strictEqual(mgr.hasActiveApprovalPushSubscriber(), true);

    // Delete VAPID externally, then generate a replacement key -> old subscription MUST NOT arm Away Mode
    await secrets.secrets.delete(`agent-maestro.podiumVapidKeypair.${port}`);
    mgr.handleSecretChange(`agent-maestro.podiumVapidKeypair.${port}`);
    await mgr.ensurePublicVapidKey();
    assert.strictEqual(mgr.hasActiveApprovalPushSubscriber(), false);
    const afterRegen = await mgr.getConfig();
    assert.strictEqual(
      afterRegen.subscriptions[0]?.lastErrorCode,
      "vapid_mismatch",
    );
    assert.strictEqual(afterRegen.subscriptions[0]?.lastAcceptedAt, undefined);

    // Re-enrolling same endpoint clears consecutiveFailures & vapid_mismatch so device can recover!
    const reEnabled = await mgr.upsertSubscription(
      {
        endpoint: "https://fcm.googleapis.com/fcm/send/vapid-regen",
        keys: { p256dh: client.p256dh, auth: client.authB64 },
      },
      mgr.authGeneration,
    );
    assert.strictEqual(reEnabled.subscription.consecutiveFailures, 0);
    assert.strictEqual(reEnabled.subscription.lastErrorCode, undefined);

    // Hit 5 transient failures -> degraded; re-enabling clears failure count AND preserves saved label/muted!
    await mgr.updateSubscription(subscription.id, {
      label: "Quiet Phone",
      preferences: { muted: true },
    });
    statusToReturn = 500;
    for (let i = 0; i < 5; i++) {
      await mgr.sendTestNotification(subscription.id);
    }
    const degradedCfg = await mgr.getConfig();
    assert.strictEqual(degradedCfg.subscriptions[0]?.consecutiveFailures, 5);
    const recovered = await mgr.upsertSubscription(
      {
        endpoint: "https://fcm.googleapis.com/fcm/send/vapid-regen-rotated",
        previousEndpoint: "https://fcm.googleapis.com/fcm/send/vapid-regen",
        keys: { p256dh: client.p256dh, auth: client.authB64 },
        label: "Browser Default Label",
        preferences: { muted: false, turnComplete: true },
      },
      mgr.authGeneration,
    );
    assert.strictEqual(recovered.subscription.consecutiveFailures, 0);
    assert.strictEqual(recovered.subscription.label, "Quiet Phone");
    assert.strictEqual(recovered.subscription.preferences.muted, true);
    mgr.stop();
  });

  test("POST /api/v1/notifications/subscriptions records forwarded HTTPS origin behind Dev Tunnel and preserves CORS Origin otherwise", async () => {
    const secrets = createMockSecretStorage();
    const adminSecret = "tunnel-origin-admin-0123456789";
    await secrets.secrets.store("agent-maestro.adminApiKey", adminSecret);
    const ctx = createMockContext(tmpDir, secrets);
    const { hub } = createControllableHub();
    const proxy = new ProxyServer(34014, ctx, {
      sessionHub: hub,
      notificationManagerOptions: { storageDir: tmpDir },
    });
    await proxy.restoreApiKeys();
    await proxy.getNotificationManager().start(hub);
    const app = (proxy as unknown as { app: { request: typeof fetch } }).app;

    try {
      const client1 = createClientKeys();
      const tunnelRes = await app.request(
        "http://localhost:34014/api/v1/notifications/subscriptions",
        {
          method: "POST",
          headers: {
            host: "localhost:34014",
            "x-forwarded-proto": "https",
            "x-forwarded-host": "ms902300-34014.usw2.devtunnels.ms",
            "sec-fetch-site": "same-origin",
            origin: "http://localhost:34014",
            authorization: `Bearer ${adminSecret}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            endpoint: "https://fcm.googleapis.com/fcm/send/tunnel-origin-1",
            keys: { p256dh: client1.p256dh, auth: client1.authB64 },
            label: "Tunnel Phone",
          }),
        },
      );
      assert.strictEqual(tunnelRes.status, 201);
      const tunnelSub = (await tunnelRes.json()) as {
        registeredOrigin?: string;
      };
      assert.strictEqual(
        tunnelSub.registeredOrigin,
        "https://ms902300-34014.usw2.devtunnels.ms",
      );

      // Direct loopback request without Dev Tunnel rewrite keeps exact browser Origin
      const client2 = createClientKeys();
      const directRes = await app.request(
        "http://127.0.0.1:34014/api/v1/notifications/subscriptions",
        {
          method: "POST",
          headers: {
            host: "127.0.0.1:34014",
            origin: "http://127.0.0.1:34014",
            authorization: `Bearer ${adminSecret}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            endpoint: "https://fcm.googleapis.com/fcm/send/direct-origin-1",
            keys: { p256dh: client2.p256dh, auth: client2.authB64 },
            label: "Local Desktop",
          }),
        },
      );
      assert.strictEqual(directRes.status, 201);
      const directSub = (await directRes.json()) as {
        registeredOrigin?: string;
      };
      assert.strictEqual(directSub.registeredOrigin, "http://127.0.0.1:34014");

      // CORS-allowlisted cross-origin frontend (distinct from API host) preserves browser Origin
      const config = vscode.workspace.getConfiguration("agent-maestro");
      const prevCorsGlobal = config.inspect<string[]>(
        "proxyServerCorsOrigins",
      )?.globalValue;
      await config.update(
        "proxyServerCorsOrigins",
        ["http://localhost:5173"],
        vscode.ConfigurationTarget.Global,
      );
      try {
        const client3 = createClientKeys();
        const corsRes = await app.request(
          "http://127.0.0.1:34014/api/v1/notifications/subscriptions",
          {
            method: "POST",
            headers: {
              host: "127.0.0.1:34014",
              origin: "http://localhost:5173",
              authorization: `Bearer ${adminSecret}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              endpoint: "https://fcm.googleapis.com/fcm/send/cors-origin-1",
              keys: { p256dh: client3.p256dh, auth: client3.authB64 },
              label: "Vite Dev Frontend",
            }),
          },
        );
        assert.strictEqual(corsRes.status, 201);
        const corsSub = (await corsRes.json()) as {
          registeredOrigin?: string;
        };
        assert.strictEqual(corsSub.registeredOrigin, "http://localhost:5173");
      } finally {
        await config.update(
          "proxyServerCorsOrigins",
          prevCorsGlobal,
          vscode.ConfigurationTarget.Global,
        );
      }
    } finally {
      proxy.getNotificationManager().stop();
      hub.dispose();
    }
  });

  test("defaults turnComplete to true and normalizes legacy approval/error=false on load and patch while preserving turnComplete=false", async () => {
    const secrets = createMockSecretStorage();
    const ctx = createMockContext(tmpDir, secrets);
    const { hub, emitDelta } = createControllableHub();
    const ep = createFakeEndpointManager();
    const keys: ApiKeys = {
      admin: { status: "set", value: "admin-secret-0123456789" },
      llm: { status: "unset" },
    };
    const delivered: PodiumPushPayload[] = [];
    const client = createClientKeys();

    const mgr1 = new NotificationManager({
      context: ctx,
      port: 34015,
      storageDir: tmpDir,
      endpointManager: ep.manager,
      getApiKeys: () => keys,
      sendPushFn: async (req) => {
        const plain = decryptWebPushPayload(
          req.body,
          client.privateKey,
          client.auth,
        );
        delivered.push(JSON.parse(plain.toString("utf8")) as PodiumPushPayload);
        return { status: 201, headers: {} };
      },
    });
    await mgr1.start(hub);

    // Default enrollment has turnComplete: true (plus approval/error: true).
    const { subscription: created } = await mgr1.upsertSubscription(
      {
        endpoint: "https://fcm.googleapis.com/fcm/send/default-prefs-test",
        keys: { p256dh: client.p256dh, auth: client.authB64 },
      },
      mgr1.authGeneration,
    );
    assert.deepStrictEqual(created.preferences, {
      approval: true,
      error: true,
      turnComplete: true,
      muted: false,
    });

    // PATCH trying to set approval: false / error: false still normalizes them to true,
    // while allowing turnComplete: false to stick.
    const patched = await mgr1.updateSubscription(
      created.id,
      { preferences: { approval: false, error: false, turnComplete: false } },
      mgr1.authGeneration,
    );
    assert.deepStrictEqual(patched.preferences, {
      approval: true,
      error: true,
      turnComplete: false,
      muted: false,
    });
    mgr1.stop();

    // Simulate legacy on-disk metadata with approval: false, error: false, turnComplete: false
    const metaPath = path.join(tmpDir, "podium-push-subs-34015.json");
    const rawDisk = JSON.parse(await fs.readFile(metaPath, "utf8")) as {
      v: 1;
      subscriptions: Array<{
        preferences: {
          approval: boolean;
          error: boolean;
          turnComplete: boolean;
          muted: boolean;
        };
      }>;
    };
    rawDisk.subscriptions[0].preferences = {
      approval: false,
      error: false,
      turnComplete: false,
      muted: false,
    };
    await fs.writeFile(metaPath, JSON.stringify(rawDisk, null, 2), "utf8");

    // Reload on fresh NotificationManager: approval/error normalized to true, turnComplete stays false
    const mgr2 = new NotificationManager({
      context: ctx,
      port: 34015,
      storageDir: tmpDir,
      endpointManager: ep.manager,
      getApiKeys: () => keys,
      sendPushFn: async (req) => {
        const plain = decryptWebPushPayload(
          req.body,
          client.privateKey,
          client.auth,
        );
        delivered.push(JSON.parse(plain.toString("utf8")) as PodiumPushPayload);
        return { status: 201, headers: {} };
      },
    });
    await mgr2.start(hub);
    try {
      const cfg = await mgr2.getConfig();
      assert.deepStrictEqual(cfg.subscriptions[0]?.preferences, {
        approval: true,
        error: true,
        turnComplete: false,
        muted: false,
      });

      // Verify approval push is actually delivered (and Away Mode responder can activate after test push)
      await waitFor(() => ep.getBgClients() === 1);
      await new Promise((r) => setTimeout(r, 30));
      const testRes = await mgr2.sendTestNotification(created.id);
      assert.strictEqual(testRes.ok, true);
      assert.strictEqual(mgr2.hasActiveApprovalPushSubscriber(), true);

      emitDelta({
        type: "session_upsert",
        sessionId: "codex:legacy-norm",
        session: makeSession({
          id: "codex:legacy-norm",
          nativeId: "legacy-norm",
          status: "waiting_approval",
          pendingInteractions: [
            {
              requestId: "req-norm",
              sessionId: "codex:legacy-norm",
              ts: "2026-12-12T00:02:00.000Z",
              kind: "command_approval",
              title: "echo ok",
            },
          ],
        }),
      });
      // Running -> idle should NOT notify because legacy turnComplete: false was preserved
      emitDelta({
        type: "session_upsert",
        sessionId: "codex:legacy-norm",
        session: makeSession({
          id: "codex:legacy-norm",
          nativeId: "legacy-norm",
          status: "running",
        }),
      });
      emitDelta({
        type: "session_upsert",
        sessionId: "codex:legacy-norm",
        session: makeSession({
          id: "codex:legacy-norm",
          nativeId: "legacy-norm",
          status: "idle",
        }),
      });
      await waitFor(() => delivered.some((p) => p.kind === "approval"));
      await new Promise((r) => setTimeout(r, 40));
      assert.strictEqual(
        delivered.some((p) => p.kind === "turn_complete"),
        false,
      );
    } finally {
      mgr2.stop();
    }
  });

  test("filters subagent and programmatic sessions from all notification kinds while keeping parent bubbled subagent approvals", async () => {
    const secrets = createMockSecretStorage();
    const ctx = createMockContext(tmpDir, secrets);
    const { hub, emitDelta } = createControllableHub();
    const ep = createFakeEndpointManager();
    const keys: ApiKeys = {
      admin: { status: "set", value: "admin-secret-0123456789" },
      llm: { status: "unset" },
    };
    const delivered: PodiumPushPayload[] = [];
    const client = createClientKeys();

    const mgr = new NotificationManager({
      context: ctx,
      port: 34016,
      storageDir: tmpDir,
      endpointManager: ep.manager,
      getApiKeys: () => keys,
      waitingTurnCompleteDebounceMs: 25,
      sendPushFn: async (req) => {
        const plain = decryptWebPushPayload(
          req.body,
          client.privateKey,
          client.auth,
        );
        delivered.push(JSON.parse(plain.toString("utf8")) as PodiumPushPayload);
        return { status: 201, headers: {} };
      },
    });
    await mgr.start(hub);
    try {
      await mgr.upsertSubscription(
        {
          endpoint: "https://fcm.googleapis.com/fcm/send/filter-test",
          keys: { p256dh: client.p256dh, auth: client.authB64 },
        },
        mgr.authGeneration,
      );
      await waitFor(() => ep.getBgClients() === 1);
      await new Promise((r) => setTimeout(r, 30));

      const excludedCases: UnifiedSession[] = [
        makeSession({
          id: "codex:sub-child",
          nativeId: "sub-child",
          source: "cli",
          lineage: { relation: "subagent", parentSessionId: "codex:parent-1" },
          status: "waiting_approval",
          pendingInteractions: [
            {
              requestId: "sub-req",
              sessionId: "codex:sub-child",
              ts: "2026-12-12T00:02:00.000Z",
              kind: "command_approval",
              title: "sub cmd",
            },
          ],
        }),
        makeSession({
          id: "codex:exec-run",
          nativeId: "exec-run",
          source: "exec",
          status: "running",
        }),
        makeSession({
          id: "claude:sdk-run",
          agentId: "claude",
          nativeId: "sdk-run",
          source: "sdk-cli",
          status: "error",
          lastError: "SDK crashed",
        }),
        makeSession({
          id: "claude:sdk-raw",
          agentId: "claude",
          nativeId: "sdk-raw",
          source: "sdk",
          status: "waiting_question",
          pendingInteractions: [
            {
              requestId: "sdk-q",
              sessionId: "claude:sdk-raw",
              ts: "2026-12-12T00:02:00.000Z",
              kind: "user_input",
              title: "sdk question",
            },
          ],
        }),
      ];

      for (const s of excludedCases) {
        emitDelta({ type: "session_upsert", sessionId: s.id, session: s });
      }
      // Transition exec-run running -> idle and remove it with a crash reason
      emitDelta({
        type: "session_upsert",
        sessionId: "codex:exec-run",
        session: makeSession({
          id: "codex:exec-run",
          nativeId: "exec-run",
          source: "exec",
          status: "idle",
        }),
      });
      emitDelta({
        type: "session_removed",
        sessionId: "codex:exec-run",
        reason: "exec exited non-zero",
      });

      // Remote first seed with liveRequestKeys and bufferedRemovedErrors for excluded
      // sessions must stay silent, and reconnect bufferedRemovedErrors for previously
      // tracked excluded sessions must also stay silent (processed before eviction).
      ep.emit({
        event: "endpoint_sessions_sync",
        data: {
          endpointId: "ep12345678",
          sessions: [
            makeSession({
              id: "ep:ep12345678:claude:remote-sdk",
              agentId: "claude",
              nativeId: "remote-sdk",
              endpointId: "ep12345678",
              source: "sdk",
              status: "waiting_approval",
              pendingInteractions: [
                {
                  requestId: "remote-sdk-req",
                  sessionId: "ep:ep12345678:claude:remote-sdk",
                  ts: "2026-12-12T00:02:00.000Z",
                  kind: "command_approval",
                  title: "remote sdk",
                },
              ],
            }),
          ],
          liveRequestKeys: ["ep:ep12345678:claude:remote-sdk:remote-sdk-req"],
          bufferedRemovedErrors: [
            {
              sessionId: "ep:ep12345678:codex:remote-sub-seed",
              reason: "seed subagent crash",
              excluded: true,
            },
          ],
        },
      });
      // Reconnect sync drops `remote-sdk` from `sessions` and reports it in
      // `bufferedRemovedErrors` (even without `excluded` flag on the wire,
      // previously tracked `prev.excluded` must suppress it).
      ep.emit({
        event: "endpoint_sessions_sync",
        data: {
          endpointId: "ep12345678",
          sessions: [],
          bufferedRemovedErrors: [
            {
              sessionId: "ep:ep12345678:claude:remote-sdk",
              reason: "remote sdk crashed while reconnecting",
            },
            {
              sessionId: "ep:ep12345678:codex:remote-exec-new",
              reason: "exec crashed while disconnected",
              excluded: true,
            },
          ],
        },
      });

      await new Promise((r) => setTimeout(r, 80));
      assert.strictEqual(
        delivered.length,
        0,
        "subagent and programmatic sessions must emit zero notifications",
      );

      // Parent session with a bubbled child-origin approval MUST still alert for the approval,
      // and when that child approval clears on an already-idle parent, MUST NOT emit turn_complete.
      const childApproval = {
        requestId: "child-bubbled-1",
        sessionId: "codex:parent-1",
        ts: "2026-12-12T00:03:00.000Z",
        kind: "command_approval" as const,
        title: "child cmd",
        origin: { taskId: "sub-1", label: "Worker" },
      };
      emitDelta({
        type: "session_upsert",
        sessionId: "codex:parent-1",
        session: makeSession({
          id: "codex:parent-1",
          nativeId: "parent-1",
          source: "cli",
          status: "idle",
          pendingInteractions: [childApproval],
        }),
      });
      await waitFor(() => delivered.length >= 1);
      assert.strictEqual(delivered[0].kind, "approval");
      assert.strictEqual(delivered[0].sessionId, "codex:parent-1");

      emitDelta({
        type: "session_upsert",
        sessionId: "codex:parent-1",
        session: makeSession({
          id: "codex:parent-1",
          nativeId: "parent-1",
          source: "cli",
          status: "idle",
          pendingInteractions: [],
        }),
      });
      await new Promise((r) => setTimeout(r, 80));
      assert.strictEqual(
        delivered.length,
        1,
        "clearing a child-origin approval on an idle parent must not trigger turn_complete",
      );

      // Parent running -> idle MUST still emit immediate turn_complete even while
      // a child-origin approval remains pending on the parent row.
      const childApproval2 = {
        ...childApproval,
        requestId: "child-bubbled-2",
      };
      emitDelta({
        type: "session_upsert",
        sessionId: "codex:parent-2",
        session: makeSession({
          id: "codex:parent-2",
          nativeId: "parent-2",
          source: "cli",
          status: "running",
          pendingInteractions: [childApproval2],
        }),
      });
      await waitFor(() => delivered.length >= 2);
      assert.strictEqual(delivered[1].kind, "approval");

      emitDelta({
        type: "session_upsert",
        sessionId: "codex:parent-2",
        session: makeSession({
          id: "codex:parent-2",
          nativeId: "parent-2",
          source: "cli",
          status: "idle",
          pendingInteractions: [childApproval2],
        }),
      });
      await waitFor(() => delivered.length >= 3);
      assert.strictEqual(delivered[2].kind, "turn_complete");
      assert.strictEqual(delivered[2].sessionId, "codex:parent-2");
    } finally {
      mgr.stop();
    }
  });

  test("debounces foreground waiting_* -> idle turn_complete, cancels on bounce, and suppresses turn_complete when error fires", async () => {
    const secrets = createMockSecretStorage();
    const ctx = createMockContext(tmpDir, secrets);
    const { hub, emitDelta } = createControllableHub();
    const ep = createFakeEndpointManager();
    const keys: ApiKeys = {
      admin: { status: "set", value: "admin-secret-0123456789" },
      llm: { status: "unset" },
    };
    const delivered: PodiumPushPayload[] = [];
    const client = createClientKeys();

    const mgr = new NotificationManager({
      context: ctx,
      port: 34017,
      storageDir: tmpDir,
      endpointManager: ep.manager,
      getApiKeys: () => keys,
      cooldownMs: 0,
      waitingTurnCompleteDebounceMs: 60,
      sendPushFn: async (req) => {
        const plain = decryptWebPushPayload(
          req.body,
          client.privateKey,
          client.auth,
        );
        delivered.push(JSON.parse(plain.toString("utf8")) as PodiumPushPayload);
        return { status: 201, headers: {} };
      },
    });
    await mgr.start(hub);
    try {
      await mgr.upsertSubscription(
        {
          endpoint: "https://fcm.googleapis.com/fcm/send/debounce-test",
          keys: { p256dh: client.p256dh, auth: client.authB64 },
        },
        mgr.authGeneration,
      );
      await waitFor(() => ep.getBgClients() === 1);
      await new Promise((r) => setTimeout(r, 30));

      // 1. Direct waiting_approval -> idle settles after debounce and emits turn_complete
      emitDelta({
        type: "session_upsert",
        sessionId: "codex:wait-idle",
        session: makeSession({
          id: "codex:wait-idle",
          nativeId: "wait-idle",
          status: "waiting_approval",
          pendingInteractions: [
            {
              requestId: "wait-req-1",
              sessionId: "codex:wait-idle",
              ts: "2026-12-12T00:01:00.000Z",
              kind: "command_approval",
              title: "ls",
            },
          ],
        }),
      });
      await waitFor(() => delivered.length >= 1);
      assert.strictEqual(delivered[0].kind, "approval");

      emitDelta({
        type: "session_upsert",
        sessionId: "codex:wait-idle",
        session: makeSession({
          id: "codex:wait-idle",
          nativeId: "wait-idle",
          status: "idle",
          pendingInteractions: [],
        }),
      });
      // Before debounce elapses, no turn_complete yet
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(delivered.length, 1);
      // After debounce elapses, turn_complete arrives
      await waitFor(() => delivered.length >= 2);
      assert.strictEqual(delivered[1].kind, "turn_complete");
      assert.strictEqual(delivered[1].sessionId, "codex:wait-idle");

      // 2. waiting_question -> idle -> running bounce cancels debounce (no premature turn_complete)
      emitDelta({
        type: "session_upsert",
        sessionId: "codex:wait-bounce",
        session: makeSession({
          id: "codex:wait-bounce",
          nativeId: "wait-bounce",
          status: "waiting_question",
          pendingInteractions: [
            {
              requestId: "q-bounce",
              sessionId: "codex:wait-bounce",
              ts: "2026-12-12T00:02:00.000Z",
              kind: "user_input",
              title: "choose",
            },
          ],
        }),
      });
      await waitFor(() => delivered.length >= 3);
      assert.strictEqual(delivered[2].kind, "question");

      emitDelta({
        type: "session_upsert",
        sessionId: "codex:wait-bounce",
        session: makeSession({
          id: "codex:wait-bounce",
          nativeId: "wait-bounce",
          status: "idle",
          pendingInteractions: [],
        }),
      });
      await new Promise((r) => setTimeout(r, 20));
      emitDelta({
        type: "session_upsert",
        sessionId: "codex:wait-bounce",
        session: makeSession({
          id: "codex:wait-bounce",
          nativeId: "wait-bounce",
          status: "running",
          pendingInteractions: [],
        }),
      });
      await new Promise((r) => setTimeout(r, 90));
      assert.strictEqual(
        delivered.length,
        3,
        "bouncing idle -> running within debounce window must cancel waiting_* -> idle turn_complete",
      );

      // 3. Error + running -> idle on the same upsert emits ONLY error (never double-buzzes turn_complete)
      emitDelta({
        type: "session_upsert",
        sessionId: "codex:err-mutex",
        session: makeSession({
          id: "codex:err-mutex",
          nativeId: "err-mutex",
          status: "running",
        }),
      });
      emitDelta({
        type: "session_upsert",
        sessionId: "codex:err-mutex",
        session: makeSession({
          id: "codex:err-mutex",
          nativeId: "err-mutex",
          status: "idle",
          lastError: "Upstream model failure",
        }),
      });
      await waitFor(() => delivered.length >= 4);
      await new Promise((r) => setTimeout(r, 90));
      assert.strictEqual(delivered.length, 4);
      assert.strictEqual(delivered[3].kind, "error");
      assert.strictEqual(delivered[3].sessionId, "codex:err-mutex");

      // 4. Debounce cancellation on session_removed, endpoint disable, and mgr.stop()
      emitDelta({
        type: "session_upsert",
        sessionId: "codex:wait-removed",
        session: makeSession({
          id: "codex:wait-removed",
          nativeId: "wait-removed",
          status: "waiting_approval",
          pendingInteractions: [
            {
              requestId: "wr-1",
              sessionId: "codex:wait-removed",
              ts: "2026-12-12T00:03:00.000Z",
              kind: "command_approval",
              title: "rm",
            },
          ],
        }),
      });
      await waitFor(() => delivered.length >= 5);
      emitDelta({
        type: "session_upsert",
        sessionId: "codex:wait-removed",
        session: makeSession({
          id: "codex:wait-removed",
          nativeId: "wait-removed",
          status: "idle",
          pendingInteractions: [],
        }),
      });
      emitDelta({
        type: "session_removed",
        sessionId: "codex:wait-removed",
      });

      // Remote waiting_approval -> idle followed by transient peer disconnect (`connecting`)
      // must cancel pending debounce while keeping trackedSessions intact for reconnect.
      ep.emit({
        event: "endpoint_sessions_sync",
        data: {
          endpointId: "ep12345678",
          sessions: [
            makeSession({
              id: "ep:ep12345678:codex:r-drop",
              nativeId: "r-drop",
              endpointId: "ep12345678",
              status: "waiting_approval",
              pendingInteractions: [
                {
                  requestId: "rd-1",
                  sessionId: "ep:ep12345678:codex:r-drop",
                  ts: "2026-12-12T00:03:00.000Z",
                  kind: "command_approval",
                  title: "remote drop",
                },
              ],
            }),
          ],
        },
      });
      ep.emit({
        event: "session_upsert",
        data: {
          type: "session_upsert",
          sessionId: "ep:ep12345678:codex:r-drop",
          session: makeSession({
            id: "ep:ep12345678:codex:r-drop",
            nativeId: "r-drop",
            endpointId: "ep12345678",
            status: "idle",
            pendingInteractions: [],
          }),
        },
      });
      ep.emit({
        event: "endpoint_status",
        data: { endpointId: "ep12345678", status: "connecting" },
      });
      // Wait past the 60ms debounce BEFORE reconnecting to prove `connecting`
      // itself cancelled `r-drop`'s pending timer (not the later reconnect sync).
      await new Promise((r) => setTimeout(r, 100));
      assert.strictEqual(
        delivered.length,
        5,
        "peer disconnect (`connecting`) must itself cancel pending waiting_* -> idle debounce timers",
      );

      // Remote waiting_approval -> idle followed by endpoint disable must cancel debounce
      ep.emit({
        event: "endpoint_status",
        data: { endpointId: "ep12345678", status: "connected" },
      });
      ep.emit({
        event: "endpoint_sessions_sync",
        data: {
          endpointId: "ep12345678",
          sessions: [
            makeSession({
              id: "ep:ep12345678:codex:r-wait",
              nativeId: "r-wait",
              endpointId: "ep12345678",
              status: "waiting_approval",
              pendingInteractions: [
                {
                  requestId: "rw-1",
                  sessionId: "ep:ep12345678:codex:r-wait",
                  ts: "2026-12-12T00:03:00.000Z",
                  kind: "command_approval",
                  title: "remote cmd",
                },
              ],
            }),
          ],
        },
      });
      ep.emit({
        event: "session_upsert",
        data: {
          type: "session_upsert",
          sessionId: "ep:ep12345678:codex:r-wait",
          session: makeSession({
            id: "ep:ep12345678:codex:r-wait",
            nativeId: "r-wait",
            endpointId: "ep12345678",
            status: "idle",
            pendingInteractions: [],
          }),
        },
      });
      ep.emit({
        event: "endpoint_status",
        data: { endpointId: "ep12345678", status: "disabled" },
      });

      await new Promise((r) => setTimeout(r, 100));
      // `connecting` cancelled `r-drop`'s pending debounce while keeping the
      // endpoint seeded, so the reconnect sync delivered `r-wait`'s new `rw-1`
      // approval (6th push), and `disabled` cancelled `r-wait`'s debounce (no turn_complete).
      assert.strictEqual(delivered.length, 6);
      assert.strictEqual(delivered[5].kind, "approval");
      assert.strictEqual(delivered[5].sessionId, "ep:ep12345678:codex:r-wait");
      assert.strictEqual(
        delivered.filter((p) => p.kind === "turn_complete").length,
        1,
        "session_removed, peer disconnect, and endpoint disable must cancel pending waiting_* -> idle debounce timers",
      );

      // Pending timer cancelled cleanly by mgr.stop()
      emitDelta({
        type: "session_upsert",
        sessionId: "codex:wait-stop",
        session: makeSession({
          id: "codex:wait-stop",
          nativeId: "wait-stop",
          status: "waiting_approval",
          pendingInteractions: [
            {
              requestId: "ws-1",
              sessionId: "codex:wait-stop",
              ts: "2026-12-12T00:04:00.000Z",
              kind: "command_approval",
              title: "stop cmd",
            },
          ],
        }),
      });
      await waitFor(() => delivered.length >= 7);
      emitDelta({
        type: "session_upsert",
        sessionId: "codex:wait-stop",
        session: makeSession({
          id: "codex:wait-stop",
          nativeId: "wait-stop",
          status: "idle",
          pendingInteractions: [],
        }),
      });
      mgr.stop();
      await new Promise((r) => setTimeout(r, 100));
      assert.strictEqual(
        delivered.length,
        7,
        "mgr.stop() must cancel pending turn_complete debounce timers",
      );
    } finally {
      mgr.stop();
    }
  });
});
