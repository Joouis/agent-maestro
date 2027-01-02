import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import {
  MAX_SAVED_SESSION_CONFIGS,
  PodiumSessionConfigStore,
} from "../../server/utils/podiumSessionConfigStore";

suite("PodiumSessionConfigStore Test Suite", () => {
  let tmpHome: string;

  setup(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "am-sess-cfg-store-"));
  });

  teardown(async () => {
    await fs.rm(tmpHome, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 25,
    });
  });

  test("persists, merges, clears, refreshes across two store instances, and writes 0600 perms", async () => {
    const storeA = new PodiumSessionConfigStore(tmpHome);
    const storeB = new PodiumSessionConfigStore(tmpHome);
    assert.strictEqual(await storeA.get("antigravity:sess-1"), undefined);

    await storeA.set("antigravity:sess-1", {
      model: "gemini-4-neon",
      effort: "xhigh",
      permissionMode: "accept-edits",
    });
    await storeA.set("antigravity:sess-1", {
      permissionMode: "bypassPermissions",
    });

    if (process.platform !== "win32") {
      const st = await fs.stat(storeA.file);
      assert.strictEqual(st.mode & 0o777, 0o600);
    }

    // Second instance reads the saved values and updates its own + shared keys.
    assert.deepStrictEqual(await storeB.get("antigravity:sess-1"), {
      model: "gemini-4-neon",
      effort: "xhigh",
      permissionMode: "bypassPermissions",
    });
    await storeB.set("antigravity:sess-2", { permissionMode: "plan" });
    await storeB.set("antigravity:sess-1", { permissionMode: "plan" });

    // Instance A must observe Instance B's update without restarting.
    assert.deepStrictEqual(await storeA.get("antigravity:sess-1"), {
      model: "gemini-4-neon",
      effort: "xhigh",
      permissionMode: "plan",
    });
    assert.deepStrictEqual(await storeA.get("antigravity:sess-2"), {
      permissionMode: "plan",
    });

    // Model-only change clears stale effort while preserving permissionMode.
    await storeA.set("antigravity:sess-1", { model: "gemini-4-flash" });
    assert.deepStrictEqual(await storeA.get("antigravity:sess-1"), {
      model: "gemini-4-flash",
      permissionMode: "plan",
    });

    // Clearing effort via `{ clearEffort: true }` without a model also drops
    // the effort-bound model so model-only orphan entries don't waste capacity.
    await storeA.set("antigravity:sess-1", {}, { clearEffort: true });
    assert.deepStrictEqual(await storeA.get("antigravity:sess-1"), {
      permissionMode: "plan",
    });
    await storeA.set("antigravity:orphan-check", {
      model: "gemini-4-neon",
      effort: "xhigh",
    });
    await storeA.set("antigravity:orphan-check", {}, { clearEffort: true });
    assert.strictEqual(await storeA.get("antigravity:orphan-check"), undefined);

    // Conditional clear only removes matching permissionMode.
    await storeA.clear(
      "antigravity:sess-1",
      { permissionMode: true },
      { onlyIfPermissionMode: "bypassPermissions" },
    );
    assert.strictEqual(
      (await storeA.get("antigravity:sess-1"))?.permissionMode,
      "plan",
    );
    await storeA.clear(
      "antigravity:sess-1",
      { permissionMode: true },
      { onlyIfPermissionMode: "plan" },
    );
    assert.strictEqual(
      (await storeA.get("antigravity:sess-1"))?.permissionMode,
      undefined,
    );
    await storeA.clear("antigravity:sess-1");
    assert.strictEqual(await storeA.get("antigravity:sess-1"), undefined);
  });

  test("preserves corrupt/unsupported files untouched, invalidates cache on error, rejects invalid keys & symlinks, and prunes oldest entries", async () => {
    let clock = 1_700_000_000_000;
    const store = new PodiumSessionConfigStore(tmpHome, {
      now: () => (clock += 1_000),
    });

    assert.strictEqual(
      await store.set("antigravity:../escape", { permissionMode: "plan" }),
      undefined,
    );
    assert.strictEqual(await store.get("antigravity:../escape"), undefined);

    // Seed MAX_SAVED_SESSION_CONFIGS entries, then add one more -> oldest evicted.
    await fs.mkdir(store.dir, { recursive: true, mode: 0o700 });
    const seeded: Record<
      string,
      { permissionMode: string; updatedAt: string }
    > = {};
    for (let i = 0; i < MAX_SAVED_SESSION_CONFIGS; i++) {
      seeded[`antigravity:s-${String(i).padStart(4, "0")}`] = {
        permissionMode: "plan",
        updatedAt: new Date(1_600_000_000_000 + i * 1_000).toISOString(),
      };
    }
    await fs.writeFile(
      store.file,
      JSON.stringify({ version: 1, sessions: seeded }, null, 2),
      "utf8",
    );

    await store.set("antigravity:newest-session", {
      permissionMode: "accept-edits",
    });
    assert.strictEqual(await store.get("antigravity:s-0000"), undefined);
    assert.deepStrictEqual(await store.get("antigravity:newest-session"), {
      permissionMode: "accept-edits",
    });

    // Corrupt JSON must stay byte-identical on disk AND invalidate stale cache.
    const corruptRaw = "{ not valid json";
    await fs.writeFile(store.file, corruptRaw, "utf8");
    assert.strictEqual(
      await store.set("antigravity:newest-session", { permissionMode: "plan" }),
      undefined,
    );
    assert.strictEqual(await fs.readFile(store.file, "utf8"), corruptRaw);
    assert.strictEqual(
      await store.get("antigravity:newest-session"),
      undefined,
    );

    // Unsupported version must stay byte-identical on disk.
    const futureVersion = JSON.stringify({ version: 2, sessions: {} });
    await fs.writeFile(store.file, futureVersion, "utf8");
    assert.strictEqual(
      await store.get("antigravity:newest-session"),
      undefined,
    );
    assert.strictEqual(
      await store.set("antigravity:newest-session", { permissionMode: "plan" }),
      undefined,
    );
    assert.strictEqual(await fs.readFile(store.file, "utf8"), futureVersion);

    if (process.platform === "win32") {
      return;
    }

    // Symlinked store file must never be read or overwritten.
    const symlinkHome = await fs.mkdtemp(
      path.join(os.tmpdir(), "am-sess-cfg-sym-"),
    );
    try {
      const outside = path.join(symlinkHome, "outside.json");
      const outsidePayload = JSON.stringify({
        version: 1,
        sessions: {
          "antigravity:injected": {
            permissionMode: "bypassPermissions",
            updatedAt: new Date().toISOString(),
          },
        },
      });
      await fs.writeFile(outside, outsidePayload, "utf8");
      const symStore = new PodiumSessionConfigStore(symlinkHome);
      await fs.mkdir(symStore.dir, { recursive: true });
      await fs.symlink(outside, symStore.file);
      assert.strictEqual(await symStore.get("antigravity:injected"), undefined);
      assert.strictEqual(
        await symStore.set("antigravity:injected", { permissionMode: "plan" }),
        undefined,
      );
      assert.strictEqual(await fs.readFile(outside, "utf8"), outsidePayload);
    } finally {
      await fs.rm(symlinkHome, { recursive: true, force: true });
    }
  });
});
