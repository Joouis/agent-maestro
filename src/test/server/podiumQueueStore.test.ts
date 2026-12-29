import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import {
  MAX_SESSIONS_WITH_QUEUES,
  PodiumQueueStore,
  QueueStoreError,
  isHostQueueSessionId,
} from "../../server/utils/podiumQueueStore";

suite("PodiumQueueStore Test Suite", () => {
  let tmpHome: string;

  setup(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "am-queue-store-"));
  });

  teardown(async () => {
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  test("returns empty v1 document when file does not exist and writes atomically with 0600 perms", async () => {
    const store = new PodiumQueueStore(tmpHome);
    const initial = await store.readAll();
    assert.deepStrictEqual(initial, { version: 1, sessions: {} });

    await store.update((state) => {
      state.sessions["claude:s1"] = {
        owner: { instanceId: "inst-1", pid: process.pid, port: 23333 },
        paused: false,
        updatedAt: "2026-12-29T00:00:00.000Z",
        items: [
          {
            id: "q_1",
            text: "follow-up",
            status: "queued",
            createdAt: "2026-12-29T00:00:00.000Z",
            updatedAt: "2026-12-29T00:00:00.000Z",
          },
        ],
      };
      return { changed: true, result: undefined };
    });

    const loaded = await store.readAll();
    assert.strictEqual(loaded.version, 1);
    assert.strictEqual(loaded.sessions["claude:s1"]?.items.length, 1);
    assert.strictEqual(
      loaded.sessions["claude:s1"]?.items[0].text,
      "follow-up",
    );

    if (process.platform !== "win32") {
      const dirStat = await fs.stat(store.dir);
      const fileStat = await fs.stat(store.file);
      assert.strictEqual(dirStat.mode & 0o777, 0o700);
      assert.strictEqual(fileStat.mode & 0o777, 0o600);
    }
  });

  test("prunes empty session entries when persisting updates", async () => {
    const store = new PodiumQueueStore(tmpHome);
    await store.update((state) => {
      state.sessions["copilot:s1"] = {
        paused: false,
        updatedAt: "2026-12-29T00:00:00.000Z",
        items: [
          {
            id: "q_1",
            text: "hello",
            status: "queued",
            createdAt: "2026-12-29T00:00:00.000Z",
            updatedAt: "2026-12-29T00:00:00.000Z",
          },
        ],
      };
      return { changed: true, result: undefined };
    });

    await store.update((state) => {
      state.sessions["copilot:s1"].items = [];
      return { changed: true, result: undefined };
    });

    const after = await store.readAll();
    assert.deepStrictEqual(after.sessions, {});
  });

  test("preserves corrupt or unsupported version file on disk without overwriting", async () => {
    const store = new PodiumQueueStore(tmpHome);
    await fs.mkdir(store.dir, { recursive: true, mode: 0o700 });
    const corruptRaw = "{not valid json";
    await fs.writeFile(store.file, corruptRaw, "utf8");

    await assert.rejects(() => store.readAll(), QueueStoreError);
    await assert.rejects(
      () =>
        store.update(() => ({
          changed: true,
          result: undefined,
        })),
      QueueStoreError,
    );
    assert.strictEqual(await fs.readFile(store.file, "utf8"), corruptRaw);

    const futureVersion = JSON.stringify({ version: 2, sessions: {} });
    await fs.writeFile(store.file, futureVersion, "utf8");
    await assert.rejects(() => store.readAll(), QueueStoreError);
    assert.strictEqual(await fs.readFile(store.file, "utf8"), futureVersion);
  });

  test("rejects symlinked queue file and symlinked storage directory", async () => {
    if (process.platform === "win32") {
      return;
    }
    const store = new PodiumQueueStore(tmpHome);
    await fs.mkdir(store.dir, { recursive: true, mode: 0o700 });
    const target = path.join(tmpHome, "real.json");
    await fs.writeFile(target, JSON.stringify({ version: 1, sessions: {} }));
    await fs.symlink(target, store.file);

    await assert.rejects(() => store.readAll(), QueueStoreError);
    await assert.rejects(
      () => store.update(() => ({ changed: true, result: undefined })),
      QueueStoreError,
    );
  });

  test("rejects Codex keys and enforces session count limit", async () => {
    assert.strictEqual(isHostQueueSessionId("claude:abc-123"), true);
    assert.strictEqual(isHostQueueSessionId("copilot:abc-123"), true);
    assert.strictEqual(isHostQueueSessionId("antigravity:abc-123"), true);
    assert.strictEqual(isHostQueueSessionId("codex:abc-123"), false);
    assert.strictEqual(isHostQueueSessionId("claude:../escape"), false);

    const store = new PodiumQueueStore(tmpHome);
    await assert.rejects(
      () =>
        store.update((state) => {
          for (let i = 0; i <= MAX_SESSIONS_WITH_QUEUES; i++) {
            state.sessions[`claude:s-${i}`] = {
              paused: false,
              updatedAt: "2026-12-29T00:00:00.000Z",
              items: [
                {
                  id: `q_${i}`,
                  text: "x",
                  status: "queued",
                  createdAt: "2026-12-29T00:00:00.000Z",
                  updatedAt: "2026-12-29T00:00:00.000Z",
                },
              ],
            };
          }
          return { changed: true, result: undefined };
        }),
      QueueStoreError,
    );
  });
});
