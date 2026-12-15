import { OpenAPIHono } from "@hono/zod-openapi";
import * as assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { SessionHub } from "../../agents/sessionHub";
import { registerPodiumRoutes } from "../../server/routes/podiumRoutes";
import { SessionPins, pinSchema } from "../../server/utils/sessionPins";

suite("Primary Podium pins", () => {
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
    const store = new SessionPins(home);
    assert.deepEqual(await store.list(), []);
    let notified = 0;
    const stop = store.subscribe(() => notified++);
    await Promise.all([
      store.set(first, true),
      store.set(second, true),
      store.set(first, true),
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
    assert.deepEqual(await new SessionPins(target).list(), [second, first]);
    await fs.writeFile(
      path.join(target, ".agent-maestro", "podium.json"),
      JSON.stringify({ ...parsed, pins: [second, ...Array(50).fill(first)] }),
    );
    const restored = new SessionPins(target);
    assert.deepEqual(await restored.list(), [second, first]);
    assert.deepEqual(await restored.set(second, false), [first]);
    assert.deepEqual(await store.list(), [second, first]);
  });
  test("refuses corrupt, oversized, unsupported and linked files and preserves unrelated preferences", async () => {
    const dir = path.join(home, ".agent-maestro");
    await fs.mkdir(dir);
    const file = path.join(dir, "podium.json");
    const store = new SessionPins(home);
    for (const contents of [
      "{",
      " ".repeat(66000),
      '{"version":4,"pins":[]}',
      '{"version":1,"pins":[{"sessionId":"ep:peer1234:codex:1"}]}',
    ]) {
      await fs.writeFile(file, contents);
      await assert.rejects(store.set(first, true));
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
    await assert.rejects(store.set(first, true), /limit/);
    await store.set({ sessionId: "codex:m2" }, false);
    assert.equal(JSON.parse(await fs.readFile(file, "utf8")).theme, "system");
    if (process.platform !== "win32") {
      const orig = file + ".other";
      await fs.rename(file, orig);
      await fs.symlink(orig, file);
      await assert.rejects(store.set(first, true));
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
      await new SessionPins(home).set(second, true);
      assert.deepEqual(await (await send(second, false)).json(), []);
    } finally {
      hub.dispose();
    }
  });
});
