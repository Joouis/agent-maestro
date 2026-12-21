import { OpenAPIHono } from "@hono/zod-openapi";
import * as assert from "assert";
import * as vscode from "vscode";

import { ProxyServer } from "../server/ProxyServer";
import {
  type ApiKeyState,
  type ApiKeys,
  checkAdminAccess,
  checkLlmAccess,
  createAnthropicAuthMiddleware,
  createGeminiAuthMiddleware,
  createOpenAIAuthMiddleware,
} from "../server/middleware/authMiddleware";
import { isOriginAllowed } from "../server/middleware/originMiddleware";
import {
  generateApiKey,
  validateAdminApiKey,
  validateLlmApiKey,
} from "../utils/apiKeys";
import { CONFIG_KEYS } from "../utils/config";
import { localRequest } from "./server/localRequest";

const LLM = "llm-key-0123456789";
const ADMIN = "admin-key-0123456789";

const unset: ApiKeyState = { status: "unset" };
const locked: ApiKeyState = { status: "locked" };
const set = (value: string): ApiKeyState => ({ status: "set", value });

const combos: Record<string, ApiKeys> = {
  none: { llm: unset, admin: unset },
  llmOnly: { llm: set(LLM), admin: unset },
  adminOnly: { llm: unset, admin: set(ADMIN) },
  both: { llm: set(LLM), admin: set(ADMIN) },
};

type Outcome = "ok" | 401 | 403 | 503;

function outcome(result: ReturnType<typeof checkAdminAccess>): Outcome {
  return result.ok ? "ok" : result.status;
}

/** Proxy instance whose keys and in-process Hono app are driven directly. */
function createProxy(secrets?: Partial<vscode.SecretStorage>) {
  const proxy = new ProxyServer(23333, {
    secrets,
  } as vscode.ExtensionContext);
  const app = (proxy as unknown as { app: OpenAPIHono }).app;
  return { proxy, app };
}

async function setCorsOrigins(origins: string[] | undefined): Promise<void> {
  await vscode.workspace
    .getConfiguration()
    .update(
      CONFIG_KEYS.PROXY_SERVER_CORS_ORIGINS,
      origins,
      vscode.ConfigurationTarget.Global,
    );
}

suite("API Authentication Test Suite", () => {
  suite("checkLlmAccess", () => {
    const cases: [string, (string | undefined)[], Outcome][] = [
      ["none", [], "ok"],
      ["none", ["anything"], "ok"],
      ["llmOnly", [LLM], "ok"],
      ["llmOnly", [ADMIN], 401],
      ["llmOnly", [], 401],
      ["adminOnly", [ADMIN], "ok"],
      ["adminOnly", [LLM], "ok"],
      ["both", [LLM], "ok"],
      ["both", [ADMIN], "ok"],
      ["both", ["wrong"], 401],
      ["both", [undefined], 401],
    ];
    for (const [combo, provided, expected] of cases) {
      test(`${combo} with ${JSON.stringify(provided)} -> ${expected}`, () => {
        assert.strictEqual(
          outcome(checkLlmAccess(combos[combo], provided, true)),
          expected,
        );
      });
    }

    test("distinguishes missing from invalid credentials", () => {
      const missing = checkLlmAccess(combos.llmOnly, [undefined]);
      const invalid = checkLlmAccess(combos.llmOnly, ["wrong"]);
      assert.ok(!missing.ok && missing.reason === "missing");
      assert.ok(!invalid.ok && invalid.reason === "invalid");
    });

    test("fails closed when either key is locked", () => {
      for (const keys of [
        { llm: locked, admin: unset },
        { llm: unset, admin: locked },
        { llm: set(LLM), admin: locked },
      ]) {
        assert.strictEqual(outcome(checkLlmAccess(keys, [LLM])), 503);
      }
    });
  });

  suite("checkAdminAccess", () => {
    const cases: [string, (string | undefined)[], Outcome][] = [
      ["none", [], "ok"],
      ["llmOnly", [LLM], "ok"],
      ["llmOnly", [], "ok"],
      ["adminOnly", [ADMIN], "ok"],
      ["adminOnly", [LLM], 401],
      ["adminOnly", [], 401],
      ["both", [ADMIN], "ok"],
      ["both", [LLM], 401],
      ["both", [undefined, ADMIN], "ok"],
      ["both", ["wrong", undefined], 401],
    ];
    for (const [combo, provided, expected] of cases) {
      test(`${combo} with ${JSON.stringify(provided)} -> ${expected}`, () => {
        assert.strictEqual(
          outcome(checkAdminAccess(combos[combo], provided, false, true)),
          expected,
        );
      });
    }

    test("fails closed when the Admin key is locked", () => {
      assert.strictEqual(
        outcome(checkAdminAccess({ llm: unset, admin: locked }, [ADMIN])),
        503,
      );
    });

    test("fails closed when only a locked LLM key could apply", () => {
      assert.strictEqual(
        outcome(checkAdminAccess({ llm: locked, admin: unset }, [])),
        503,
      );
    });

    test("a set Admin key still works when the LLM key is locked", () => {
      assert.strictEqual(
        outcome(checkAdminAccess({ llm: locked, admin: set(ADMIN) }, [ADMIN])),
        "ok",
      );
    });
  });

  suite("Proxy Server routes", () => {
    teardown(async () => {
      await setCorsOrigins(undefined);
    });

    // Empty handlers isolate the middleware; ProxyServer mounts the same
    // factories on these prefixes.
    const llmMiddlewares: [
      string,
      typeof createAnthropicAuthMiddleware,
      (key: string) => Record<string, string>,
    ][] = [
      [
        "Anthropic",
        createAnthropicAuthMiddleware,
        (key) => ({ "x-api-key": key }),
      ],
      [
        "OpenAI",
        createOpenAIAuthMiddleware,
        (key) => ({ authorization: `Bearer ${key}` }),
      ],
      [
        "Gemini",
        createGeminiAuthMiddleware,
        (key) => ({ "x-goog-api-key": key }),
      ],
    ];

    test("model credentials are independent for direct local clients across all three protocols", async () => {
      for (const [name, factory, header] of llmMiddlewares) {
        let keys = combos.none;
        const app = new OpenAPIHono();
        app.use(
          "*",
          factory(() => keys),
        );
        app.post("/model", (c) => c.text("ok"));
        const request = async (headers: Record<string, string> = {}) =>
          (await localRequest(app, "/model", { method: "POST", headers }))
            .status;
        const forwarded = { "X-Forwarded-Proto": "https" };
        assert.strictEqual(await request(), 200, name);
        assert.strictEqual(
          await request({ "x-real-ip": "192.0.2.3" }),
          403,
          name,
        );
        assert.strictEqual(await request(forwarded), 403, name);
        assert.strictEqual(
          await request({ origin: "http://localhost:5173" }),
          403,
          name,
        );
        assert.strictEqual(
          await request({ origin: "http://localhost" }),
          200,
          name,
        );
        assert.strictEqual(
          (await app.request("/model", { method: "POST" })).status,
          403,
          name,
        );
        keys = combos.adminOnly;
        assert.strictEqual(
          await request(header("local-placeholder")),
          200,
          name,
        );
        assert.strictEqual(await request(), 200, name);
        assert.strictEqual(await request(forwarded), 401, name);
        assert.strictEqual(
          await request({ ...forwarded, ...header(ADMIN) }),
          200,
          name,
        );
        keys = combos.both;
        assert.strictEqual(await request(), 401, name);
        assert.strictEqual(await request(header("wrong")), 401, name);
        assert.strictEqual(
          await request({ ...forwarded, ...header(LLM) }),
          200,
          name,
        );
        keys = { admin: locked, llm: unset };
        assert.strictEqual(await request(), 503, name);
      }
    });

    test("LLM routes accept either key in their native header", async () => {
      for (const [name, factory, header] of llmMiddlewares) {
        const app = new OpenAPIHono();
        app.use(
          "*",
          factory(() => combos.both),
        );
        app.post("/", (c) => c.text("ok"));
        const status = async (headers: Record<string, string>) =>
          (await app.request("/", { method: "POST", headers })).status;
        assert.strictEqual(await status(header(LLM)), 200, name);
        assert.strictEqual(await status(header(ADMIN)), 200, name);
        assert.strictEqual(await status(header("wrong")), 401, name);
        assert.strictEqual(await status({ "x-other": ADMIN }), 401, name);
      }
    });

    async function post(
      app: OpenAPIHono,
      route: string,
      headers: Record<string, string>,
    ) {
      return app.request(route, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: "{}",
      });
    }

    test("control routes follow the rules table", async () => {
      const { proxy, app } = createProxy();
      const info = (headers: Record<string, string> = {}) =>
        localRequest(app, "/openapi.json", { headers });

      assert.strictEqual((await info()).status, 200);

      proxy.setLlmApiKey(LLM);
      assert.strictEqual((await info()).status, 200);
      const forbidden = await app.request("/openapi.json", {
        headers: { authorization: `Bearer ${LLM}` },
      });
      assert.strictEqual(forbidden.status, 403);
      assert.match((await forbidden.json()).message, /Admin API Key/);

      proxy.setAdminApiKey(ADMIN);
      assert.strictEqual((await info()).status, 401);
      assert.strictEqual(
        (await info({ authorization: `Bearer ${LLM}` })).status,
        401,
      );
      assert.strictEqual(
        (await info({ authorization: `Bearer ${ADMIN}` })).status,
        200,
      );
      assert.strictEqual((await info({ "x-api-key": ADMIN })).status, 200);
      assert.strictEqual(
        (await app.request("/api/v1/info", { headers: { "x-api-key": LLM } }))
          .status,
        401,
      );
    });

    test("/health is public even with both keys and a foreign origin", async () => {
      const { proxy, app } = createProxy();
      proxy.setLlmApiKey(LLM);
      proxy.setAdminApiKey(ADMIN);
      const response = await app.request("/health", {
        headers: { origin: "https://evil.example" },
      });
      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual(await response.json(), { name: "Agent Maestro" });
    });

    test("a failed secret read locks routes instead of opening them", async () => {
      const { proxy, app } = createProxy({
        get: async () => {
          throw new Error("keychain unavailable");
        },
      });
      await proxy.restoreApiKeys();
      assert.strictEqual((await app.request("/openapi.json")).status, 503);
      assert.strictEqual(
        (await post(app, "/api/anthropic/v1/messages", { "x-api-key": "x" }))
          .status,
        503,
      );

      proxy.setAdminApiKey(ADMIN);
      proxy.setLlmApiKey(null);
      assert.strictEqual(
        (
          await app.request("/openapi.json", {
            headers: { "x-api-key": ADMIN },
          })
        ).status,
        200,
      );
    });

    test("restores both keys from secret storage", async () => {
      const stored: Record<string, string> = {
        "agent-maestro.llmApiKey": LLM,
        "agent-maestro.adminApiKey": ADMIN,
      };
      const { proxy } = createProxy({ get: async (key) => stored[key] });
      await proxy.restoreApiKeys();
      assert.deepStrictEqual(proxy.getApiKeys(), combos.both);
    });

    /** Secret reads that stay pending until the test resolves them. */
    function controlledSecrets() {
      const reads: { key: string; resolve: (value?: string) => void }[] = [];
      const get = (key: string) =>
        new Promise<string | undefined>((resolve) =>
          reads.push({ key, resolve }),
        );
      const answer = (batch: number, values: Record<string, string>) => {
        for (const read of reads.slice(batch * 2, batch * 2 + 2)) {
          read.resolve(values[read.key]);
        }
      };
      return { get, answer };
    }

    test("a slower, older restore cannot overwrite a newer one", async () => {
      const secrets = controlledSecrets();
      const { proxy } = createProxy({ get: secrets.get });
      const revoked = "revoked-admin-key-0001";

      const older = proxy.restoreApiKeys();
      const newer = proxy.restoreApiKeys();
      // The newer read sees the revocation and finishes first; the older read
      // still holds the revoked key and finishes last.
      secrets.answer(1, {});
      secrets.answer(0, { "agent-maestro.adminApiKey": revoked });
      await Promise.all([older, newer]);

      assert.deepStrictEqual(proxy.getApiKeys(), combos.none);
    });

    test("a restore in flight cannot overwrite a key set locally", async () => {
      const secrets = controlledSecrets();
      const { proxy } = createProxy({ get: secrets.get });

      const restore = proxy.restoreApiKeys();
      proxy.setAdminApiKey(ADMIN);
      secrets.answer(0, {});
      await restore;

      assert.deepStrictEqual(proxy.getApiKeys(), combos.adminOnly);
    });

    test("a local set of one key keeps the restored change to the other", async () => {
      const secrets = controlledSecrets();
      const { proxy } = createProxy({ get: secrets.get });
      proxy.setAdminApiKey("revoked-admin-key-0001");

      // Another window revoked the Admin key; this window sets its LLM key
      // while the restore is reading.
      const restore = proxy.restoreApiKeys();
      proxy.setLlmApiKey(LLM);
      secrets.answer(0, {});
      await restore;

      assert.deepStrictEqual(proxy.getApiKeys(), combos.llmOnly);
    });

    test("an awaited restore waits for restores started after it", async () => {
      const secrets = controlledSecrets();
      const { proxy } = createProxy({ get: secrets.get });

      let firstSettled = false;
      const first = proxy.restoreApiKeys().then(() => (firstSettled = true));
      secrets.answer(0, {});
      const second = proxy.restoreApiKeys();
      await new Promise((resolve) => setImmediate(resolve));
      assert.strictEqual(firstSettled, false, "must not start on stale state");

      secrets.answer(1, { "agent-maestro.adminApiKey": ADMIN });
      await Promise.all([first, second]);
      assert.deepStrictEqual(proxy.getApiKeys(), combos.adminOnly);
    });

    test("a change to one secret never reloads the other key", async () => {
      // The Admin key was set this session but its save failed, so storage
      // still holds the old value. An LLM secret event must not revert it.
      const stored: Record<string, string> = {
        "agent-maestro.adminApiKey": "old-admin-key-0001",
      };
      const { proxy } = createProxy({ get: async (key) => stored[key] });
      proxy.setAdminApiKey(ADMIN);

      stored["agent-maestro.llmApiKey"] = LLM;
      await proxy.refreshApiKey("llm");

      assert.deepStrictEqual(proxy.getApiKeys(), combos.both);
    });

    test("refreshing a cleared key keeps a key stored by another window", async () => {
      // Clearing deletes the secret, then re-reads it. If another window has
      // stored a new key by then, the re-read must keep that key.
      const stored: Record<string, string> = {
        "agent-maestro.adminApiKey": "newer-admin-key-0001",
      };
      const { proxy } = createProxy({ get: async (key) => stored[key] });
      proxy.setAdminApiKey("old-admin-key-0001");

      await proxy.refreshApiKey("admin");

      assert.deepStrictEqual(proxy.getApiKeys().admin, {
        status: "set",
        value: "newer-admin-key-0001",
      });
    });

    test("rejects disallowed origins before the handler runs", async () => {
      const { app } = createProxy();
      // A text/plain POST skips the browser preflight; it must not execute.
      const response = await app.request("/api/v1/fs/write", {
        method: "POST",
        headers: {
          origin: "https://evil.example",
          "content-type": "text/plain",
        },
        body: JSON.stringify({ path: "pwned.txt", content: "x" }),
      });
      assert.strictEqual(response.status, 403);
      assert.strictEqual(
        response.headers.get("access-control-allow-origin"),
        null,
      );

      const noOrigin = await localRequest(app, "/openapi.json");
      assert.strictEqual(noOrigin.status, 200);
    });

    test("allowlisted origins get CORS headers and preflight", async () => {
      const { app, proxy } = createProxy();
      proxy.setAdminApiKey(ADMIN);
      await setCorsOrigins(["http://localhost:5173"]);

      const response = await app.request("/openapi.json", {
        headers: { origin: "http://localhost:5173", "x-api-key": ADMIN },
      });
      assert.strictEqual(response.status, 200);
      assert.strictEqual(
        response.headers.get("access-control-allow-origin"),
        "http://localhost:5173",
      );
      assert.match(response.headers.get("vary") ?? "", /Origin/);
      assert.strictEqual(
        response.headers.get("access-control-allow-credentials"),
        null,
      );

      const preflight = await app.request("/api/v1/fs/write", {
        method: "OPTIONS",
        headers: {
          origin: "http://localhost:5173",
          "access-control-request-method": "POST",
          "access-control-request-headers":
            "authorization,content-type,anthropic-version,x-stainless-os",
        },
      });
      assert.strictEqual(preflight.status, 204);
      // SDK headers such as anthropic-version must be echoed, or the browser
      // aborts before sending the real request.
      assert.strictEqual(
        preflight.headers.get("access-control-allow-headers"),
        "authorization,content-type,anthropic-version,x-stainless-os",
      );

      const other = await app.request("/openapi.json", {
        headers: { origin: "http://localhost:3000" },
      });
      assert.strictEqual(other.status, 403);
    });

    test("wildcard allows any origin and changes apply without restart", async () => {
      const { app, proxy } = createProxy();
      proxy.setAdminApiKey(ADMIN);
      const request = () =>
        app.request("/openapi.json", {
          headers: { origin: "https://anything.example", "x-api-key": ADMIN },
        });
      assert.strictEqual((await request()).status, 403);
      await setCorsOrigins(["*"]);
      assert.strictEqual((await request()).status, 200);
    });
  });

  suite("isOriginAllowed", () => {
    test("matches exact origins only", () => {
      assert.strictEqual(
        isOriginAllowed("http://localhost:5173", ["http://localhost:5173"]),
        true,
      );
      assert.strictEqual(
        isOriginAllowed("http://localhost:5173", ["localhost"]),
        false,
      );
      assert.strictEqual(
        isOriginAllowed("http://localhost:5173", ["http://localhost"]),
        false,
      );
      assert.strictEqual(isOriginAllowed("https://x.example", ["*"]), true);
      assert.strictEqual(isOriginAllowed("https://x.example", []), false);
    });
  });

  suite("Admin API key helpers", () => {
    test("generated keys use the am_ base64url format", () => {
      const keys = new Set(Array.from({ length: 20 }, generateApiKey));
      assert.strictEqual(keys.size, 20);
      for (const key of keys) {
        assert.match(key, /^am_[A-Za-z0-9_-]{43}$/);
        assert.strictEqual(validateAdminApiKey(key), undefined);
      }
    });

    test("manual keys need 16+ printable ASCII characters", () => {
      assert.strictEqual(validateAdminApiKey("a".repeat(16)), undefined);
      assert.strictEqual(
        validateAdminApiKey("!~#$%&'()*+,-./:;<=>?@[]^_`{|}"),
        undefined,
      );
      assert.ok(validateAdminApiKey("a".repeat(15)));
      assert.ok(validateAdminApiKey("a".repeat(16) + " "));
      assert.ok(validateAdminApiKey("abcdefgh\tijklmnop"));
      assert.ok(validateAdminApiKey("abcdefghijklmnop\u0007"));
      assert.ok(validateAdminApiKey("密钥".repeat(8)));
      assert.ok(validateAdminApiKey("abcdefghijklmnopé"));
    });

    test("manual LLM keys require non-empty printable ASCII without spaces", () => {
      assert.strictEqual(validateLlmApiKey("my-key"), undefined);
      assert.strictEqual(validateLlmApiKey("k"), undefined);
      assert.ok(validateLlmApiKey(""));
      assert.ok(validateLlmApiKey("has space"));
      assert.ok(validateLlmApiKey("has\ttab"));
      assert.ok(validateLlmApiKey("密钥"));
    });
  });
});
