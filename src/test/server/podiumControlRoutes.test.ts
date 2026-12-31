import { OpenAPIHono } from "@hono/zod-openapi";
import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

import type { AgentDriver } from "../../agents/driver";
import { SessionHub } from "../../agents/sessionHub";
import {
  AgentControlError,
  type InteractionReply,
  type PendingInteraction,
  type SendMessageInput,
  type SendMessageResult,
  type SessionConfigOptions,
  type SessionStreamEvent,
  type UnifiedEvent,
  type UnifiedSession,
  type UpdateSessionConfigInput,
} from "../../agents/types";
import { ProxyServer } from "../../server/ProxyServer";
import { SESSION_COOKIE_NAME } from "../../server/middleware/authMiddleware";
import { createCorsMiddleware } from "../../server/middleware/originMiddleware";
import { registerPodiumRoutes } from "../../server/routes/podiumRoutes";
import { localRequest } from "./localRequest";

const ADMIN = "admin-key-control-0123456789";

function createControllableHub() {
  let emitEventCb:
    ((nativeId: string, ev: SessionStreamEvent) => void) | undefined;

  const events: UnifiedEvent[] = [
    {
      seq: 1,
      ts: "2026-12-09T00:00:01.000Z",
      type: "user_message",
      id: "u1",
      text: "Initial prompt",
    },
  ];
  const pending: PendingInteraction[] = [];
  const calls = {
    sentMessages: [] as Array<{ nativeId: string; input: SendMessageInput }>,
    interrupts: [] as string[],
    replies: [] as Array<{
      nativeId: string;
      requestId: string;
      reply: InteractionReply;
    }>,
    renames: [] as Array<{ nativeId: string; title: string }>,
    configUpdates: [] as Array<{
      nativeId: string;
      patch: UpdateSessionConfigInput;
    }>,
    disposed: false,
  };

  let sendError: Error | undefined;
  let interruptError: Error | undefined;
  let replyError: Error | undefined;
  let renameError: Error | undefined;
  let configError: Error | undefined;

  const session: UnifiedSession = {
    id: "codex:demo",
    agentId: "codex",
    nativeId: "demo",
    title: "Control demo",
    cwd: "/workspace/demo",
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
      forkSession: false,
      renameSession: true,
      configureSession: true,
      createSession: true,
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
      return nativeId === "demo"
        ? {
            ...session,
            ...(pending.length > 0
              ? { pendingInteractions: [...pending] }
              : {}),
          }
        : undefined;
    },
    async getEvents(nativeId, afterSeq = 0) {
      if (nativeId !== "demo") {
        return [];
      }
      return events.filter((e) => e.seq > afterSeq);
    },
    getPendingInteractions(nativeId) {
      return nativeId === "demo" ? [...pending] : [];
    },
    async sendMessage(nativeId, input): Promise<SendMessageResult> {
      calls.sentMessages.push({ nativeId, input });
      if (sendError) {
        throw sendError;
      }
      return { action: "started", turnId: "turn_99" };
    },
    async interruptTurn(nativeId) {
      calls.interrupts.push(nativeId);
      if (interruptError) {
        throw interruptError;
      }
    },
    async respondInteraction(nativeId, requestId, reply) {
      calls.replies.push({ nativeId, requestId, reply });
      if (replyError) {
        throw replyError;
      }
      const idx = pending.findIndex((p) => p.requestId === requestId);
      if (idx >= 0) {
        pending.splice(idx, 1);
      }
    },
    async renameSession(nativeId, title) {
      calls.renames.push({ nativeId, title });
      if (renameError) {
        throw renameError;
      }
      session.title = title;
      return { ...session };
    },
    async getConfigOptions(nativeId): Promise<SessionConfigOptions> {
      return {
        models: [{ value: "gpt-6.2-astra", label: "GPT-6.2 Astra" }],
        efforts: [
          { value: "medium", label: "Medium" },
          { value: "high", label: "High" },
        ],
        permissionModes: [
          { value: "workspace-write", label: "Workspace Write" },
          { value: "full-access", label: "Full Access", dangerous: true },
        ],
        current:
          nativeId === "demo"
            ? (session.config ?? { model: "gpt-6.2-astra", effort: "medium" })
            : { model: "gpt-6.2-astra", effort: "medium" },
        editable: { model: true, effort: true, permissionMode: true },
      };
    },
    async updateSessionConfig(nativeId, patch) {
      calls.configUpdates.push({ nativeId, patch });
      if (configError) {
        throw configError;
      }
      session.config = {
        ...session.config,
        ...patch,
      };
      return { ...session };
    },
    startWatching(_onSession, onEvent) {
      emitEventCb = onEvent;
    },
    stopWatching() {
      emitEventCb = undefined;
    },
    dispose() {
      calls.disposed = true;
    },
  };

  return {
    hub: new SessionHub([driver], { idleGraceMs: 0 }),
    calls,
    pending,
    setSendError(err: Error | undefined) {
      sendError = err;
    },
    setInterruptError(err: Error | undefined) {
      interruptError = err;
    },
    setReplyError(err: Error | undefined) {
      replyError = err;
    },
    setRenameError(err: Error | undefined) {
      renameError = err;
    },
    setConfigError(err: Error | undefined) {
      configError = err;
    },
    emitEvent(ev: SessionStreamEvent) {
      emitEventCb?.("demo", ev);
    },
  };
}

function createServer(webDistDir: string, hub: SessionHub) {
  const proxy = new ProxyServer(
    23333,
    { extensionPath: process.cwd() } as vscode.ExtensionContext,
    { webDistDir, sessionHub: hub },
  );
  const app = (proxy as unknown as { app: OpenAPIHono }).app;
  return { proxy, app };
}

suite(
  "Podium Phase 2 Control Routes & Cursorless Interaction SSE Test Suite",
  () => {
    let webDir: string;

    setup(async () => {
      webDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-podium-ctrl-web-"));
      await fs.writeFile(
        path.join(webDir, "index.html"),
        "<!doctype html><html><body>Podium</body></html>",
        "utf8",
      );
    });

    teardown(async () => {
      await fs.rm(webDir, { recursive: true, force: true });
    });

    test("project lookup uses owner-side IDs only, bounded by machine", async () => {
      const { hub } = createControllableHub();
      const { proxy, app } = createServer(webDir, hub);
      const post = (body: object, headers: Record<string, string> = {}) =>
        localRequest(app, "/api/v1/podium/projects", {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        });
      try {
        const valid = { ids: ["codex:demo"] };
        for (const body of [
          { ids: ["ep:other1234:codex:demo"] },
          { ids: ["codex:../bad"] },
          { ...valid, path: "/" },
          { ids: Array(51).fill("codex:demo") },
        ]) {
          assert.equal((await post(body)).status, 400);
        }
        assert.equal((await post(valid)).status, 200);
        proxy.setAdminApiKey(ADMIN);
        assert.equal((await post(valid)).status, 401);
        assert.equal(
          (
            await post(
              { ...valid, endpointId: "other1234" },
              { "x-api-key": ADMIN, "X-AM-Peer-Hop": "1" },
            )
          ).status,
          400,
        );
      } finally {
        await proxy.stop();
      }
    });

    test("advertises external replies only on eligible details and authenticates before dispatch", async () => {
      const { hub, calls } = createControllableHub();
      const driver = hub.getDriver("codex")!;
      let submitted = 0;
      driver.externalReplyState = async () => "owner:1";
      driver.sendExternalReply = async () => {
        submitted++;
        return "receipt";
      };
      const { proxy, app } = createServer(webDir, hub);
      const url = "http://127.0.0.1:23333/api/v1/sessions/codex%3Ademo";
      const local = {
        incoming: { socket: { remoteAddress: "127.0.0.1" } },
      } as never;
      const get = async (headers: Record<string, string>) =>
        (await (
          await app.request(
            url + "?externalReply=1",
            { headers: { host: "127.0.0.1:23333", ...headers } },
            local,
          )
        ).json()) as UnifiedSession;
      const post = (
        body: unknown,
        headers: Record<string, string>,
        path = "/messages",
      ) =>
        app.request(
          url + path,
          {
            method: "POST",
            headers: {
              host: "127.0.0.1:23333",
              "Content-Type": "application/json",
              ...headers,
            },
            body: JSON.stringify(body),
          },
          local,
        );
      try {
        for (const [name, value] of [
          ["X-AM-Peer-Hop", "1"],
          ["X-Forwarded-For", "127.0.0.1"],
        ]) {
          const response = await app.request(
            url + "?externalReply=1",
            { headers: { host: "127.0.0.1:23333", [name]: value } },
            local,
          );
          assert.strictEqual(response.status, 403);
        }
        const token = (await get({})).externalReplyToken;
        assert.ok(token);
        const payload = {
          mode: "externalReply",
          clientRequestId: "request-1",
          externalReplyToken: token,
          text: "hello",
        };
        assert.equal(
          (await post(payload, { "X-AM-Peer-Hop": "1" })).status,
          403,
        );
        assert.equal(submitted, 0);
        proxy.setAdminApiKey(ADMIN);
        const admin = {
          Authorization: "Bearer " + ADMIN,
          "X-AM-Peer-Hop": "1",
        };
        assert.equal((await post(payload, {})).status, 401);
        const lookup = {
          clientRequestId: payload.clientRequestId,
          text: payload.text,
        };
        assert.equal((await post(lookup, {}, "/reply-status")).status, 401);
        assert.equal((await post(payload, admin, "/reply-status")).status, 400);
        assert.deepEqual(
          await (await post(lookup, admin, "/reply-status")).json(),
          { status: "unknown" },
        );
        const snapshot = await get(admin);
        assert.equal(snapshot.capabilities.replyToExternalSession, true);
        const res = await post(
          { ...payload, externalReplyToken: snapshot.externalReplyToken },
          admin,
        );
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), {
          action: "submitted",
          receiptId: "receipt",
        });
        assert.deepEqual(
          await (await post(lookup, admin, "/reply-status")).json(),
          { status: "submitted" },
        );
        assert.deepEqual(
          await (
            await post({ ...lookup, text: "changed" }, admin, "/reply-status")
          ).json(),
          { status: "unknown" },
        );
        assert.equal(calls.sentMessages.length, 0);
        assert.equal(submitted, 1);
      } finally {
        await proxy.stop();
      }
    });

    test("POST /messages, /interrupt, /interactions validate payloads, require admin auth, and map AgentControlError codes", async () => {
      const { hub, calls, setSendError, setInterruptError, setReplyError } =
        createControllableHub();
      const { proxy, app } = createServer(webDir, hub);
      proxy.setAdminApiKey(ADMIN);

      try {
        // Unauthenticated POST is rejected with 401.
        const unauth = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo/messages",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text: "Hi" }),
          },
        );
        assert.strictEqual(unauth.status, 401);

        // Login via session cookie and verify cookie auth works for control routes.
        const loginRes = await app.request(
          "http://localhost:23333/api/v1/auth/session",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: "http://localhost:23333",
            },
            body: JSON.stringify({ apiKey: ADMIN }),
          },
        );
        assert.strictEqual(loginRes.status, 200);
        const cookie = loginRes.headers.get("set-cookie")!.split(";")[0];
        assert.ok(cookie.startsWith(`${SESSION_COOKIE_NAME}=`));

        // Cross-origin POST with cookie is rejected by Origin guard (403).
        const crossOrigin = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo/messages",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Cookie: cookie,
              Origin: "https://evil.example",
            },
            body: JSON.stringify({ text: "Cross site" }),
          },
        );
        assert.strictEqual(crossOrigin.status, 403);

        // Blank text rejected by Zod schema (400).
        const blank = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo/messages",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Cookie: cookie,
              Origin: "http://localhost:23333",
            },
            body: JSON.stringify({ text: "   " }),
          },
        );
        assert.strictEqual(blank.status, 400);

        // Valid message succeeds (200).
        const okSend = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo/messages",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Cookie: cookie,
              Origin: "http://localhost:23333",
            },
            body: JSON.stringify({ text: "Run tests", mode: "auto" }),
          },
        );
        assert.strictEqual(okSend.status, 200);
        assert.deepStrictEqual(await okSend.json(), {
          action: "started",
          turnId: "turn_99",
        });
        assert.strictEqual(calls.sentMessages.length, 1);

        // Writer lock busy -> 409, and turn_in_progress -> 409.
        setSendError(new AgentControlError("session_busy", "Busy elsewhere"));
        const busyRes = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo/messages",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Cookie: cookie,
              Origin: "http://localhost:23333",
            },
            body: JSON.stringify({ text: "Retry" }),
          },
        );
        assert.strictEqual(busyRes.status, 409);

        setSendError(
          new AgentControlError("turn_in_progress", "Turn still running"),
        );
        const turnInProgressRes = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo/messages",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Cookie: cookie,
              Origin: "http://localhost:23333",
            },
            body: JSON.stringify({ text: "Wait" }),
          },
        );
        assert.strictEqual(turnInProgressRes.status, 409);
        setSendError(undefined);

        // Unknown session -> 404.
        const notFound = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Aunknown/messages",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Cookie: cookie,
              Origin: "http://localhost:23333",
            },
            body: JSON.stringify({ text: "Hi" }),
          },
        );
        assert.strictEqual(notFound.status, 404);

        // Interrupt 200 and 409 when not running.
        const okInterrupt = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo/interrupt",
          {
            method: "POST",
            headers: {
              Cookie: cookie,
              Origin: "http://localhost:23333",
            },
          },
        );
        assert.strictEqual(okInterrupt.status, 200);

        setInterruptError(
          new AgentControlError("turn_not_running", "No active turn"),
        );
        const conflictInterrupt = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo/interrupt",
          {
            method: "POST",
            headers: {
              Cookie: cookie,
              Origin: "http://localhost:23333",
            },
          },
        );
        assert.strictEqual(conflictInterrupt.status, 409);
        setInterruptError(undefined);

        // Interaction reply 200 and runtime_unavailable -> 503.
        const okReply = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo/interactions/demo%3A1%3A7",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Cookie: cookie,
              Origin: "http://localhost:23333",
            },
            body: JSON.stringify({ kind: "approval", decision: "accept" }),
          },
        );
        assert.strictEqual(okReply.status, 200);
        assert.strictEqual(calls.replies[0].requestId, "demo:1:7");

        // Cancel interaction reply validates and forwards { kind: "cancel" }.
        const okCancelReply = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo/interactions/demo%3A1%3A9",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Cookie: cookie,
              Origin: "http://localhost:23333",
            },
            body: JSON.stringify({ kind: "cancel" }),
          },
        );
        assert.strictEqual(okCancelReply.status, 200);
        assert.deepStrictEqual(calls.replies[1], {
          nativeId: "demo",
          requestId: "demo:1:9",
          reply: { kind: "cancel" },
        });

        setReplyError(
          new AgentControlError("runtime_unavailable", "Child exited"),
        );
        const goneReply = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo/interactions/demo%3A1%3A8",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Cookie: cookie,
              Origin: "http://localhost:23333",
            },
            body: JSON.stringify({
              kind: "user_input",
              answers: { q1: ["yes"] },
            }),
          },
        );
        assert.strictEqual(goneReply.status, 503);

        // Unexpected non-AgentControlError returns 500 with generic message (no internal detail leak).
        setSendError(new Error("EACCES /secret/internal/path"));
        const internalErr = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo/messages",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Cookie: cookie,
              Origin: "http://localhost:23333",
            },
            body: JSON.stringify({ text: "Trigger internal error" }),
          },
        );
        assert.strictEqual(internalErr.status, 500);
        assert.deepStrictEqual(await internalErr.json(), {
          message: "Failed to send message",
        });
        setSendError(undefined);
      } finally {
        hub.dispose();
        assert.strictEqual(calls.disposed, true);
      }
    });

    test("PATCH /sessions/:id validates title, requires admin auth, updates title, and maps errors", async () => {
      const { hub, calls, setRenameError } = createControllableHub();
      const { proxy, app } = createServer(webDir, hub);
      proxy.setAdminApiKey(ADMIN);

      try {
        // Unauthenticated PATCH rejected with 401.
        const unauth = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo",
          {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ title: "Renamed" }),
          },
        );
        assert.strictEqual(unauth.status, 401);

        const loginRes = await app.request(
          "http://localhost:23333/api/v1/auth/session",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: "http://localhost:23333",
            },
            body: JSON.stringify({ apiKey: ADMIN }),
          },
        );
        const cookie = loginRes.headers.get("set-cookie")!.split(";")[0];

        // Cross-origin PATCH with cookie rejected with 403.
        const crossOrigin = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo",
          {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              Cookie: cookie,
              Origin: "https://evil.example",
            },
            body: JSON.stringify({ title: "Cross site" }),
          },
        );
        assert.strictEqual(crossOrigin.status, 403);

        // Blank title rejected with 400.
        const blank = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo",
          {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              Cookie: cookie,
              Origin: "http://localhost:23333",
            },
            body: JSON.stringify({ title: "  \n\t " }),
          },
        );
        assert.strictEqual(blank.status, 400);

        // Overlong title (> 140 chars) rejected with 400.
        const tooLong = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo",
          {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              Cookie: cookie,
              Origin: "http://localhost:23333",
            },
            body: JSON.stringify({ title: "a".repeat(141) }),
          },
        );
        assert.strictEqual(tooLong.status, 400);

        // Valid title normalizes whitespace and returns updated UnifiedSession (200).
        const ok = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo",
          {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              Cookie: cookie,
              Origin: "http://localhost:23333",
            },
            body: JSON.stringify({ title: "  Fix\nauth   race  " }),
          },
        );
        assert.strictEqual(ok.status, 200);
        const body = (await ok.json()) as UnifiedSession;
        assert.strictEqual(body.title, "Fix auth race");
        assert.deepStrictEqual(calls.renames, [
          { nativeId: "demo", title: "Fix auth race" },
        ]);

        // Busy session maps to 409.
        setRenameError(new AgentControlError("session_busy", "Open elsewhere"));
        const busy = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo",
          {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              Cookie: cookie,
              Origin: "http://localhost:23333",
            },
            body: JSON.stringify({ title: "Blocked" }),
          },
        );
        assert.strictEqual(busy.status, 409);
        setRenameError(undefined);

        // Unknown session returns 404.
        const missing = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Aunknown",
          {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              Cookie: cookie,
              Origin: "http://localhost:23333",
            },
            body: JSON.stringify({ title: "Missing" }),
          },
        );
        assert.strictEqual(missing.status, 404);

        // Agent driver without renameSession returns 400 unsupported.
        const readOnlyDriver: AgentDriver = {
          id: "antigravity",
          async probe() {
            return {
              id: "antigravity",
              displayName: "Antigravity",
              installed: true,
              storageReadable: true,
              sessionCount: 1,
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
              warnings: [],
            };
          },
          async listSessions() {
            return [];
          },
          async getSession(nativeId) {
            if (nativeId !== "agy-1") {
              return undefined;
            }
            return {
              id: "antigravity:agy-1",
              agentId: "antigravity",
              nativeId: "agy-1",
              title: "Antigravity Chat",
              cwd: "/workspace/demo",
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
          },
          async getEvents() {
            return [];
          },
          startWatching() {},
          stopWatching() {},
        };
        hub.registerDriver(readOnlyDriver);
        const unsupported = await app.request(
          "http://localhost:23333/api/v1/sessions/antigravity%3Aagy-1",
          {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              Cookie: cookie,
              Origin: "http://localhost:23333",
            },
            body: JSON.stringify({ title: "Not Allowed" }),
          },
        );
        assert.strictEqual(unsupported.status, 400);

        // CORS preflight for an allowlisted origin includes PATCH.
        const corsApp = new OpenAPIHono();
        corsApp.use(createCorsMiddleware(() => ["https://podium.example"]));
        corsApp.patch("/api/v1/sessions/:id", (c) => c.json({ ok: true }));
        const preflight = await corsApp.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo",
          {
            method: "OPTIONS",
            headers: {
              Origin: "https://podium.example",
              "Access-Control-Request-Method": "PATCH",
            },
          },
        );
        assert.ok(
          preflight.headers
            .get("access-control-allow-methods")
            ?.includes("PATCH"),
          `expected Access-Control-Allow-Methods to include PATCH, got: ${preflight.headers.get("access-control-allow-methods")}`,
        );
      } finally {
        hub.dispose();
      }
    });

    test("SSE replays pending interactions and emits cursorless interaction frames without advancing highestSentSeq", async () => {
      const { hub, pending, emitEvent } = createControllableHub();
      const { app } = createServer(webDir, hub);

      const existingInteraction: PendingInteraction = {
        requestId: "demo:1:5",
        sessionId: "codex:demo",
        ts: "2026-12-09T00:00:02.000Z",
        kind: "command_approval",
        title: "Approve command execution",
        command: "pnpm test",
        actions: ["accept", "decline", "cancel"],
      };
      pending.push(existingInteraction);

      const ac = new AbortController();
      try {
        const res = await localRequest(
          app,
          "http://localhost:23333/api/v1/sessions/codex%3Ademo/events?stream=1&afterSeq=0",
          { signal: ac.signal },
        );
        assert.strictEqual(res.status, 200);
        assert.ok(res.body);

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let received = "";

        const readUntil = async (needle: string): Promise<void> => {
          const deadline = Date.now() + 2000;
          while (!received.includes(needle) && Date.now() < deadline) {
            const { value, done } = await reader.read();
            if (done) {
              break;
            }
            received += decoder.decode(value, { stream: true });
          }
          assert.ok(
            received.includes(needle),
            `expected SSE stream to contain "${needle}", got:\n${received}`,
          );
        };

        // Initial seq=1 event + initial pending interaction replay.
        await readUntil("demo:1:5");

        // Emit a live interaction_resolved followed by seq=2 UnifiedEvent.
        emitEvent({
          kind: "interaction_resolved",
          resolution: {
            requestId: "demo:1:5",
            sessionId: "codex:demo",
            outcome: "accepted",
          },
        });
        emitEvent({
          kind: "event",
          event: {
            seq: 2,
            ts: "2026-12-09T00:00:03.000Z",
            type: "assistant_text",
            id: "a2",
            text: "All tests passed",
            phase: "final",
          },
        });

        await readUntil("All tests passed");

        // Verify interaction frames have NO `id:` line while UnifiedEvents retain `id: 1` and `id: 2`.
        const frames = received.split("\n\n").filter(Boolean);
        const interactionFrames = frames.filter(
          (f) =>
            f.includes("event: interaction_request") ||
            f.includes("event: interaction_resolved"),
        );
        assert.strictEqual(interactionFrames.length, 2);
        for (const frame of interactionFrames) {
          assert.strictEqual(
            frame.includes("id:"),
            false,
            `interaction SSE frame must not emit id: line, got:\n${frame}`,
          );
        }

        const eventFrames = frames.filter((f) => f.includes("event: event"));
        assert.strictEqual(eventFrames.length, 2);
        assert.ok(eventFrames[0].startsWith("id: 1\n"));
        assert.ok(eventFrames[1].startsWith("id: 2\n"));
      } finally {
        ac.abort();
        hub.dispose();
      }
    });

    test("default ProxyServer SessionHub registers all 4 agents (codex, claude, copilot, antigravity) and accepts agent query filter", async () => {
      const emptyHome = await fs.mkdtemp(
        path.join(os.tmpdir(), "am-podium-4agents-"),
      );
      const proxy = new ProxyServer(
        23333,
        { extensionPath: process.cwd() } as vscode.ExtensionContext,
        {
          webDistDir: webDir,
          getClaudeHome: () => path.join(emptyHome, "claude"),
          getCopilotHome: () => path.join(emptyHome, "copilot"),
          getAgyHome: () => path.join(emptyHome, "agy"),
        },
      );
      const app = (proxy as unknown as { app: OpenAPIHono }).app;
      try {
        const agentsRes = await localRequest(
          app,
          "http://localhost:23333/api/v1/agents",
        );
        assert.strictEqual(agentsRes.status, 200);
        const agentsBody = (await agentsRes.json()) as Array<{ id: string }>;
        assert.deepStrictEqual(
          agentsBody.map((a) => a.id),
          ["codex", "claude", "copilot", "antigravity"],
        );

        const agySessions = await localRequest(
          app,
          "http://localhost:23333/api/v1/sessions?agentId=antigravity",
        );
        assert.strictEqual(agySessions.status, 200);
        const cpSessions = await localRequest(
          app,
          "http://localhost:23333/api/v1/sessions?agentId=copilot",
        );
        assert.strictEqual(cpSessions.status, 200);
      } finally {
        await proxy.stop().catch(() => {});
        await fs.rm(emptyHome, { recursive: true, force: true });
      }
    });

    test("GET /agents/:agentId/config-options, GET /sessions/:id/config-options, and PATCH /sessions/:id/config validate auth, schema, and errors", async () => {
      const { hub, calls, setConfigError } = createControllableHub();
      const { proxy, app } = createServer(webDir, hub);
      proxy.setAdminApiKey(ADMIN);

      try {
        // Unauthenticated requests are rejected with 401.
        const unauthGet = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo/config-options",
        );
        assert.strictEqual(unauthGet.status, 401);

        const loginRes = await app.request(
          "http://localhost:23333/api/v1/auth/session",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: "http://localhost:23333",
            },
            body: JSON.stringify({ apiKey: ADMIN }),
          },
        );
        const cookie = loginRes.headers.get("set-cookie")!.split(";")[0];

        // GET /agents/:agentId/config-options returns agent catalog.
        const agentOptsRes = await app.request(
          "http://localhost:23333/api/v1/agents/codex/config-options",
          { headers: { Cookie: cookie } },
        );
        assert.strictEqual(agentOptsRes.status, 200);
        const agentOpts = (await agentOptsRes.json()) as SessionConfigOptions;
        assert.strictEqual(agentOpts.models[0].value, "gpt-6.2-astra");

        // Unknown agent returns 404.
        const missingAgent = await app.request(
          "http://localhost:23333/api/v1/agents/claude/config-options",
          { headers: { Cookie: cookie } },
        );
        assert.strictEqual(missingAgent.status, 404);

        // GET /sessions/:id/config-options returns session catalog & 404 for unknown session.
        const sessOptsRes = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo/config-options",
          { headers: { Cookie: cookie } },
        );
        assert.strictEqual(sessOptsRes.status, 200);
        const missingSessOpts = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Aunknown/config-options",
          { headers: { Cookie: cookie } },
        );
        assert.strictEqual(missingSessOpts.status, 404);

        // Empty PATCH body rejected with 400.
        const emptyPatch = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo/config",
          {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              Cookie: cookie,
              Origin: "http://localhost:23333",
            },
            body: JSON.stringify({}),
          },
        );
        assert.strictEqual(emptyPatch.status, 400);

        // Leading `-` flag injection & newline control characters rejected with 400.
        const flagPatch = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo/config",
          {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              Cookie: cookie,
              Origin: "http://localhost:23333",
            },
            body: JSON.stringify({ model: "--dangerously-skip-permissions" }),
          },
        );
        assert.strictEqual(flagPatch.status, 400);

        const newlinePatch = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo/config",
          {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              Cookie: cookie,
              Origin: "http://localhost:23333",
            },
            body: JSON.stringify({ model: "gpt-6\n--extra" }),
          },
        );
        assert.strictEqual(newlinePatch.status, 400);

        // Cross-origin cookie PATCH rejected with 403.
        const crossOriginPatch = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo/config",
          {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              Cookie: cookie,
              Origin: "https://evil.example",
            },
            body: JSON.stringify({ effort: "low" }),
          },
        );
        assert.strictEqual(crossOriginPatch.status, 403);

        // Valid PATCH updates session config and returns UnifiedSession.
        const okPatch = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo/config",
          {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              Cookie: cookie,
              Origin: "http://localhost:23333",
            },
            body: JSON.stringify({
              model: "gpt-6.2-astra",
              effort: "high",
              permissionMode: "full-access",
            }),
          },
        );
        assert.strictEqual(okPatch.status, 200);
        const updatedBody = (await okPatch.json()) as UnifiedSession;
        assert.deepStrictEqual(updatedBody.config, {
          model: "gpt-6.2-astra",
          effort: "high",
          permissionMode: "full-access",
        });
        assert.strictEqual(calls.configUpdates.length, 1);

        // 409 conflict & 404 not found mapping.
        setConfigError(
          new AgentControlError("session_busy", "Open in another window"),
        );
        const busyPatch = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo/config",
          {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              Cookie: cookie,
              Origin: "http://localhost:23333",
            },
            body: JSON.stringify({ effort: "medium" }),
          },
        );
        assert.strictEqual(busyPatch.status, 409);
        setConfigError(undefined);

        const missingPatch = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Aunknown/config",
          {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              Cookie: cookie,
              Origin: "http://localhost:23333",
            },
            body: JSON.stringify({ effort: "medium" }),
          },
        );
        assert.strictEqual(missingPatch.status, 404);
      } finally {
        hub.dispose();
      }
    });

    test("New Chat endpoints enforce workspace boundaries, idempotency, auth, and workspace folder gate", async () => {
      const tmpBase = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), "am-newchat-routes-")),
      );
      const wsRoot = path.join(tmpBase, "workspace-a");
      const wsSub = path.join(wsRoot, "packages");
      const recentDir = path.join(tmpBase, "recent-repo");
      const recentSub = path.join(recentDir, "sub");
      const outsideDir = path.join(tmpBase, "outside-secret");
      await fs.mkdir(wsSub, { recursive: true });
      await fs.mkdir(recentSub, { recursive: true });
      await fs.mkdir(outsideDir, { recursive: true });

      let allowOutside = false;
      let createCount = 0;
      let nextCreateError: Error | undefined;
      const createdSessions = new Map<string, UnifiedSession>();
      let nowMs = 1_000_000;

      const driver: AgentDriver = {
        id: "codex",
        async probe() {
          return {
            id: "codex",
            displayName: "Codex",
            installed: true,
            storageReadable: true,
            sessionCount: 1,
            capabilities: {
              discoverSessions: true,
              liveTail: true,
              sendMessage: true,
              steerTurn: true,
              approveInteraction: true,
              interruptTurn: true,
              forkSession: false,
              renameSession: true,
              configureSession: true,
              createSession: true,
            },
            warnings: [],
          };
        },
        async listSessions() {
          return [
            {
              id: "codex:recent-1",
              agentId: "codex",
              nativeId: "recent-1",
              title: "Recent repo work",
              cwd: recentDir,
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
                forkSession: false,
                renameSession: true,
                configureSession: true,
                createSession: true,
              },
              createdAt: "2026-12-10T00:00:00.000Z",
              updatedAt: "2026-12-10T01:00:00.000Z",
            },
            ...Array.from(createdSessions.values()),
          ];
        },
        async getSession(nativeId) {
          return createdSessions.get(nativeId);
        },
        async getEvents() {
          return [];
        },
        async createSession(input) {
          if (nextCreateError) {
            const err = nextCreateError;
            nextCreateError = undefined;
            throw err;
          }
          createCount += 1;
          const nativeId = `created-${createCount}`;
          const session: UnifiedSession = {
            id: `codex:${nativeId}`,
            agentId: "codex",
            nativeId,
            title: input.text.slice(0, 60),
            cwd: input.cwd,
            source: "cli",
            controlMode: "managed",
            status: "running",
            capabilities: {
              discoverSessions: true,
              liveTail: true,
              sendMessage: true,
              steerTurn: true,
              approveInteraction: true,
              interruptTurn: true,
              forkSession: false,
              renameSession: true,
              configureSession: true,
              createSession: true,
            },
            ...(input.config ? { config: input.config } : {}),
            createdAt: "2026-12-11T00:00:00.000Z",
            updatedAt: "2026-12-11T00:00:00.000Z",
          };
          createdSessions.set(nativeId, session);
          return { session, turnId: `turn-${createCount}` };
        },
        startWatching() {},
        stopWatching() {},
      };

      const hub = new SessionHub([driver], {
        idleGraceMs: 0,
        now: () => nowMs,
      });
      const server = new ProxyServer(
        23333,
        { extensionPath: process.cwd() } as vscode.ExtensionContext,
        {
          webDistDir: webDir,
          sessionHub: hub,
          getWorkspaceFolders: () => [{ name: "workspace-a", path: wsRoot }],
          getAllowOutsideWorkspaceAccess: () => allowOutside,
        },
      );
      server.setAdminApiKey(ADMIN);
      server.setLlmApiKey("llm-only-secret-012345");

      const app = (server as unknown as { app: OpenAPIHono }).app;
      const adminHeaders = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ADMIN}`,
      };

      try {
        // 1. Auth enforcement: missing auth -> 401; LLM key when admin key is set -> 401;
        //    An LLM key alone cannot authorize remote New Chat.
        const unauthWs = await app.request(
          "http://localhost:23333/api/v1/podium/workspaces",
        );
        assert.strictEqual(unauthWs.status, 401);
        const llmKeyRejected = await app.request(
          "http://localhost:23333/api/v1/sessions",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: "Bearer llm-only-secret-012345",
            },
            body: JSON.stringify({
              agentId: "codex",
              cwd: wsRoot,
              text: "Hello",
            }),
          },
        );
        assert.strictEqual(llmKeyRejected.status, 401);

        server.setAdminApiKey(null);
        const llmOnlyCreate = await app.request(
          "http://localhost:23333/api/v1/sessions",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: "Bearer llm-only-secret-012345",
            },
            body: JSON.stringify({
              agentId: "codex",
              cwd: wsRoot,
              text: "Hello",
            }),
          },
        );
        assert.strictEqual(llmOnlyCreate.status, 403);
        server.setAdminApiKey(ADMIN);

        // 2. GET /podium/workspaces omits homeDir when restricted and surfaces vscode + recent.
        const wsRes = await app.request(
          "http://localhost:23333/api/v1/podium/workspaces",
          { headers: { Authorization: `Bearer ${ADMIN}` } },
        );
        assert.strictEqual(wsRes.status, 200);
        const wsBody = (await wsRes.json()) as {
          vscodeWorkspaces: Array<{ path: string }>;
          recentWorkspaces: Array<{ path: string }>;
          homeDir: string | null;
          allowOutsideWorkspaceAccess: boolean;
        };
        assert.strictEqual(wsBody.allowOutsideWorkspaceAccess, false);
        assert.strictEqual(wsBody.homeDir, null);
        assert.deepStrictEqual(
          wsBody.vscodeWorkspaces.map((w) => w.path),
          [wsRoot],
        );
        assert.deepStrictEqual(
          wsBody.recentWorkspaces.map((w) => w.path),
          [recentDir],
        );

        // 3. GET /podium/directories allows workspace root (parent=null), rejects recentDir with 403 workspace_forbidden.
        const dirOk = await app.request(
          `http://localhost:23333/api/v1/podium/directories?path=${encodeURIComponent(wsRoot)}&showHidden=0`,
          { headers: { Authorization: `Bearer ${ADMIN}` } },
        );
        assert.strictEqual(dirOk.status, 200);
        const dirOkBody = (await dirOk.json()) as {
          path: string;
          parent: string | null;
          directories: Array<{ name: string }>;
        };
        assert.strictEqual(dirOkBody.path, wsRoot);
        assert.strictEqual(dirOkBody.parent, null);
        assert.deepStrictEqual(
          dirOkBody.directories.map((d) => d.name),
          ["packages"],
        );

        const dirRecentDenied = await app.request(
          `http://localhost:23333/api/v1/podium/directories?path=${encodeURIComponent(recentDir)}`,
          { headers: { Authorization: `Bearer ${ADMIN}` } },
        );
        assert.strictEqual(dirRecentDenied.status, 403);
        const dirRecentDeniedBody = (await dirRecentDenied.json()) as {
          code?: string;
        };
        assert.strictEqual(dirRecentDeniedBody.code, "workspace_forbidden");

        // 4. POST /workspace/updateWorkspaceFolders is gated with 403 workspace_forbidden when restricted.
        const updateWsDenied = await app.request(
          "http://localhost:23333/api/v1/workspace/updateWorkspaceFolders",
          {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({ folders: [outsideDir] }),
          },
        );
        assert.strictEqual(updateWsDenied.status, 403);
        assert.strictEqual(
          ((await updateWsDenied.json()) as { code?: string }).code,
          "workspace_forbidden",
        );

        // 5. POST /sessions boundary matrix when restricted.
        const outsideCreate = await app.request(
          "http://localhost:23333/api/v1/sessions",
          {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
              agentId: "codex",
              cwd: outsideDir,
              text: "Hello",
            }),
          },
        );
        assert.strictEqual(outsideCreate.status, 403);
        assert.strictEqual(
          ((await outsideCreate.json()) as { code?: string }).code,
          "workspace_forbidden",
        );

        const recentSubCreate = await app.request(
          "http://localhost:23333/api/v1/sessions",
          {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
              agentId: "codex",
              cwd: recentSub,
              text: "Hello",
            }),
          },
        );
        assert.strictEqual(recentSubCreate.status, 403);

        const recentExactCreate = await app.request(
          "http://localhost:23333/api/v1/sessions",
          {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
              agentId: "codex",
              cwd: recentDir,
              text: "Work in recent",
              config: {},
            }),
          },
        );
        assert.strictEqual(recentExactCreate.status, 201);

        // 6. clientRequestId idempotency & uncertain dispatch tracking.
        const req1 = await app.request(
          "http://localhost:23333/api/v1/sessions",
          {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
              agentId: "codex",
              cwd: wsSub,
              text: "Build feature",
              clientRequestId: "req-idempotent-0001",
            }),
          },
        );
        assert.strictEqual(req1.status, 201);
        const body1 = (await req1.json()) as { session: UnifiedSession };
        const countAfterReq1 = createCount;

        const req1Replay = await app.request(
          "http://localhost:23333/api/v1/sessions",
          {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
              agentId: "codex",
              cwd: wsSub,
              text: "Build feature",
              clientRequestId: "req-idempotent-0001",
            }),
          },
        );
        assert.strictEqual(req1Replay.status, 201);
        const body1Replay = (await req1Replay.json()) as {
          session: UnifiedSession;
        };
        assert.strictEqual(body1Replay.session.id, body1.session.id);
        assert.strictEqual(createCount, countAfterReq1);

        const req1Conflict = await app.request(
          "http://localhost:23333/api/v1/sessions",
          {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
              agentId: "codex",
              cwd: wsSub,
              text: "Different prompt",
              clientRequestId: "req-idempotent-0001",
            }),
          },
        );
        assert.strictEqual(req1Conflict.status, 409);
        assert.strictEqual(
          ((await req1Conflict.json()) as { code?: string }).code,
          "idempotency_conflict",
        );

        // If created session was removed (fileless crash), replay returns 503 instead of resurrecting.
        createdSessions.delete(body1.session.nativeId);
        const req1DeadReplay = await app.request(
          "http://localhost:23333/api/v1/sessions",
          {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
              agentId: "codex",
              cwd: wsSub,
              text: "Build feature",
              clientRequestId: "req-idempotent-0001",
            }),
          },
        );
        assert.strictEqual(req1DeadReplay.status, 503);

        // Uncertain dispatch error blocks retry with 409 idempotency_conflict during 120s TTL.
        nextCreateError = new AgentControlError(
          "runtime_unavailable",
          "turn/start timed out",
          { uncertainDispatch: true, sessionId: "codex:uncertain-1" },
        );
        const uncertainFirst = await app.request(
          "http://localhost:23333/api/v1/sessions",
          {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
              agentId: "codex",
              cwd: wsSub,
              text: "Uncertain turn",
              clientRequestId: "req-uncertain-0002",
            }),
          },
        );
        assert.strictEqual(uncertainFirst.status, 503);

        const uncertainRetry = await app.request(
          "http://localhost:23333/api/v1/sessions",
          {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
              agentId: "codex",
              cwd: wsSub,
              text: "Uncertain turn",
              clientRequestId: "req-uncertain-0002",
            }),
          },
        );
        assert.strictEqual(uncertainRetry.status, 409);
        assert.strictEqual(
          ((await uncertainRetry.json()) as { code?: string }).code,
          "idempotency_conflict",
        );

        // After 120s TTL elapses, key expires and a new attempt succeeds.
        nowMs += 125_000;
        const afterTtl = await app.request(
          "http://localhost:23333/api/v1/sessions",
          {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
              agentId: "codex",
              cwd: wsSub,
              text: "Uncertain turn",
              clientRequestId: "req-uncertain-0002",
            }),
          },
        );
        assert.strictEqual(afterTtl.status, 201);

        // 7. Unknown agent -> 404; allowOutsideWorkspaceAccess=true unlocks outsideDir.
        const unknownAgent = await app.request(
          "http://localhost:23333/api/v1/sessions",
          {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
              agentId: "claude",
              cwd: wsRoot,
              text: "Hello",
            }),
          },
        );
        assert.strictEqual(unknownAgent.status, 404);

        allowOutside = true;
        const outsideAllowed = await app.request(
          "http://localhost:23333/api/v1/sessions",
          {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
              agentId: "codex",
              cwd: outsideDir,
              text: "Allowed now",
            }),
          },
        );
        assert.strictEqual(outsideAllowed.status, 201);
      } finally {
        hub.dispose();
        await fs.rm(tmpBase, { recursive: true, force: true });
      }
    });

    test("POST /api/v1/sessions/:id/fork enforces auth, empty-body normalization, workspace boundaries, and idempotency", async () => {
      const tmpBase = await fs.mkdtemp(
        path.join(os.tmpdir(), "am-fork-route-"),
      );
      const wsRoot = await fs.realpath(
        await fs
          .mkdir(path.join(tmpBase, "ws"), { recursive: true })
          .then(() => path.join(tmpBase, "ws")),
      );
      const outsideDir = await fs.realpath(
        await fs
          .mkdir(path.join(tmpBase, "outside"), { recursive: true })
          .then(() => path.join(tmpBase, "outside")),
      );

      let allowOutside = false;
      let forkCounter = 0;
      let nextForkError: Error | undefined;
      const sessions = new Map<string, UnifiedSession>();
      const baseCaps = {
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
      };
      sessions.set("src-in-ws", {
        id: "codex:src-in-ws",
        agentId: "codex",
        nativeId: "src-in-ws",
        title: "Workspace session",
        cwd: wsRoot,
        source: "cli",
        controlMode: "discovered",
        status: "idle",
        capabilities: baseCaps,
        createdAt: "2026-12-11T10:00:00.000Z",
        updatedAt: "2026-12-11T10:01:00.000Z",
      });
      sessions.set("src-outside", {
        id: "codex:src-outside",
        agentId: "codex",
        nativeId: "src-outside",
        title: "Outside session",
        cwd: outsideDir,
        source: "cli",
        controlMode: "discovered",
        status: "idle",
        capabilities: baseCaps,
        createdAt: "2026-12-11T10:00:00.000Z",
        updatedAt: "2026-12-11T10:01:00.000Z",
      });

      let nowMs = 1_700_000_000_000;
      const hub = new SessionHub(
        [
          {
            id: "codex",
            async probe() {
              return {
                id: "codex",
                displayName: "Codex",
                installed: true,
                storageReadable: true,
                sessionCount: sessions.size,
                capabilities: baseCaps,
                warnings: [],
              };
            },
            async listSessions() {
              // Exclude outside session from top-50 recent list to test boundary denial.
              return [sessions.get("src-in-ws")!];
            },
            async getSession(nativeId) {
              return sessions.get(nativeId);
            },
            async getEvents() {
              return [];
            },
            async forkSession(nativeId, input) {
              if (nextForkError) {
                const err = nextForkError;
                nextForkError = undefined;
                throw err;
              }
              forkCounter += 1;
              const childNative = `fork-${forkCounter}`;
              const child: UnifiedSession = {
                id: `codex:${childNative}`,
                agentId: "codex",
                nativeId: childNative,
                title: input.title ?? `Fork ${forkCounter}`,
                cwd: input.canonicalCwd,
                source: "cli",
                controlMode: "discovered",
                status: "idle",
                forkedFrom: `codex:${nativeId}`,
                capabilities: baseCaps,
                createdAt: "2026-12-11T10:02:00.000Z",
                updatedAt: "2026-12-11T10:02:00.000Z",
              };
              sessions.set(childNative, child);
              return child;
            },
            startWatching() {},
            stopWatching() {},
          },
        ],
        { now: () => nowMs },
      );

      const webDir = path.join(tmpBase, "web");
      await fs.mkdir(webDir, { recursive: true });
      await fs.writeFile(path.join(webDir, "index.html"), "<html></html>");

      const server = new ProxyServer(
        23333,
        { extensionPath: process.cwd() } as vscode.ExtensionContext,
        {
          webDistDir: webDir,
          sessionHub: hub,
          getWorkspaceFolders: () => [{ name: "workspace-a", path: wsRoot }],
          getAllowOutsideWorkspaceAccess: () => allowOutside,
        },
      );
      server.setAdminApiKey(ADMIN);
      const app = (server as unknown as { app: OpenAPIHono }).app;

      const adminHeaders = {
        Authorization: `Bearer ${ADMIN}`,
        "Content-Type": "application/json",
      };

      try {
        // 1. Unauthenticated -> 401
        const unauth = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Asrc-in-ws/fork",
          { method: "POST" },
        );
        assert.strictEqual(unauth.status, 401);

        // 2. Empty body WITHOUT Content-Type succeeds -> 201
        const emptyNoHeader = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Asrc-in-ws/fork",
          {
            method: "POST",
            headers: { Authorization: `Bearer ${ADMIN}` },
          },
        );
        assert.strictEqual(emptyNoHeader.status, 201);
        const body1 = (await emptyNoHeader.json()) as {
          session: UnifiedSession;
          forkedFrom: string;
        };
        assert.strictEqual(body1.forkedFrom, "codex:src-in-ws");
        assert.strictEqual(body1.session.forkedFrom, "codex:src-in-ws");

        // 3. Empty body WITH Content-Type: application/json succeeds -> 201
        const emptyWithHeader = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Asrc-in-ws/fork",
          {
            method: "POST",
            headers: adminHeaders,
          },
        );
        assert.strictEqual(emptyWithHeader.status, 201);

        // 4. Outside-workspace session rejected with 403 workspace_forbidden
        const outsideRes = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Asrc-outside/fork",
          {
            method: "POST",
            headers: adminHeaders,
            body: "{}",
          },
        );
        assert.strictEqual(outsideRes.status, 403);
        const outsideJson = (await outsideRes.json()) as { code?: string };
        assert.strictEqual(outsideJson.code, "workspace_forbidden");

        // 5. Idempotency: identical clientRequestId replays same child; mismatched title -> 409
        const idemFirst = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Asrc-in-ws/fork",
          {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
              title: "Branch A",
              clientRequestId: "fork-req-idem-0001",
            }),
          },
        );
        assert.strictEqual(idemFirst.status, 201);
        const idemBody1 = (await idemFirst.json()) as {
          session: UnifiedSession;
        };

        const idemReplay = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Asrc-in-ws/fork",
          {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
              title: "Branch A",
              clientRequestId: "fork-req-idem-0001",
            }),
          },
        );
        assert.strictEqual(idemReplay.status, 201);
        const idemBody2 = (await idemReplay.json()) as {
          session: UnifiedSession;
        };
        assert.strictEqual(idemBody2.session.id, idemBody1.session.id);

        const idemMismatch = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Asrc-in-ws/fork",
          {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
              title: "Branch B",
              clientRequestId: "fork-req-idem-0001",
            }),
          },
        );
        assert.strictEqual(idemMismatch.status, 409);

        // 6. Uncertain error preserves sessionId in 503 response and blocks retry with 409 + sessionId
        nextForkError = new AgentControlError(
          "runtime_unavailable",
          "Fork helper exit timed out",
          { uncertainDispatch: true, sessionId: "codex:uncertain-fork-9" },
        );
        const uncRes = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Asrc-in-ws/fork",
          {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({ clientRequestId: "fork-req-unc-0002" }),
          },
        );
        assert.strictEqual(uncRes.status, 503);
        const uncBody = (await uncRes.json()) as { sessionId?: string };
        assert.strictEqual(uncBody.sessionId, "codex:uncertain-fork-9");

        const uncRetry = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Asrc-in-ws/fork",
          {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({ clientRequestId: "fork-req-unc-0002" }),
          },
        );
        assert.strictEqual(uncRetry.status, 409);
        const uncRetryBody = (await uncRetry.json()) as {
          code?: string;
          sessionId?: string;
        };
        assert.strictEqual(uncRetryBody.code, "idempotency_conflict");
        assert.strictEqual(uncRetryBody.sessionId, "codex:uncertain-fork-9");

        // 6b. Idempotency replay & uncertain 409 still succeed even after the source session is deleted.
        const savedSource = sessions.get("src-in-ws")!;
        sessions.delete("src-in-ws");
        const replayAfterSourceDeleted = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Asrc-in-ws/fork",
          {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
              title: "Branch A",
              clientRequestId: "fork-req-idem-0001",
            }),
          },
        );
        assert.strictEqual(replayAfterSourceDeleted.status, 201);
        assert.strictEqual(
          (
            (await replayAfterSourceDeleted.json()) as {
              session: UnifiedSession;
            }
          ).session.id,
          idemBody1.session.id,
        );

        const uncRetryAfterSourceDeleted = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Asrc-in-ws/fork",
          {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({ clientRequestId: "fork-req-unc-0002" }),
          },
        );
        assert.strictEqual(uncRetryAfterSourceDeleted.status, 409);
        assert.strictEqual(
          ((await uncRetryAfterSourceDeleted.json()) as { sessionId?: string })
            .sessionId,
          "codex:uncertain-fork-9",
        );
        sessions.set("src-in-ws", savedSource);

        // 6c. Chunked request (>1024 bytes without Content-Length) passes through cleanly without tee deadlock.
        const largeChunkedPayload = JSON.stringify({
          title: "Chunked branch",
          clientRequestId: "fork-chunked-0003",
        });
        const paddedJson = `${" ".repeat(1200)}${largeChunkedPayload}`;
        const chunkedStream = new ReadableStream<Uint8Array>({
          start(controller) {
            const bytes = Buffer.from(paddedJson, "utf8");
            controller.enqueue(bytes.subarray(0, 600));
            controller.enqueue(bytes.subarray(600, 1100));
            controller.enqueue(bytes.subarray(1100));
            controller.close();
          },
        });
        const chunkedRes = await app.request(
          new Request(
            "http://localhost:23333/api/v1/sessions/codex%3Asrc-in-ws/fork",
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${ADMIN}`,
                "Content-Type": "application/json",
              },
              body: chunkedStream,
              duplex: "half",
            } as RequestInit,
          ),
        );
        assert.strictEqual(chunkedRes.status, 201);
        assert.strictEqual(
          ((await chunkedRes.json()) as { session: UnifiedSession }).session
            .title,
          "Chunked branch",
        );

        // 7. Unknown session -> 404
        const notFound = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Adoes-not-exist/fork",
          { method: "POST", headers: adminHeaders, body: "{}" },
        );
        assert.strictEqual(notFound.status, 404);

        // 8. allowOutside = true permits outside-workspace fork
        allowOutside = true;
        const outsideNowAllowed = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Asrc-outside/fork",
          { method: "POST", headers: adminHeaders, body: "{}" },
        );
        assert.strictEqual(outsideNowAllowed.status, 201);
        nowMs += 1000;
      } finally {
        hub.dispose();
        await fs.rm(tmpBase, { recursive: true, force: true });
      }
    });

    test("DELETE /api/v1/sessions/:id validates auth, maps control errors (404/409/504), enforces ownerNodeId on peer-scoped deletes, and cleans up pins best-effort", async () => {
      const tmpBase = await fs.mkdtemp(
        path.join(os.tmpdir(), "am-podium-delete-route-"),
      );
      const { hub } = createControllableHub();
      const driver = hub.getDriver("codex")!;
      let deleteError: Error | undefined;
      let deleted = false;
      const deletedIds: string[] = [];

      const origGetSession = driver.getSession.bind(driver);
      driver.getSession = async (nativeId: string) =>
        deleted ? undefined : origGetSession(nativeId);
      driver.deleteSession = async (nativeId: string) => {
        if (deleteError) {
          throw deleteError;
        }
        if (nativeId !== "demo" || deleted) {
          throw new AgentControlError("session_not_found", "Session not found");
        }
        deleted = true;
        deletedIds.push(nativeId);
      };

      const { proxy, app } = createServer(webDir, hub);
      proxy.setAdminApiKey(ADMIN);
      const adminHeaders = {
        Authorization: `Bearer ${ADMIN}`,
      };

      try {
        // 1. Unauthenticated DELETE returns 401.
        const unauth = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo",
          { method: "DELETE" },
        );
        assert.strictEqual(unauth.status, 401);

        // 2. Peer-scoped DELETE without ownerNodeId fails closed with 400 invalid_request.
        const peerMissingOwner = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo",
          {
            method: "DELETE",
            headers: { ...adminHeaders, "X-AM-Peer-Hop": "1" },
          },
        );
        assert.strictEqual(peerMissingOwner.status, 400);
        assert.strictEqual(
          ((await peerMissingOwner.json()) as { code?: string }).code,
          "invalid_request",
        );

        // 3. Error code mappings: 409 session_busy, 409 turn_in_progress, 504 endpoint_outcome_unknown, 404 session_not_found.
        deleteError = new AgentControlError("session_busy", "Open elsewhere");
        const busy = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo",
          { method: "DELETE", headers: adminHeaders },
        );
        assert.strictEqual(busy.status, 409);

        deleteError = new AgentControlError("turn_in_progress", "Running");
        const running = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo",
          { method: "DELETE", headers: adminHeaders },
        );
        assert.strictEqual(running.status, 409);

        deleteError = new AgentControlError(
          "endpoint_outcome_unknown",
          "Timed out",
        );
        const uncertain = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo",
          { method: "DELETE", headers: adminHeaders },
        );
        assert.strictEqual(uncertain.status, 504);
        assert.strictEqual(
          ((await uncertain.json()) as { code?: string }).code,
          "endpoint_outcome_unknown",
        );

        deleteError = undefined;
        const notFound = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Amissing",
          { method: "DELETE", headers: adminHeaders },
        );
        assert.strictEqual(notFound.status, 404);

        // 4. Local DELETE succeeds with 200 and emits deleted: true on global SSE.
        const ok = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Ademo",
          { method: "DELETE", headers: adminHeaders },
        );
        assert.strictEqual(ok.status, 200);
        assert.deepStrictEqual(await ok.json(), {
          deleted: true,
          sessionId: "codex:demo",
        });
        assert.deepStrictEqual(deletedIds, ["demo"]);

        // 5. Unwritable/corrupt podium.json must not turn a committed local DELETE into an error.
        const corruptHome = path.join(tmpBase, "corrupt-prefs-home");
        await fs.mkdir(path.join(corruptHome, ".agent-maestro"), {
          recursive: true,
        });
        await fs.writeFile(
          path.join(corruptHome, ".agent-maestro", "podium.json"),
          "{corrupt-json",
          "utf8",
        );
        deleted = false;
        const isolatedApp = new OpenAPIHono();
        registerPodiumRoutes(isolatedApp, {
          hub,
          getHomedir: () => corruptHome,
        });
        const okDespitePrefsFailure = await isolatedApp.request(
          "http://localhost:23333/sessions/codex%3Ademo",
          { method: "DELETE" },
        );
        assert.strictEqual(okDespitePrefsFailure.status, 200);
        assert.deepStrictEqual(await okDespitePrefsFailure.json(), {
          deleted: true,
          sessionId: "codex:demo",
        });
      } finally {
        hub.dispose();
        await fs.rm(tmpBase, { recursive: true, force: true });
      }
    });

    test("Session queue routes (all 7 endpoints), Host SSE replay before replay_complete, Codex async SSE after replay_complete, and /health direct-loopback owner header", async () => {
      const tmpQueueHome = await fs.mkdtemp(
        path.join(os.tmpdir(), "am-podium-queue-routes-"),
      );
      let claudeTurnFinished:
        | ((ev: import("../../agents/types").TurnFinishedEvent) => void)
        | undefined;
      let claudeRunning = true;
      const claudeSent: string[] = [];

      const claudeSession: UnifiedSession = {
        id: "claude:q-demo",
        agentId: "claude",
        nativeId: "q-demo",
        title: "Claude Queue Demo",
        cwd: "/workspace/demo",
        source: "cli",
        controlMode: "managed",
        status: "running",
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
        createdAt: "2026-12-09T00:00:00.000Z",
        updatedAt: "2026-12-09T00:01:00.000Z",
      };

      const claudeDriver: AgentDriver = {
        id: "claude",
        async probe() {
          return {
            id: "claude",
            displayName: "Claude Code",
            installed: true,
            storageReadable: true,
            sessionCount: 1,
            capabilities: claudeSession.capabilities,
            warnings: [],
          };
        },
        async listSessions() {
          return [
            { ...claudeSession, status: claudeRunning ? "running" : "idle" },
          ];
        },
        async getSession(nativeId) {
          return nativeId === "q-demo"
            ? { ...claudeSession, status: claudeRunning ? "running" : "idle" }
            : undefined;
        },
        async getEvents(nativeId, afterSeq = 0) {
          if (nativeId !== "q-demo") {
            return [];
          }
          const evs: UnifiedEvent[] = [
            {
              seq: 1,
              ts: "2026-12-09T00:00:01.000Z",
              type: "user_message",
              id: "u1",
              text: "Start",
            },
          ];
          return evs.filter((e) => e.seq > afterSeq);
        },
        hasActiveManagedTurn(nativeId) {
          return nativeId === "q-demo" && claudeRunning;
        },
        setOnTurnFinished(cb) {
          claudeTurnFinished = cb;
        },
        async sendMessage(_nativeId, input) {
          claudeSent.push(input.text);
          claudeRunning = true;
          return { action: "started", turnId: `t-${claudeSent.length}` };
        },
        async interruptTurn() {
          claudeRunning = false;
        },
        startWatching() {},
        stopWatching() {},
      };

      const codexSession: UnifiedSession = {
        id: "codex:q-native",
        agentId: "codex",
        nativeId: "q-native",
        title: "Codex Native Queue",
        cwd: "/workspace/demo",
        source: "cli",
        controlMode: "discovered",
        status: "idle",
        capabilities: {
          discoverSessions: true,
          liveTail: true,
          sendMessage: true,
          steerTurn: true,
          queueMessage: true,
          approveInteraction: true,
          interruptTurn: true,
          forkSession: false,
          renameSession: true,
          configureSession: true,
          createSession: true,
        },
        createdAt: "2026-12-09T00:00:00.000Z",
        updatedAt: "2026-12-09T00:01:00.000Z",
      };
      let emitCodexStreamEvent:
        | ((
            nativeId: string,
            streamEvent: import("../../agents/types").SessionStreamEvent,
          ) => void)
        | undefined;
      const codexDriver: AgentDriver = {
        id: "codex",
        async probe() {
          return {
            id: "codex",
            displayName: "Codex",
            installed: true,
            storageReadable: true,
            sessionCount: 1,
            capabilities: codexSession.capabilities,
            warnings: [],
          };
        },
        async listSessions() {
          return [codexSession];
        },
        async getSession(nativeId) {
          return nativeId === "q-native" ? codexSession : undefined;
        },
        async getEvents(nativeId, afterSeq = 0) {
          return nativeId === "q-native" && afterSeq === 0
            ? [
                {
                  seq: 1,
                  ts: "2026-12-09T00:00:01.000Z",
                  type: "user_message",
                  id: "cu1",
                  text: "Codex prompt",
                },
              ]
            : [];
        },
        async getSessionQueue() {
          await new Promise((r) => setTimeout(r, 15));
          return {
            sessionId: "codex:q-native",
            backend: "native",
            generation: "gen-codex",
            revision: 1,
            items: [
              {
                id: "cx-1",
                text: "Queued in Codex",
                status: "queued",
                createdAt: "2026-12-09T00:00:02.000Z",
                updatedAt: "2026-12-09T00:00:02.000Z",
                editable: true,
              },
            ],
            paused: true,
            pauseReason: "native_resumes_on_load",
            canResume: true,
            writable: true,
            canEnqueue: false,
          };
        },
        startWatching(_onSession, onEvent) {
          emitCodexStreamEvent = onEvent;
        },
        stopWatching() {
          emitCodexStreamEvent = undefined;
        },
      };

      const hub = new SessionHub([claudeDriver, codexDriver], {
        idleGraceMs: 0,
        queueHome: tmpQueueHome,
      });
      await hub.armQueueManager(23333);
      const { proxy, app } = createServer(webDir, hub);
      proxy.setAdminApiKey(ADMIN);
      const headers = {
        Authorization: `Bearer ${ADMIN}`,
        "Content-Type": "application/json",
      };

      try {
        // 1. /health emits x-agent-maestro-queue-owner on direct loopback ONLY,
        //    never on proxy-forwarded requests, while body stays strictly { name: "Agent Maestro" }.
        const directHealth = await localRequest(app, "/health");
        assert.strictEqual(directHealth.status, 200);
        assert.deepStrictEqual(await directHealth.json(), {
          name: "Agent Maestro",
        });
        assert.strictEqual(
          directHealth.headers.get("x-agent-maestro-queue-owner"),
          hub.queueOwnerId,
        );

        const forwardedHealth = await localRequest(app, "/health", {
          headers: { "x-forwarded-for": "203.0.113.5" },
        });
        assert.strictEqual(forwardedHealth.status, 200);
        assert.deepStrictEqual(await forwardedHealth.json(), {
          name: "Agent Maestro",
        });
        assert.strictEqual(
          forwardedHealth.headers.get("x-agent-maestro-queue-owner"),
          null,
        );

        // 2. All 7 queue REST routes on Host-backed Claude session.
        const getEmpty = await app.request(
          "http://localhost:23333/api/v1/sessions/claude%3Aq-demo/queue",
          { headers },
        );
        assert.strictEqual(getEmpty.status, 200);
        assert.strictEqual(
          ((await getEmpty.json()) as { items: unknown[] }).items.length,
          0,
        );

        const enq1 = await app.request(
          "http://localhost:23333/api/v1/sessions/claude%3Aq-demo/queue",
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              text: "First follow-up",
              clientRequestId: "req-route-1",
            }),
          },
        );
        assert.strictEqual(enq1.status, 201);
        const enq1Body = (await enq1.json()) as {
          item: { id: string; text: string };
          queue: { items: Array<{ id: string }> };
        };
        assert.strictEqual(enq1Body.item.text, "First follow-up");

        // Idempotent retry returns 200 (not 201) with the exact same item.
        const enq1Dup = await app.request(
          "http://localhost:23333/api/v1/sessions/claude%3Aq-demo/queue",
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              text: "First follow-up",
              clientRequestId: "req-route-1",
            }),
          },
        );
        assert.strictEqual(enq1Dup.status, 200);
        const enq1DupBody = (await enq1Dup.json()) as {
          item: { id: string };
        };
        assert.strictEqual(enq1DupBody.item.id, enq1Body.item.id);

        const enq2 = await app.request(
          "http://localhost:23333/api/v1/sessions/claude%3Aq-demo/queue",
          {
            method: "POST",
            headers,
            body: JSON.stringify({ text: "Second follow-up" }),
          },
        );
        assert.strictEqual(enq2.status, 201);
        const enq2Body = (await enq2.json()) as {
          item: { id: string };
          queue: { items: Array<{ id: string }> };
        };

        // PATCH edit
        const patched = await app.request(
          `http://localhost:23333/api/v1/sessions/claude%3Aq-demo/queue/${encodeURIComponent(enq1Body.item.id)}`,
          {
            method: "PATCH",
            headers,
            body: JSON.stringify({ text: "First edited" }),
          },
        );
        assert.strictEqual(patched.status, 200);
        assert.strictEqual(
          ((await patched.json()) as { item: { text: string } }).item.text,
          "First edited",
        );

        // PATCH missing item -> 404 queue_item_not_found
        const patchMissing = await app.request(
          "http://localhost:23333/api/v1/sessions/claude%3Aq-demo/queue/no-such-item",
          {
            method: "PATCH",
            headers,
            body: JSON.stringify({ text: "Nope" }),
          },
        );
        assert.strictEqual(patchMissing.status, 404);
        assert.strictEqual(
          ((await patchMissing.json()) as { code?: string }).code,
          "queue_item_not_found",
        );

        // POST reorder (valid + invalid mismatch -> 409 queue_conflict)
        const badReorder = await app.request(
          "http://localhost:23333/api/v1/sessions/claude%3Aq-demo/queue/reorder",
          {
            method: "POST",
            headers,
            body: JSON.stringify({ itemIds: [enq1Body.item.id] }),
          },
        );
        assert.strictEqual(badReorder.status, 409);
        assert.strictEqual(
          ((await badReorder.json()) as { code?: string }).code,
          "queue_conflict",
        );

        const reordered = await app.request(
          "http://localhost:23333/api/v1/sessions/claude%3Aq-demo/queue/reorder",
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              itemIds: [enq2Body.item.id, enq1Body.item.id],
            }),
          },
        );
        assert.strictEqual(reordered.status, 200);
        assert.deepStrictEqual(
          (
            (await reordered.json()) as {
              queue: { items: Array<{ id: string }> };
            }
          ).queue.items.map((i) => i.id),
          [enq2Body.item.id, enq1Body.item.id],
        );

        // 3. Host SSE stream emits cached `queue_state` (without `id:`) BEFORE `replay_complete`.
        const hostSseAbort = new AbortController();
        const hostSseRes = await app.request(
          "http://localhost:23333/api/v1/sessions/claude%3Aq-demo/events?stream=1",
          {
            headers: {
              Authorization: `Bearer ${ADMIN}`,
              Accept: "text/event-stream",
            },
            signal: hostSseAbort.signal,
          },
        );
        assert.strictEqual(hostSseRes.status, 200);
        const hostReader = hostSseRes.body!.getReader();
        const hostDecoder = new TextDecoder();
        let hostText = "";
        while (!hostText.includes("event: replay_complete")) {
          const chunk = await hostReader.read();
          if (chunk.done) {
            break;
          }
          hostText += hostDecoder.decode(chunk.value, { stream: true });
        }
        hostSseAbort.abort();
        await hostReader.cancel().catch(() => undefined);

        const queueStatePos = hostText.indexOf("event: queue_state");
        const replayCompletePos = hostText.indexOf("event: replay_complete");
        assert.ok(
          queueStatePos >= 0 && queueStatePos < replayCompletePos,
          `Host queue_state must arrive before replay_complete:\n${hostText}`,
        );
        const queueFrame = hostText
          .split("\n\n")
          .find((f) => f.includes("event: queue_state"));
        assert.ok(
          queueFrame &&
            !queueFrame.includes("\nid:") &&
            !queueFrame.startsWith("id:"),
          "queue_state SSE frame must not carry a transcript seq id",
        );

        // 4. Codex native SSE stream emits `replay_complete` FIRST, then async `queue_state`.
        const codexSseAbort = new AbortController();
        const codexSseRes = await app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Aq-native/events?stream=1",
          {
            headers: {
              Authorization: `Bearer ${ADMIN}`,
              Accept: "text/event-stream",
            },
            signal: codexSseAbort.signal,
          },
        );
        assert.strictEqual(codexSseRes.status, 200);
        const codexReader = codexSseRes.body!.getReader();
        const codexDecoder = new TextDecoder();
        let codexText = "";
        const deadline = Date.now() + 2000;
        while (
          !codexText.includes("event: queue_state") &&
          Date.now() < deadline
        ) {
          const chunk = await codexReader.read();
          if (chunk.done) {
            break;
          }
          codexText += codexDecoder.decode(chunk.value, { stream: true });
        }
        codexSseAbort.abort();
        await codexReader.cancel().catch(() => undefined);
        const cxReplayPos = codexText.indexOf("event: replay_complete");
        const cxQueuePos = codexText.indexOf("event: queue_state");
        assert.ok(
          cxReplayPos >= 0 && cxQueuePos > cxReplayPos,
          `Codex async queue_state must arrive AFTER replay_complete:\n${codexText}`,
        );

        // 5. Turn fails -> pauses queue -> POST /queue/resume resumes and dispatches head item.
        claudeRunning = false;
        claudeTurnFinished?.({
          nativeId: "q-demo",
          outcome: "failed",
          reason: "rate limit",
        });
        await hub.waitForHostQueueIdle();

        const pausedRes = await app.request(
          "http://localhost:23333/api/v1/sessions/claude%3Aq-demo/queue",
          { headers },
        );
        const pausedSnap = (await pausedRes.json()) as {
          paused: boolean;
          pauseReason?: string;
        };
        assert.strictEqual(pausedSnap.paused, true);
        assert.strictEqual(pausedSnap.pauseReason, "turn_failed");

        // POST /queue/resume with omitted body & no Content-Type header works cleanly.
        const resumeRes = await app.request(
          "http://localhost:23333/api/v1/sessions/claude%3Aq-demo/queue/resume",
          {
            method: "POST",
            headers: { Authorization: `Bearer ${ADMIN}` },
          },
        );
        assert.strictEqual(resumeRes.status, 200);
        const resumeJson = (await resumeRes.json()) as {
          queue: { sessionId: string; paused: boolean };
        };
        assert.strictEqual(resumeJson.queue.sessionId, "claude:q-demo");
        assert.strictEqual(resumeJson.queue.paused, false);
        await hub.waitForHostQueueIdle();
        assert.deepStrictEqual(claudeSent, ["Second follow-up"]);

        // 6. DELETE single item + DELETE clear remaining (wrapped in `{ queue }`).
        const delOne = await app.request(
          `http://localhost:23333/api/v1/sessions/claude%3Aq-demo/queue/${encodeURIComponent(enq1Body.item.id)}`,
          { method: "DELETE", headers },
        );
        assert.strictEqual(delOne.status, 200);
        assert.strictEqual(
          ((await delOne.json()) as { queue: { items: unknown[] } }).queue.items
            .length,
          0,
        );

        const enq3 = await app.request(
          "http://localhost:23333/api/v1/sessions/claude%3Aq-demo/queue",
          {
            method: "POST",
            headers,
            body: JSON.stringify({ text: "To be cleared" }),
          },
        );
        assert.strictEqual(enq3.status, 201);
        const cleared = await app.request(
          "http://localhost:23333/api/v1/sessions/claude%3Aq-demo/queue",
          { method: "DELETE", headers },
        );
        assert.strictEqual(cleared.status, 200);
        assert.strictEqual(
          ((await cleared.json()) as { queue: { items: unknown[] } }).queue
            .items.length,
          0,
        );

        // 7. Reconnecting SSE on an empty Host queue STILL emits an authoritative empty
        //    `queue_state` before `replay_complete` so tabs clear stale drained items.
        const emptySseAbort = new AbortController();
        const emptySseRes = await app.request(
          "http://localhost:23333/api/v1/sessions/claude%3Aq-demo/events?stream=1",
          {
            headers: {
              Authorization: `Bearer ${ADMIN}`,
              Accept: "text/event-stream",
            },
            signal: emptySseAbort.signal,
          },
        );
        assert.strictEqual(emptySseRes.status, 200);
        const emptyReader = emptySseRes.body!.getReader();
        const emptyDecoder = new TextDecoder();
        let emptyText = "";
        while (!emptyText.includes("event: replay_complete")) {
          const chunk = await emptyReader.read();
          if (chunk.done) {
            break;
          }
          emptyText += emptyDecoder.decode(chunk.value, { stream: true });
        }
        emptySseAbort.abort();
        await emptyReader.cancel().catch(() => undefined);
        assert.ok(
          emptyText.includes("event: queue_state") &&
            emptyText.includes('"items":[]'),
          `Empty Host SSE reconnect must emit authoritative empty queue_state:\n${emptyText}`,
        );

        // 8. Round 2 fixes:
        //    (a) Concurrent duplicate native POST /queue returns 201 for first and 200 for joined caller.
        let releaseNativeAdd!: () => void;
        let nativeAddCalls = 0;
        codexDriver.enqueueSessionMessage = async (_nativeId, input) => {
          nativeAddCalls += 1;
          await new Promise<void>((resolve) => {
            releaseNativeAdd = resolve;
          });
          const item = {
            id: "cx-idem-1",
            text: input.text,
            status: "queued" as const,
            createdAt: "2026-12-09T00:00:03.000Z",
            updatedAt: "2026-12-09T00:00:03.000Z",
            editable: true,
          };
          return {
            item,
            queue: {
              sessionId: "codex:q-native",
              backend: "native" as const,
              generation: "gen-codex",
              revision: 2,
              items: [item],
              paused: false,
              canResume: true,
              writable: true,
              canEnqueue: true,
            },
          };
        };
        const concurrentReq1 = app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Aq-native/queue",
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              text: "Concurrent native msg",
              clientRequestId: "cx-concurrent-req-1",
            }),
          },
        );
        const concurrentReq2 = app.request(
          "http://localhost:23333/api/v1/sessions/codex%3Aq-native/queue",
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              text: "Concurrent native msg",
              clientRequestId: "cx-concurrent-req-1",
            }),
          },
        );
        await new Promise((r) => setTimeout(r, 15));
        releaseNativeAdd();
        const [cRes1, cRes2] = await Promise.all([
          concurrentReq1,
          concurrentReq2,
        ]);
        assert.strictEqual(nativeAddCalls, 1);
        assert.deepStrictEqual(
          [cRes1.status, cRes2.status].sort((a, b) => a - b),
          [200, 201],
          "concurrent duplicate native POST /queue must return 201 for initiator and 200 for joined caller",
        );

        //    (b) Host SSE reconnect refreshes asynchronously from shared disk store
        //        when a peer host wrote a newer queue after this Host's cache lagged!
        const { PodiumQueueStore } =
          await import("../../server/utils/podiumQueueStore");
        const sharedStore = new PodiumQueueStore(tmpQueueHome);
        await sharedStore.update((state) => {
          state.sessions["claude:q-demo"] = {
            paused: true,
            pauseReason: "restarted",
            updatedAt: "2026-12-29T12:10:00.000Z",
            items: [
              {
                id: "q_peer_disk_1",
                text: "Written by peer host on disk",
                status: "queued",
                createdAt: "2026-12-29T12:10:00.000Z",
                updatedAt: "2026-12-29T12:10:00.000Z",
              },
            ],
          };
          return { changed: true, result: undefined };
        });

        const refreshSseAbort = new AbortController();
        const refreshSseRes = await app.request(
          "http://localhost:23333/api/v1/sessions/claude%3Aq-demo/events?stream=1",
          {
            headers: {
              Authorization: `Bearer ${ADMIN}`,
              Accept: "text/event-stream",
            },
            signal: refreshSseAbort.signal,
          },
        );
        assert.strictEqual(refreshSseRes.status, 200);
        const refreshReader = refreshSseRes.body!.getReader();
        const refreshDecoder = new TextDecoder();
        let refreshText = "";
        const refreshDeadline = Date.now() + 2000;
        while (
          !refreshText.includes("q_peer_disk_1") &&
          Date.now() < refreshDeadline
        ) {
          const chunk = await refreshReader.read();
          if (chunk.done) {
            break;
          }
          refreshText += refreshDecoder.decode(chunk.value, { stream: true });
        }
        refreshSseAbort.abort();
        await refreshReader.cancel().catch(() => undefined);
        const replayIdx = refreshText.indexOf("event: replay_complete");
        const freshIdx = refreshText.indexOf("q_peer_disk_1");
        assert.ok(
          replayIdx >= 0 && freshIdx > replayIdx,
          `Host SSE reconnect must emit async disk-refreshed queue_state after replay_complete:\n${refreshText}`,
        );

        //    (c) Async native `queue_state` arriving while `drainBuffer()` is slicing
        //        an oversized (>2 MiB) live event must be buffered rather than interleaved
        //        inside unfinished JSON slices!
        const origCodexGetEvents = codexDriver.getEvents;
        const origCodexGetQueue = codexDriver.getSessionQueue;
        const oversizedText = "X".repeat(2_200_000);
        codexDriver.getEvents = async (nativeId, afterSeq = 0) => {
          if (nativeId !== "q-native" || afterSeq !== 0) {
            return [];
          }
          // Emit a >2 MiB live event during snapshot read so it lands in `liveBuffer`
          // and must be sliced across multiple async writes inside `drainBuffer()`.
          emitCodexStreamEvent?.("q-native", {
            kind: "event",
            event: {
              seq: 2,
              ts: "2026-12-29T00:00:02.000Z",
              type: "assistant_text",
              id: "ca-big",
              text: oversizedText,
            },
          });
          return [
            {
              seq: 1,
              ts: "2026-12-29T00:00:01.000Z",
              type: "user_message",
              id: "cu1",
              text: "Codex prompt",
            },
          ];
        };
        // Resolve `getSessionQueue` immediately (microtask) so it races the sliced
        // `writeChunkWithBackpressure` loop inside `drainBuffer()`.
        codexDriver.getSessionQueue = async () => ({
          sessionId: "codex:q-native",
          backend: "native",
          generation: "gen-codex",
          revision: 9,
          items: [
            {
              id: "cx-no-corrupt",
              text: "Queued without corrupting sliced SSE frame",
              status: "queued",
              createdAt: "2026-12-29T00:00:03.000Z",
              updatedAt: "2026-12-29T00:00:03.000Z",
              editable: true,
            },
          ],
          paused: false,
          canResume: true,
          writable: true,
          canEnqueue: true,
        });
        try {
          const sliceAbort = new AbortController();
          const sliceRes = await app.request(
            "http://localhost:23333/api/v1/sessions/codex%3Aq-native/events?stream=1",
            {
              headers: {
                Authorization: `Bearer ${ADMIN}`,
                Accept: "text/event-stream",
              },
              signal: sliceAbort.signal,
            },
          );
          assert.strictEqual(sliceRes.status, 200);
          const sliceReader = sliceRes.body!.getReader();
          const sliceDecoder = new TextDecoder();
          let sliceText = "";
          const sliceDeadline = Date.now() + 5000;
          while (
            (!sliceText.includes("cx-no-corrupt") ||
              !sliceText.includes("ca-big")) &&
            Date.now() < sliceDeadline
          ) {
            const chunk = await sliceReader.read();
            if (chunk.done) {
              break;
            }
            sliceText += sliceDecoder.decode(chunk.value, { stream: true });
          }
          sliceAbort.abort();
          await sliceReader.cancel().catch(() => undefined);

          const frames = sliceText
            .split("\n\n")
            .map((f) => f.trim())
            .filter((f) => f && !f.startsWith(":"));
          let parsedBig = false;
          let parsedQueue = false;
          for (const frame of frames) {
            const eventLine = frame
              .split("\n")
              .find((l) => l.startsWith("event: "));
            const dataLine = frame
              .split("\n")
              .find((l) => l.startsWith("data: "));
            assert.ok(
              eventLine && dataLine,
              `Malformed SSE frame: ${frame.slice(0, 120)}`,
            );
            const parsed = JSON.parse(
              dataLine!.slice("data: ".length),
            ) as Record<string, unknown>;
            if (eventLine === "event: event" && parsed.id === "ca-big") {
              assert.strictEqual(
                (parsed.text as string).length,
                oversizedText.length,
              );
              parsedBig = true;
            }
            if (eventLine === "event: queue_state") {
              const items = parsed.items as Array<{ id: string }>;
              if (items.some((i) => i.id === "cx-no-corrupt")) {
                parsedQueue = true;
              }
            }
          }
          assert.strictEqual(
            parsedBig,
            true,
            "oversized sliced SSE event must parse cleanly",
          );
          assert.strictEqual(
            parsedQueue,
            true,
            "async queue_state frame must arrive intact after sliced drain",
          );
        } finally {
          codexDriver.getEvents = origCodexGetEvents;
          codexDriver.getSessionQueue = origCodexGetQueue;
        }
      } finally {
        await proxy.stop();
        await fs.rm(tmpQueueHome, { recursive: true, force: true });
      }
    });
  },
);
