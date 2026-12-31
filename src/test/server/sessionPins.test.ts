import { OpenAPIHono } from "@hono/zod-openapi";
import * as assert from "node:assert/strict";
import fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { mock } from "node:test";

import { SessionHub } from "../../agents/sessionHub";
import { registerPodiumRoutes } from "../../server/routes/podiumRoutes";
import {
  PodiumPreferences,
  pinSchema,
} from "../../server/utils/podiumPreferences";

suite("Primary Podium preferences", () => {
  let home: string;
  setup(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "am-pins-"));
  });
  teardown(async () => {
    await fs.rm(home, { force: true, recursive: true });
  });
  const first = { sessionId: "codex:123" },
    second = { sessionId: "codex:123", nodeId: "paired-host" };
  test("serializes concurrent writes and survives a copy without ephemeral or secret state", async () => {
    const store = new PodiumPreferences(home);
    assert.deepEqual(await store.listPins(), []);
    let notified = 0;
    const stop = store.onPinsChanged(() => notified++);
    await Promise.all([
      store.setPin(first, true),
      store.setPin(second, true),
      store.setPin(first, true),
    ]);
    stop();
    assert.equal(notified, 2);
    const file = path.join(home, ".agent-maestro", "podium.json");
    const parsed = JSON.parse(await fs.readFile(file, "utf8"));
    assert.deepEqual(parsed, { version: 1, pins: [second, first] });
    if (process.platform !== "win32") {
      assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    }
    const target = path.join(home, "other");
    await fs.mkdir(path.join(target, ".agent-maestro"), { recursive: true });
    await fs.copyFile(file, path.join(target, ".agent-maestro", "podium.json"));
    assert.deepEqual(await new PodiumPreferences(target).listPins(), [
      second,
      first,
    ]);
    await fs.writeFile(
      path.join(target, ".agent-maestro", "podium.json"),
      JSON.stringify({ ...parsed, pins: [second, ...Array(50).fill(first)] }),
    );
    const restored = new PodiumPreferences(target);
    assert.deepEqual(await restored.listPins(), [second, first]);
    assert.deepEqual(await restored.setPin(second, false), [first]);
    assert.deepEqual(await store.listPins(), [second, first]);
  });
  test("refuses corrupt, oversized, unsupported and linked files and preserves unrelated preferences", async () => {
    const dir = path.join(home, ".agent-maestro");
    await fs.mkdir(dir);
    const file = path.join(dir, "podium.json");
    const store = new PodiumPreferences(home);
    for (const contents of [
      "{",
      " ".repeat(66000),
      '{"version":4,"pins":[]}',
      '{"version":1,"pins":[{"sessionId":"ep:peer1234:codex:1"}]}',
    ]) {
      await fs.writeFile(file, contents);
      await assert.rejects(store.setPin(first, true));
      assert.equal(await fs.readFile(file, "utf8"), contents);
    }
    await fs.writeFile(
      file,
      JSON.stringify({
        version: 1,
        pins: Array.from({ length: 50 }, (_, i) => ({
          sessionId: "codex:m" + i,
        })),
        theme: "system",
      }),
    );
    await assert.rejects(store.setPin(first, true), /limit/);
    await store.setPin({ sessionId: "codex:m2" }, false);
    assert.equal(JSON.parse(await fs.readFile(file, "utf8")).theme, "system");
    if (process.platform !== "win32") {
      const orig = file + ".other";
      await fs.rename(file, orig);
      await fs.symlink(orig, file);
      await assert.rejects(store.setPin(first, true));
    }
  });
  test("serializes pins and model choices together and preserves unrelated fields across restart", async () => {
    const dir = path.join(home, ".agent-maestro");
    await fs.mkdir(dir);
    const file = path.join(dir, "podium.json");
    await fs.writeFile(
      file,
      JSON.stringify({ version: 1, pins: [first], theme: "light" }),
    );
    const store = new PodiumPreferences(home);
    let pinChanges = 0;
    const stop = store.onPinsChanged(() => pinChanges++);
    assert.deepEqual(await store.getModelPreferences(), {});
    const agy = { model: "gemini-4-neon", effort: "high" };
    await Promise.all([
      store.setModelPreference("antigravity", agy),
      store.setPin(second, true),
      store.setModelPreference("codex", { model: "previous", effort: "low" }),
      store.setModelPreference("codex", { model: "no-effort" }),
    ]);
    stop();
    assert.equal(pinChanges, 1);
    const models = { antigravity: agy, codex: { model: "no-effort" } };
    assert.deepEqual(
      await new PodiumPreferences(home).getModelPreferences(),
      models,
    );
    assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), {
      version: 1,
      pins: [second, first],
      theme: "light",
      modelPreferences: models,
    });
  });

  test("reads the opened snapshot when another host replaces the file between lstat and open", async () => {
    const store = new PodiumPreferences(home);
    await store.setPin(first, true);
    const file = path.join(home, ".agent-maestro", "podium.json");
    const replacement = file + ".new";
    await fs.writeFile(
      replacement,
      JSON.stringify({ version: 1, pins: [second, first] }),
    );
    const open = fs.open;
    const intercepted = mock.method(
      fs,
      "open",
      async (...args: Parameters<typeof open>) => {
        if (args[0] === file) {
          await fs.rename(replacement, file);
        }
        return open(...args);
      },
    );
    try {
      assert.deepEqual(await store.listPins(), [second, first]);
    } finally {
      intercepted.mock.restore();
    }
  });

  test("preserves overlapping edits from two hosts sharing a home", async () => {
    const a = new PodiumPreferences(home);
    const b = new PodiumPreferences(home);
    await a.setPin(first, true);
    const choice = { model: "neon", effort: "high" };
    await Promise.all([
      a.setPin(second, true),
      b.setModelPreference("antigravity", choice),
    ]);
    assert.deepEqual(await b.listPins(), [second, first]);
    assert.deepEqual(await a.getModelPreferences(), { antigravity: choice });
  });

  test("keeps pins and other agents usable when one saved choice is invalid or from a future version", async () => {
    const file = path.join(home, ".agent-maestro", "podium.json");
    await fs.mkdir(path.dirname(file));
    const modelPreferences = {
      futureAgent: { model: "future", extra: true },
      claude: { effort: 42 },
      antigravity: { model: "neon", effort: "high" },
    };
    await fs.writeFile(
      file,
      JSON.stringify({ version: 1, pins: [first], modelPreferences }),
    );
    const store = new PodiumPreferences(home);
    assert.deepEqual(await store.listPins(), [first]);
    assert.deepEqual(await store.getModelPreferences(), {
      antigravity: modelPreferences.antigravity,
    });
    await store.setPin(second, true);
    await store.setModelPreference("codex", { model: "other" });
    const saved = JSON.parse(await fs.readFile(file, "utf8"));
    assert.deepEqual(saved.modelPreferences, {
      ...modelPreferences,
      codex: { model: "other" },
    });
    assert.deepEqual(saved.pins, [second, first]);
  });

  test("model preferences are primary-only and accept only model and effort fields", async () => {
    const hub = new SessionHub([]);
    const app = new OpenAPIHono();
    registerPodiumRoutes(app, { hub, getHomedir: () => home });
    const url = "/podium/model-preferences";
    const patch = (
      choice: unknown,
      agentId = "antigravity",
      headers: Record<string, string> = {},
    ) =>
      app.request(url + "/" + agentId, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(choice),
      });
    const choice = { model: "gemini-4-neon", effort: "high" };
    try {
      assert.deepEqual(await (await app.request(url)).json(), {});
      const peer = { "x-am-peer-hop": "1" };
      assert.equal((await app.request(url, { headers: peer })).status, 400);
      assert.equal((await patch(choice, "antigravity", peer)).status, 400);
      assert.equal((await patch(choice, "unlisted")).status, 400);
      for (const invalid of [
        {},
        { model: " " },
        { effort: "x".repeat(65) },
        { ...choice, permissionMode: "bypassPermissions" },
        { ...choice, endpointId: "remote" },
      ]) {
        assert.equal((await patch(invalid)).status, 400);
      }
      assert.equal((await patch({ ...choice, effort: "low" })).status, 200);
      assert.deepEqual(await (await patch({ effort: "high" })).json(), choice);
      const response = await app.request(url);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.deepEqual(await response.json(), { antigravity: choice });
    } finally {
      hub.dispose();
    }
  });

  test("routes isolate peers and reject missing targets while allowing exact orphan removal", async () => {
    const hub = new SessionHub([]);
    const app = new OpenAPIHono();
    registerPodiumRoutes(app, { hub, getHomedir: () => home });
    const url = "/podium/pins";
    const send = (pin: unknown, pinned: boolean) =>
      app.request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pin, pinned }),
      });
    try {
      assert.ok(!pinSchema.safeParse({ sessionId: "codex:../bad" }).success);
      assert.equal(
        (await app.request(url, { headers: { "x-am-peer-hop": "1" } })).status,
        400,
      );
      assert.equal(
        (await send({ sessionId: "ep:peer1234:codex:123" }, true)).status,
        400,
      );
      assert.equal((await send(first, true)).status, 404);
      assert.equal((await send(second, true)).status, 400);
      await new PodiumPreferences(home).setPin(second, true);
      assert.deepEqual(await (await send(second, false)).json(), []);
    } finally {
      hub.dispose();
    }
  });
});
