import { OpenAPIHono } from "@hono/zod-openapi";
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { mock } from "node:test";
import * as vscode from "vscode";

import {
  BoundedTaskOutputBuffer,
  READ_ONLY_SUBAGENT_CAPABILITIES,
  sliceTextOutputTail,
} from "../../agents/backgroundTasks";
import type { AgentDriver } from "../../agents/driver";
import { AgyDriver } from "../../agents/drivers/agyDriver";
import { CopilotDriver } from "../../agents/drivers/copilotDriver";
import {
  MAX_TASK_OUTPUT_BYTES,
  decodeBoundedUtf8Tail,
  readSafeBoundedTailFile,
} from "../../agents/drivers/pathSafety";
import { SessionHub } from "../../agents/sessionHub";
import {
  AgentControlError,
  type SessionTaskSnapshot,
  type UnifiedSession,
} from "../../agents/types";
import {
  EndpointManager,
  LOCAL_PODIUM_NODE_FEATURES,
  TASK_CONTROLS_V1_FEATURE,
} from "../../server/endpoints/endpointManager";
import * as transport from "../../server/endpoints/safePeerTransport";
import { normalizeAndValidateEndpointUrl } from "../../server/endpoints/urlSafety";
import { registerPodiumRoutes } from "../../server/routes/podiumRoutes";
import { PODIUM_ENDPOINTS_STATE_KEY } from "../../utils/constant";
import { localRequest } from "../server/localRequest";
import {
  ScriptedAcpTransport,
  seedAgyManagedSession,
  seedCopilotSession,
  sleep,
} from "./acpTestFixtures";
import {
  ScriptedClaudeTransport,
  makeClaudeDriver,
  writeClaudeSession,
} from "./claudeTestFixtures";
import {
  EMPTY_QUEUE_LIST,
  IDLE_THREAD_RESUME,
  makeCodexDriver,
  writeCodexRollout,
} from "./codexTestFixtures";

const TS = "2026-12-31T12:00:00.000Z";

function jsonl(...records: unknown[]): string {
  return `${records.map((r) => JSON.stringify(r)).join("\n")}\n`;
}

async function withTempDir(
  prefix: string,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await sleep(15);
  }
  assert.fail("Timed out waiting for condition");
}

function createFakeExtensionContext(
  localNodeId: string,
  initialGlobalState: Record<string, unknown> = {},
  initialSecrets: Record<string, string> = {},
): vscode.ExtensionContext {
  const stateMap = new Map<string, unknown>(
    Object.entries({
      "agent-maestro.podiumNodeId": localNodeId,
      ...initialGlobalState,
    }),
  );
  const secretsMap = new Map<string, string>(Object.entries(initialSecrets));
  return {
    globalState: {
      keys: () => Array.from(stateMap.keys()),
      get: <T>(key: string, defaultValue?: T) =>
        (stateMap.has(key) ? stateMap.get(key) : defaultValue) as T,
      update: async (key: string, value: unknown) => {
        if (value === undefined) {
          stateMap.delete(key);
        } else {
          stateMap.set(key, value);
        }
      },
      setKeysForSync: () => undefined,
    },
    secrets: {
      get: async (key: string) => secretsMap.get(key),
      store: async (key: string, value: string) => {
        secretsMap.set(key, value);
      },
      delete: async (key: string) => {
        secretsMap.delete(key);
      },
      onDidChange: (() => ({ dispose: () => undefined })) as never,
    },
  } as unknown as vscode.ExtensionContext;
}

suite(
  "Phase 4 task logs, deterministic stop & remaining subagent approvals",
  () => {
    // ---------------------------------------------------------------------------
    // 1. Bounded output buffer & readSafeBoundedTailFile hardening matrix
    // ---------------------------------------------------------------------------
    suite("readSafeBoundedTailFile & BoundedTaskOutputBuffer", () => {
      test("BoundedTaskOutputBuffer trims oldest bytes and split UTF-8 continuation bytes cleanly", () => {
        const buf = new BoundedTaskOutputBuffer(12);
        buf.append("ab");
        buf.append("你好世界!"); // 13 bytes: 4 * 3 + 1
        const snap = buf.readTail(8);
        assert.equal(snap.truncated, true);
        assert.equal(snap.totalBytes, 15);
        // Should not contain U+FFFD replacement character from split UTF-8 sequence.
        assert.equal(snap.content.includes("\uFFFD"), false);
        assert.ok(snap.content.endsWith("世界!"));

        const slice = sliceTextOutputTail("😀😁😂", 6);
        assert.equal(slice.truncated, true);
        assert.equal(slice.content, "😂");

        // prependBuffer preserves raw bytes + cumulative totalBytes without UTF-8 decode throws.
        const earlier = new BoundedTaskOutputBuffer(12);
        earlier.append("123456");
        const later = new BoundedTaskOutputBuffer(12);
        later.append("abcdef");
        later.prependBuffer(earlier);
        assert.equal(later.totalBytes, 12);
        assert.equal(later.readTail(12).content, "123456abcdef");

        // decodeBoundedUtf8Tail bounds expanded invalid UTF-8 bytes to maxBytes.
        const invalidBuf = Buffer.alloc(100, 0xff);
        const bounded = decodeBoundedUtf8Tail(invalidBuf, 100, false, 30);
        assert.equal(bounded.truncated, true);
        assert.ok(Buffer.byteLength(bounded.content, "utf8") <= 30);

        // Sustained 1-byte writes stay O(1) in a fixed-size circular byte ring without
        // chunk-array explosion, and reconcileCompletedOutput fills missing pre-resume
        // prefix bytes while preserving fuller live buffers over truncated aggregates.
        const tiny = new BoundedTaskOutputBuffer(64);
        for (let i = 0; i < 10_000; i++) {
          tiny.append(String.fromCharCode(65 + (i % 26)));
        }
        assert.equal(tiny.totalBytes, 10_000);
        const tinyTail = tiny.readTail(16);
        assert.equal(tinyTail.truncated, true);
        assert.equal(tinyTail.content.length, 16);

        const resumed = new BoundedTaskOutputBuffer(64);
        resumed.append("post-resume\n");
        resumed.reconcileCompletedOutput("pre-resume\npost-resume\n");
        assert.equal(resumed.readTail(64).content, "pre-resume\npost-resume\n");
        // Truncated final aggregate must NOT overwrite a fuller streamed buffer.
        resumed.reconcileCompletedOutput("short");
        assert.equal(resumed.readTail(64).content, "pre-resume\npost-resume\n");
      });

      test("readSafeBoundedTailFile reads tail, trims split UTF-8, and rejects traversal/symlinks/hard-links/binary/foreign-uid/writable-root/no-ino", async () => {
        await withTempDir("p4-safe-tail-", async (dir) => {
          const rootDir = path.join(dir, "root");
          const subDir = path.join(rootDir, "tasks");
          await fs.mkdir(subDir, { recursive: true, mode: 0o700 });
          await fs.chmod(rootDir, 0o700);
          await fs.chmod(subDir, 0o700);

          const goodFile = path.join(subDir, "b1.output");
          await fs.writeFile(goodFile, "prefix-你好世界\n", "utf8");

          const full = await readSafeBoundedTailFile(
            rootDir,
            ["tasks", "b1.output"],
            64,
            { requireNonGroupWorldWritable: true },
          );
          assert.equal(full.content, "prefix-你好世界\n");
          assert.equal(full.truncated, false);
          assert.equal(full.totalBytes, Buffer.byteLength("prefix-你好世界\n"));

          const tail = await readSafeBoundedTailFile(
            rootDir,
            ["tasks", "b1.output"],
            8,
            { requireNonGroupWorldWritable: true },
          );
          assert.equal(tail.truncated, true);
          assert.equal(tail.content.includes("\uFFFD"), false);
          assert.ok(tail.content.endsWith("世界\n"));

          // Invalid path segments (`..`, `/`, NUL).
          await assert.rejects(
            () => readSafeBoundedTailFile(rootDir, ["..", "etc", "passwd"], 64),
            (err: unknown) =>
              err instanceof AgentControlError && err.code === "unsupported",
          );
          await assert.rejects(
            () => readSafeBoundedTailFile(rootDir, ["tasks/b1.output"], 64),
            (err: unknown) =>
              err instanceof AgentControlError && err.code === "unsupported",
          );

          // Symlink leaf rejected.
          const symLeaf = path.join(subDir, "sym.output");
          await fs.symlink(goodFile, symLeaf);
          await assert.rejects(
            () => readSafeBoundedTailFile(rootDir, ["tasks", "sym.output"], 64),
            (err: unknown) =>
              err instanceof AgentControlError && err.code === "unsupported",
          );

          // Symlink intermediate directory rejected.
          const outsideDir = path.join(dir, "outside");
          await fs.mkdir(outsideDir, { recursive: true });
          await fs.writeFile(
            path.join(outsideDir, "x.output"),
            "secret",
            "utf8",
          );
          await fs.symlink(outsideDir, path.join(rootDir, "linked"));
          await assert.rejects(
            () => readSafeBoundedTailFile(rootDir, ["linked", "x.output"], 64),
            (err: unknown) =>
              err instanceof AgentControlError && err.code === "unsupported",
          );

          // Hard link (nlink > 1) rejected.
          const hardFile = path.join(subDir, "hard.output");
          await fs.link(goodFile, hardFile);
          await assert.rejects(
            () =>
              readSafeBoundedTailFile(rootDir, ["tasks", "hard.output"], 64),
            (err: unknown) =>
              err instanceof AgentControlError && err.code === "unsupported",
          );
          await fs.unlink(hardFile);

          // Binary payload with NUL byte rejected.
          const binFile = path.join(subDir, "bin.output");
          await fs.writeFile(binFile, Buffer.from([0x61, 0x00, 0x62]));
          await assert.rejects(
            () => readSafeBoundedTailFile(rootDir, ["tasks", "bin.output"], 64),
            (err: unknown) =>
              err instanceof AgentControlError && err.code === "unsupported",
          );

          if (process.platform !== "win32") {
            // Group/world-writable root rejected when requireNonGroupWorldWritable is set.
            const writableRoot = path.join(dir, "writable-root");
            await fs.mkdir(path.join(writableRoot, "tasks"), {
              recursive: true,
            });
            await fs.chmod(writableRoot, 0o777);
            await fs.writeFile(
              path.join(writableRoot, "tasks", "b1.output"),
              "ok\n",
            );
            await assert.rejects(
              () =>
                readSafeBoundedTailFile(
                  writableRoot,
                  ["tasks", "b1.output"],
                  64,
                  {
                    requireNonGroupWorldWritable: true,
                  },
                ),
              (err: unknown) =>
                err instanceof AgentControlError && err.code === "unsupported",
            );

            // Group-writable intermediate dir (umask 0002 -> 0o775) under a 0o700 root is allowed,
            // while world-writable intermediate dir (0o777) is rejected.
            const umaskRoot = path.join(dir, "umask-root");
            const umaskSub = path.join(umaskRoot, "tasks");
            await fs.mkdir(umaskSub, { recursive: true });
            await fs.chmod(umaskRoot, 0o700);
            await fs.chmod(umaskSub, 0o775);
            await fs.writeFile(path.join(umaskSub, "b1.output"), "umask-ok\n");
            const umaskRes = await readSafeBoundedTailFile(
              umaskRoot,
              ["tasks", "b1.output"],
              64,
              { requireNonGroupWorldWritable: true },
            );
            assert.equal(umaskRes.content, "umask-ok\n");

            await fs.chmod(umaskSub, 0o777);
            await assert.rejects(
              () =>
                readSafeBoundedTailFile(umaskRoot, ["tasks", "b1.output"], 64, {
                  requireNonGroupWorldWritable: true,
                }),
              (err: unknown) =>
                err instanceof AgentControlError && err.code === "unsupported",
            );
            await fs.chmod(umaskSub, 0o700);

            // Foreign UID rejected via injected getuid.
            const realUid = process.getuid ? process.getuid() : 1000;
            await assert.rejects(
              () =>
                readSafeBoundedTailFile(rootDir, ["tasks", "b1.output"], 64, {
                  getuid: () => realUid + 9999,
                }),
              (err: unknown) =>
                err instanceof AgentControlError && err.code === "unsupported",
            );

            // POSIX FIFO rejected both on lstat and if swapped between lstat and open(O_NONBLOCK).
            const fifoPath = path.join(subDir, "pipe.output");
            execFileSync("mkfifo", [fifoPath]);
            try {
              await assert.rejects(
                () =>
                  readSafeBoundedTailFile(
                    rootDir,
                    ["tasks", "pipe.output"],
                    64,
                  ),
                (err: unknown) =>
                  err instanceof AgentControlError &&
                  err.code === "unsupported",
              );

              // Simulate TOCTOU swap: lstat reports regular file while open() hits FIFO with O_NONBLOCK.
              const goodStat = await fs.lstat(goodFile, { bigint: true });
              const realLstatForFifo = fs.lstat;
              await assert.rejects(
                () =>
                  readSafeBoundedTailFile(
                    rootDir,
                    ["tasks", "pipe.output"],
                    64,
                    {
                      lstat: (async (target: string, opts?: unknown) => {
                        if (target.endsWith("pipe.output")) {
                          return goodStat;
                        }
                        return realLstatForFifo(target, opts as never);
                      }) as typeof fs.lstat,
                    },
                  ),
                (err: unknown) =>
                  err instanceof AgentControlError &&
                  err.code === "unsupported",
              );
            } finally {
              await fs.unlink(fifoPath).catch(() => undefined);
            }

            // Simulate transient ancestor-symlink swap race: `tasks` is swapped
            // to a symlink pointing outside `rootDir` right before leaf `lstat`
            // + `open` (so `lst` and `fst` match the outside file!), then restored
            // right before `reverifyDirIdentity` (so `reverifyDirIdentity` passes).
            // The post-reverify leaf `(dev, ino)` + `/proc/self/fd` verification
            // MUST reject the opened outside-root descriptor!
            const outsideDir = path.join(dir, "outside-ancestor-swap");
            await fs.mkdir(outsideDir, { recursive: true, mode: 0o700 });
            const outsideLeaf = path.join(outsideDir, "b1.output");
            await fs.writeFile(outsideLeaf, "TOP SECRET OUTSIDE\n", "utf8");
            const backupTasksDir = path.join(dir, "tasks-real-backup");
            const realOpen = fs.open;
            let swapped = false;
            try {
              await assert.rejects(
                () =>
                  readSafeBoundedTailFile(rootDir, ["tasks", "b1.output"], 64, {
                    lstat: (async (target: string, opts?: unknown) => {
                      if (!swapped && target.endsWith("b1.output")) {
                        swapped = true;
                        await fs.rename(subDir, backupTasksDir);
                        await fs.symlink(outsideDir, subDir);
                      }
                      return fs.lstat(target, opts as never);
                    }) as typeof fs.lstat,
                    open: (async (target: string, flags?: unknown) => {
                      const handle = await realOpen(target, flags as number);
                      if (swapped) {
                        // Restore real `tasks` dir immediately after opening
                        // so `reverifyDirIdentity` sees the original dir.
                        await fs.unlink(subDir);
                        await fs.rename(backupTasksDir, subDir);
                        swapped = false;
                      }
                      return handle;
                    }) as typeof fs.open,
                  }),
                (err: unknown) =>
                  err instanceof AgentControlError &&
                  err.code === "runtime_unavailable",
              );
            } finally {
              if (swapped) {
                await fs.unlink(subDir).catch(() => undefined);
                await fs.rename(backupTasksDir, subDir).catch(() => undefined);
              }
            }
          }

          // Fail closed when O_NOFOLLOW === 0 and ino === 0n.
          const realLstat = fs.lstat;
          await assert.rejects(
            () =>
              readSafeBoundedTailFile(rootDir, ["tasks", "b1.output"], 64, {
                oNofollowFlag: 0,
                lstat: (async (target: string, opts?: unknown) => {
                  const st = await realLstat(target, opts as never);
                  if (
                    target.endsWith("b1.output") &&
                    typeof st.ino === "bigint"
                  ) {
                    return Object.assign(
                      Object.create(Object.getPrototypeOf(st)),
                      st,
                      {
                        ino: 0n,
                      },
                    );
                  }
                  return st;
                }) as typeof fs.lstat,
              }),
            (err: unknown) =>
              err instanceof AgentControlError && err.code === "unsupported",
          );

          // Non-regular file (directory passed as leaf) rejected.
          await assert.rejects(
            () => readSafeBoundedTailFile(rootDir, ["tasks"], 64),
            (err: unknown) =>
              err instanceof AgentControlError && err.code === "unsupported",
          );

          // Missing file -> task_not_found.
          await assert.rejects(
            () =>
              readSafeBoundedTailFile(rootDir, ["tasks", "missing.output"], 64),
            (err: unknown) =>
              err instanceof AgentControlError && err.code === "task_not_found",
          );
        });
      });
    });

    // ---------------------------------------------------------------------------
    // 2. Codex task logs + deterministic shell stop & child turn interrupt
    // ---------------------------------------------------------------------------
    suite("Codex task logs and deterministic stop", () => {
      test("reads live outputDelta ring buffer and stops managed shell via pre-dispatch list recheck + terminate", async () => {
        await withTempDir("p4-codex-shell-", async (codexHome) => {
          const threadId = "019c0000-0000-7000-8000-000000004001";
          await writeCodexRollout(codexHome, threadId, {
            title: "Codex Shell Stop",
          });

          let bgListItems: Array<{
            itemId: string;
            processId: string;
            command: string;
          }> = [
            { itemId: "item-42", processId: "proc-42", command: "sleep 60" },
          ];
          const terminatedIds: string[] = [];

          const { driver, transports } = makeCodexDriver(codexHome, {
            managedIdleTimeoutMs: 60_000,
            routes: {
              "thread/queue/list": () => EMPTY_QUEUE_LIST,
              "thread/resume": () => IDLE_THREAD_RESUME,
              "turn/start": () => ({ result: { turn: { id: "turn-1" } } }),
              "thread/backgroundTerminals/list": () => ({
                result: { data: bgListItems, nextCursor: null },
              }),
              "thread/backgroundTerminals/terminate": (params) => {
                terminatedIds.push(String(params.processId ?? ""));
                bgListItems = [];
                return { result: { terminated: true } };
              },
            },
          });

          try {
            await driver.sendMessage(threadId, { text: "Start bg server" });
            const transport = transports[0];
            // Emit live outputDelta for item-42 (background) and a foreground command item-fg.
            transport.emitNotification("item/commandExecution/outputDelta", {
              threadId,
              itemId: "item-42",
              delta: "Listening on :8080\nReady\n",
            });
            transport.emitNotification("item/commandExecution/outputDelta", {
              threadId,
              itemId: "item-fg",
              delta: "foreground output\n",
            });
            transport.emitNotification("item/completed", {
              threadId,
              item: {
                id: "item-fg",
                type: "commandExecution",
                aggregatedOutput: "foreground output\n",
              },
            });
            // Finish foreground turn so background shell stays active.
            transport.emitNotification("turn/completed", {
              threadId,
              turn: { id: "turn-1", status: "completed" },
            });

            const snap = await driver.refreshTaskSnapshot(threadId);
            assert.ok(snap);
            const shellTask = snap.tasks.find((t) => t.kind === "shell");
            assert.ok(shellTask, "expected managed running shell task");
            assert.equal(shellTask.id, "shell-item-42");
            assert.equal(shellTask.capabilities.readOutput, true);
            assert.equal(shellTask.capabilities.stop, true);

            // Foreground command buffer must NOT be exposed as a background task log.
            await assert.rejects(
              () => driver.readTaskOutput(threadId, "shell-item-fg"),
              (err: unknown) =>
                err instanceof AgentControlError &&
                err.code === "task_not_found",
            );

            // Read live tail output.
            const out = await driver.readTaskOutput(threadId, shellTask.id);
            assert.equal(out.content, "Listening on :8080\nReady\n");
            assert.equal(out.truncated, false);

            // Stale generation rejected with 409 task_conflict.
            await assert.rejects(
              () =>
                driver.stopTask(threadId, shellTask.id, {
                  generation: "wrong-generation",
                  revision: snap.revision,
                }),
              (err: unknown) =>
                err instanceof AgentControlError &&
                err.code === "task_conflict",
            );

            // If `processId` was reused by a different `itemId`, pre-dispatch list recheck rejects with 409.
            bgListItems = [
              { itemId: "item-reused", processId: "proc-42", command: "other" },
            ];
            await assert.rejects(
              () =>
                driver.stopTask(threadId, shellTask.id, {
                  generation: snap.generation,
                  revision: snap.revision,
                }),
              (err: unknown) =>
                err instanceof AgentControlError &&
                err.code === "task_conflict",
            );
            assert.deepEqual(terminatedIds, []);

            // Restore matching (itemId, processId) and re-snapshot.
            bgListItems = [
              { itemId: "item-42", processId: "proc-42", command: "sleep 60" },
            ];
            const snap2 = await driver.refreshTaskSnapshot(threadId);
            assert.ok(snap2);

            // Stop with matching snapshot generation calls list recheck + terminate (terminated: true).
            const stopRes = await driver.stopTask(threadId, shellTask.id, {
              generation: snap2.generation,
              revision: snap2.revision,
            });
            assert.deepEqual(stopRes, { stopped: true, action: "stopped" });
            assert.deepEqual(terminatedIds, ["proc-42"]);
          } finally {
            driver.dispose();
          }
        });
      });

      test("degrades Codex shell stop cleanly on -32601 unsupported RPC and interrupts active child turn with expectedTurnId", async () => {
        await withTempDir("p4-codex-child-", async (codexHome) => {
          const parentId = "019c0000-0000-7000-8000-000000004002";
          const childId = "019c0000-0000-7000-8000-000000004003";
          await writeCodexRollout(codexHome, parentId, {
            title: "Codex Parent",
          });

          let bgListData: Array<{
            itemId: string;
            processId: string;
            command: string;
          }> = [
            { itemId: "item-99", processId: "proc-99", command: "npm run dev" },
          ];
          const interruptCalls: Array<{ threadId: string; turnId: string }> =
            [];
          const { driver, transports } = makeCodexDriver(codexHome, {
            managedIdleTimeoutMs: 60_000,
            routes: {
              "thread/queue/list": () => EMPTY_QUEUE_LIST,
              "thread/resume": () => IDLE_THREAD_RESUME,
              "turn/start": () => ({ result: { turn: { id: "turn-parent" } } }),
              "thread/backgroundTerminals/list": () => ({
                result: {
                  data: bgListData,
                  nextCursor: null,
                },
              }),
              "thread/backgroundTerminals/terminate": () => ({
                error: { code: -32601, message: "Method not found" },
              }),
              "turn/interrupt": (params) => {
                interruptCalls.push({
                  threadId: String(params.threadId ?? ""),
                  turnId: String(params.turnId ?? ""),
                });
                return { result: {} };
              },
            },
          });

          try {
            await driver.sendMessage(parentId, { text: "Spawn child & shell" });
            const transport = transports[0];
            transport.emitNotification("turn/started", {
              threadId: childId,
              parentThreadId: parentId,
              turn: { id: "child-turn-7" },
            });

            const snap = await driver.refreshTaskSnapshot(parentId);
            assert.ok(snap);
            const shellTask = snap.tasks.find((t) => t.kind === "shell");
            const subTask = snap.tasks.find((t) => t.kind === "subagent");
            assert.ok(shellTask);
            assert.ok(subTask);
            assert.equal(subTask.activeChildTurnId, "child-turn-7");
            assert.equal(subTask.capabilities.stop, true);

            // Child interrupt with mismatched expectedTurnId -> 409 task_conflict.
            await assert.rejects(
              () =>
                driver.stopTask(parentId, subTask.id, {
                  generation: snap.generation,
                  revision: snap.revision,
                  expectedTurnId: "stale-turn-id",
                }),
              (err: unknown) =>
                err instanceof AgentControlError &&
                err.code === "task_conflict",
            );

            // Child interrupt with matching expectedTurnId succeeds.
            const subRes = await driver.stopTask(parentId, subTask.id, {
              generation: snap.generation,
              revision: snap.revision,
              expectedTurnId: "child-turn-7",
            });
            assert.deepEqual(subRes, { stopped: true, action: "interrupted" });
            assert.deepEqual(interruptCalls, [
              { threadId: childId, turnId: "child-turn-7" },
            ]);

            // Shell terminate receiving -32601 degrades `capabilities.stop` to false.
            const freshSnap = await driver.refreshTaskSnapshot(parentId);
            assert.ok(freshSnap);
            const freshShell = freshSnap.tasks.find((t) => t.kind === "shell")!;
            await assert.rejects(
              () =>
                driver.stopTask(parentId, freshShell.id, {
                  generation: freshSnap.generation,
                  revision: freshSnap.revision,
                }),
              (err: unknown) =>
                err instanceof AgentControlError && err.code === "unsupported",
            );
            const degradedSnap = driver.getCachedTaskSnapshot(parentId);
            assert.equal(
              degradedSnap?.tasks.find((t) => t.id === freshShell.id)
                ?.capabilities.stop,
              false,
            );
            // Splitting terminate vs list capability: `list` polling MUST stay active after terminate -32601!
            bgListData = [];
            const afterExitSnap = await driver.refreshTaskSnapshot(parentId);
            assert.equal(
              afterExitSnap?.tasks.some(
                (t) => t.id === freshShell.id && t.state === "running",
              ),
              false,
              "list polling must continue observing shell completion after terminate -32601",
            );
          } finally {
            driver.dispose();
          }
        });
      });

      test("Codex shell stop returns 409 task_conflict when terminate RPC responds with terminated: false", async () => {
        await withTempDir("p4-codex-term-false-", async (codexHome) => {
          const threadId = "019c0000-0000-7000-8000-000000004004";
          await writeCodexRollout(codexHome, threadId, {
            title: "Codex Terminate False",
          });

          const { driver, transports } = makeCodexDriver(codexHome, {
            managedIdleTimeoutMs: 60_000,
            routes: {
              "thread/queue/list": () => EMPTY_QUEUE_LIST,
              "thread/resume": () => IDLE_THREAD_RESUME,
              "turn/start": () => ({ result: { turn: { id: "turn-1" } } }),
              "thread/backgroundTerminals/list": () => ({
                result: {
                  data: [
                    {
                      itemId: "item-55",
                      processId: "proc-55",
                      command: "sleep 30",
                    },
                  ],
                  nextCursor: null,
                },
              }),
              "thread/backgroundTerminals/terminate": () => ({
                result: { terminated: false },
              }),
            },
          });

          try {
            await driver.sendMessage(threadId, { text: "Start bg" });
            transports[0].emitNotification("turn/completed", {
              threadId,
              turn: { id: "turn-1", status: "completed" },
            });
            const snap = await driver.refreshTaskSnapshot(threadId);
            const shellTask = snap?.tasks.find((t) => t.kind === "shell");
            assert.ok(snap && shellTask);
            await assert.rejects(
              () =>
                driver.stopTask(threadId, shellTask.id, {
                  generation: snap.generation,
                  revision: snap.revision,
                }),
              (err: unknown) =>
                err instanceof AgentControlError &&
                err.code === "task_conflict",
            );
          } finally {
            driver.dispose();
          }
        });
      });

      test("Codex requires both itemId and processId for shell Stop and preserves confirmed shell log buffer right after retirement", async () => {
        await withTempDir("p4-codex-r2-", async (codexHome) => {
          const threadId = "019c0000-0000-7000-8000-000000004005";
          await writeCodexRollout(codexHome, threadId, {
            title: "Codex R2 Strict Stop & Post-Exit Buffer",
          });

          let listData: Array<Record<string, unknown>> = [
            { processId: "proc-only-1", command: "sleep 10" },
            {
              itemId: "item-bg-2",
              processId: "proc-bg-2",
              command: "npm test",
            },
            {
              itemId: "item-silent-3",
              processId: "proc-silent-3",
              command: "sleep 1",
            },
          ];
          let terminateCalled = 0;
          const { driver, transports } = makeCodexDriver(codexHome, {
            managedIdleTimeoutMs: 60_000,
            routes: {
              "thread/queue/list": () => EMPTY_QUEUE_LIST,
              "thread/resume": () => IDLE_THREAD_RESUME,
              "turn/start": () => ({ result: { turn: { id: "turn-1" } } }),
              "thread/backgroundTerminals/list": () => ({
                result: { data: listData, nextCursor: null },
              }),
              "thread/backgroundTerminals/terminate": () => {
                terminateCalled += 1;
                return { result: { terminated: true } };
              },
            },
          });

          try {
            await driver.sendMessage(threadId, { text: "Run shells" });
            transports[0].emitNotification("turn/completed", {
              threadId,
              turn: { id: "turn-1", status: "completed" },
            });
            const snap = await driver.refreshTaskSnapshot(threadId);
            assert.ok(snap);

            // 1. Shell with processId ONLY (no itemId) must NOT expose stop and must reject stopTask.
            const procOnly = snap.tasks.find(
              (t) => t.id === "shell-proc-only-1",
            );
            assert.ok(procOnly);
            assert.equal(procOnly.capabilities.stop, false);
            await assert.rejects(
              () =>
                driver.stopTask(threadId, procOnly.id, {
                  generation: snap.generation,
                  revision: snap.revision,
                }),
              (err: unknown) =>
                err instanceof AgentControlError && err.code === "unsupported",
            );
            assert.equal(terminateCalled, 0);

            // 2. Confirmed bg shell receives partial post-resume outputDelta, is retired
            // FIRST by a `list` poll (making liveBgTerminals empty) and THEN receives
            // `item/completed` with fuller `aggregatedOutput` — retained buffer must NOT
            // be discarded AND fuller aggregate replaces partial post-resume delta!
            transports[0].emitNotification(
              "item/commandExecution/outputDelta",
              {
                threadId,
                itemId: "item-bg-2",
                delta: "test-pass-final\n",
              },
            );
            listData = [{ processId: "proc-only-1", command: "sleep 10" }];
            const afterPollRetire = await driver.refreshTaskSnapshot(threadId);
            assert.equal(
              afterPollRetire?.tasks.some((t) => t.id === "shell-item-bg-2"),
              false,
              "retired shell may temporarily disappear before disk projection catches up",
            );
            transports[0].emitNotification("item/completed", {
              threadId,
              item: {
                id: "item-bg-2",
                type: "commandExecution",
                command: "npm test",
                aggregatedOutput: "pre-resume-header\ntest-pass-final\n",
                exitCode: 0,
              },
            });
            const finalLog = await driver.readTaskOutput(
              threadId,
              "shell-item-bg-2",
            );
            assert.equal(
              finalLog.content,
              "pre-resume-header\ntest-pass-final\n",
            );

            // 3. Silent confirmed bg shell (zero output while running) retired by list poll
            // MUST still return empty `{ content: "", totalBytes: 0 }` on final refresh!
            const silentFinal = await driver.readTaskOutput(
              threadId,
              "shell-item-silent-3",
            );
            assert.deepEqual(silentFinal, {
              content: "",
              truncated: false,
              totalBytes: 0,
            });
          } finally {
            driver.dispose();
          }
        });
      });
    });

    // ---------------------------------------------------------------------------
    // 3. Claude task logs (Linux-only), stop_task, and subagent can_use_tool
    // ---------------------------------------------------------------------------
    suite("Claude task logs, stop_task & subagent approvals", () => {
      test("reads Linux /tmp/claude-<uid>/.../tasks/b*.output, stops local_bash via stop_task, and attributes subagent can_use_tool with foreground isolation", async () => {
        await withTempDir("p4-claude-", async (baseDir) => {
          const claudeHome = path.join(baseDir, "claude-home");
          const tmpRoot = path.join(baseDir, "tmp-root");
          const cwd = path.join(baseDir, "repo");
          await fs.mkdir(cwd, { recursive: true });
          await fs.mkdir(tmpRoot, { recursive: true });

          const nativeId = "11111111-2222-4333-8444-555555555555";
          const sessionPath = await writeClaudeSession(claudeHome, nativeId, {
            cwd,
            title: "Run shell and subagent",
          });
          const projectDir = path.dirname(sessionPath);
          const encodedProjectDir = path.basename(projectDir);
          const uid = process.getuid ? process.getuid() : 1000;
          const claudeTmpBase = path.join(tmpRoot, `claude-${uid}`);
          const tasksDir = path.join(
            claudeTmpBase,
            encodedProjectDir,
            nativeId,
            "tasks",
          );
          await fs.mkdir(tasksDir, { recursive: true, mode: 0o700 });
          await fs.chmod(claudeTmpBase, 0o700);
          await fs.writeFile(
            path.join(tasksDir, "b9abc1.output"),
            "line 1\nline 2\n",
            "utf8",
          );

          const stoppedTaskIds: string[] = [];
          const sentControlResponses: Array<Record<string, unknown>> = [];
          const transport = new ScriptedClaudeTransport({
            autoConfig: true,
            onSend: (msg) => {
              if (msg.type === "control_response") {
                sentControlResponses.push(msg);
              }
              return false;
            },
            onControlSend: (req, reqId, t) => {
              if (req.subtype === "stop_task") {
                stoppedTaskIds.push(String(req.task_id ?? ""));
                t.replyControlSuccess(reqId, {});
                return true;
              }
              return false;
            },
          });

          const { driver } = makeClaudeDriver(claudeHome, {
            platform: "linux",
            getTmpDir: () => tmpRoot,
            getUid: () => uid,
            createTransport: () => transport,
          });

          try {
            await driver.sendMessage(nativeId, { text: "Go" });
            // Emit task_started for local_bash and local_agent.
            transport.emit({
              type: "system",
              subtype: "task_started",
              task_id: "b9abc1",
              task_type: "local_bash",
              description: "Watch server",
            });
            transport.emit({
              type: "system",
              subtype: "task_started",
              task_id: "a7def2",
              task_type: "local_agent",
              description: "Code reviewer",
            });
            // Parent foreground turn completes while tasks stay active.
            transport.emitResult({ session_id: nativeId });
            await waitFor(() => !driver.hasActiveManagedTurn(nativeId));

            // Subagent emits a can_use_tool request with agent_id = a7def2.
            transport.emitCanUseTool("req-sub-claude-1", {
              tool_name: "Bash",
              input: { command: "git status" },
              ...({ agent_id: "a7def2" } as Record<string, unknown>),
            });

            const pending = driver.getPendingInteractions(nativeId);
            assert.equal(pending.length, 1);
            const subReqId = pending[0].requestId;
            assert.equal(pending[0].origin?.taskId, "sub-a7def2");
            assert.equal(pending[0].origin?.label, "Code reviewer");
            assert.equal(
              pending[0].actions?.includes("cancel"),
              false,
              "child-origin approval must omit session-wide cancel",
            );

            // Foreground isolation: parent status stays idle, hasActiveManagedTurn false,
            // and Delete without confirmBackgroundStop returns 409 background_tasks_running (not turn_in_progress).
            assert.equal(driver.hasActiveManagedTurn(nativeId), false);
            const session = await driver.getSession(nativeId);
            assert.equal(session?.status, "idle");
            assert.equal(session?.pendingInteractions?.length, 1);

            // Responding with cancel is rejected by driver.
            await assert.rejects(
              () =>
                driver.respondInteraction(nativeId, subReqId, {
                  kind: "cancel",
                }),
              (err: unknown) =>
                err instanceof AgentControlError && err.code === "unsupported",
            );

            // Snapshot exposes readOutput + stop on local_bash, pendingInteractionIds on local_agent.
            const snap = await driver.refreshTaskSnapshot(nativeId);
            assert.ok(snap);
            const shellTask = snap.tasks.find((t) => t.id === "shell-b9abc1");
            const subTask = snap.tasks.find((t) => t.id === "sub-a7def2");
            assert.ok(shellTask);
            assert.ok(subTask);
            assert.equal(shellTask.capabilities.readOutput, true);
            assert.equal(shellTask.capabilities.stop, true);
            assert.equal(subTask.capabilities.readOutput, false);
            assert.equal(subTask.capabilities.stop, false);
            assert.deepEqual(subTask.pendingInteractionIds, [subReqId]);

            // Read shell output from Linux /tmp/claude-<uid>/.../tasks/b9abc1.output.
            // Guard the real-filesystem ownership read on win32 where synthetic POSIX
            // uid/mode semantics differ from Linux.
            if (process.platform !== "win32") {
              const out = await driver.readTaskOutput(nativeId, shellTask.id);
              assert.equal(out.content, "line 1\nline 2\n");
              assert.equal(out.truncated, false);
            }

            // Subagent task output rejected.
            await assert.rejects(
              () => driver.readTaskOutput(nativeId, subTask.id),
              (err: unknown) =>
                err instanceof AgentControlError && err.code === "unsupported",
            );

            // Stop local_bash via stop_task.
            const stopRes = await driver.stopTask(nativeId, shellTask.id, {
              generation: snap.generation,
              revision: snap.revision,
            });
            assert.deepEqual(stopRes, { stopped: true, action: "stopped" });
            assert.deepEqual(stoppedTaskIds, ["b9abc1"]);

            // Unverified non-local_bash task_type must NOT expose capabilities.stop or allow stopTask.
            transport.emit({
              type: "system",
              subtype: "task_started",
              task_id: "x1234",
              task_type: "remote_mcp_worker",
              description: "Custom worker",
            });
            const snapWithUnknown = await driver.refreshTaskSnapshot(nativeId);
            const unknownTask = snapWithUnknown?.tasks.find(
              (t) => t.id === "shell-x1234",
            );
            assert.ok(unknownTask);
            assert.equal(unknownTask.capabilities.stop, false);
            await assert.rejects(
              () =>
                driver.stopTask(nativeId, unknownTask.id, {
                  generation: snapWithUnknown!.generation,
                  revision: snapWithUnknown!.revision,
                }),
              (err: unknown) =>
                err instanceof AgentControlError && err.code === "unsupported",
            );

            // Approve child request cleanly.
            await driver.respondInteraction(nativeId, subReqId, {
              kind: "approval",
              decision: "accept",
            });
            assert.equal(driver.getPendingInteractions(nativeId).length, 0);
            assert.equal(sentControlResponses.length, 1);
          } finally {
            driver.dispose();
          }
        });
      });

      test("Claude stop_task classifies 'Unknown task' as 409 task_conflict without latching stopTaskUnsupported", async () => {
        await withTempDir("p4-claude-unknown-task-", async (baseDir) => {
          const claudeHome = path.join(baseDir, "claude-home");
          const cwd = path.join(baseDir, "repo");
          await fs.mkdir(cwd, { recursive: true });
          const nativeId = "11111111-2222-4333-8444-777777777777";
          await writeClaudeSession(claudeHome, nativeId, {
            cwd,
            title: "Stop",
          });

          let callCount = 0;
          const transport = new ScriptedClaudeTransport({
            autoConfig: true,
            onControlSend: (req, reqId, t) => {
              if (req.subtype === "stop_task") {
                callCount += 1;
                if (callCount === 1) {
                  t.replyControlError(reqId, "Unknown task: b-gone");
                } else {
                  t.replyControlSuccess(reqId, {});
                }
                return true;
              }
              return false;
            },
          });
          const { driver } = makeClaudeDriver(claudeHome, {
            platform: "linux",
            createTransport: () => transport,
          });
          try {
            await driver.sendMessage(nativeId, { text: "Go" });
            transport.emit({
              type: "system",
              subtype: "task_started",
              task_id: "b-gone",
              task_type: "local_bash",
              description: "First shell",
            });
            transport.emit({
              type: "system",
              subtype: "task_started",
              task_id: "b-live",
              task_type: "local_bash",
              description: "Second shell",
            });
            const snap = await driver.refreshTaskSnapshot(nativeId);
            assert.ok(snap);
            await assert.rejects(
              () =>
                driver.stopTask(nativeId, "shell-b-gone", {
                  generation: snap.generation,
                  revision: snap.revision,
                }),
              (err: unknown) =>
                err instanceof AgentControlError &&
                err.code === "task_conflict",
            );
            // Second shell must still be stoppable (stopTaskUnsupported was NOT latched).
            const snapAfter = await driver.refreshTaskSnapshot(nativeId);
            assert.equal(
              snapAfter?.tasks.find((t) => t.id === "shell-b-live")
                ?.capabilities.stop,
              true,
            );
            const okRes = await driver.stopTask(nativeId, "shell-b-live", {
              generation: snapAfter!.generation,
              revision: snapAfter!.revision,
            });
            assert.deepEqual(okRes, { stopped: true, action: "stopped" });
          } finally {
            driver.dispose();
          }
        });
      });

      test("Claude stop_task classifies '-32601: Method not found' as unsupported and rejects stale revision after task ID reuse", async () => {
        await withTempDir("p4-claude-r2-", async (baseDir) => {
          const claudeHome = path.join(baseDir, "claude-home");
          const cwd = path.join(baseDir, "repo");
          await fs.mkdir(cwd, { recursive: true });
          const nativeId = "11111111-2222-4333-8444-888888888888";
          await writeClaudeSession(claudeHome, nativeId, { cwd, title: "R2" });

          let stopCalls = 0;
          const transport = new ScriptedClaudeTransport({
            autoConfig: true,
            onControlSend: (req, reqId, t) => {
              if (req.subtype === "stop_task") {
                stopCalls += 1;
                t.replyControlError(
                  reqId,
                  "RPC error -32601: Method not found",
                );
                return true;
              }
              return false;
            },
          });
          const { driver } = makeClaudeDriver(claudeHome, {
            platform: "linux",
            createTransport: () => transport,
          });
          try {
            await driver.sendMessage(nativeId, { text: "Go" });
            // Launch first invocation of `b-reuse` via `tool_use_result` background Bash
            // (without prior task_started) so `nativeTaskType: local_bash` is inferred.
            transport.emit({
              type: "user",
              message: {
                role: "user",
                content: [
                  {
                    type: "tool_result",
                    tool_use_id: "tu-bash-1",
                    content: "Command running in background with ID: b-reuse",
                  },
                ],
              },
              tool_use_result: {
                backgroundTaskId: "b-reuse",
                isAsync: true,
              },
            });
            const firstSnap = await driver.refreshTaskSnapshot(nativeId);
            assert.ok(firstSnap);
            const firstTask = firstSnap.tasks.find(
              (t) => t.id === "shell-b-reuse",
            );
            assert.ok(firstTask);
            assert.equal(firstTask.capabilities.stop, true);

            // Complete first invocation, then relaunch with the SAME nativeTaskId.
            transport.emit({
              type: "system",
              subtype: "task_notification",
              task_id: "b-reuse",
              tool_use_id: "tu-bash-1",
              status: "completed",
              summary: "first done",
            });
            transport.emit({
              type: "system",
              subtype: "task_started",
              task_id: "b-reuse",
              tool_use_id: "tu-bash-2",
              task_type: "local_bash",
              description: "second run",
            });
            const secondSnap = await driver.refreshTaskSnapshot(nativeId);
            assert.ok(secondSnap);
            assert.equal(secondSnap.generation, firstSnap.generation);
            assert.ok(secondSnap.revision > firstSnap.revision);

            // Stale Stop click captured from firstSnap (same generation, older revision)
            // MUST fail with 409 task_conflict and NOT touch the replacement invocation!
            await assert.rejects(
              () =>
                driver.stopTask(nativeId, "shell-b-reuse", {
                  generation: firstSnap.generation,
                  revision: firstSnap.revision,
                }),
              (err: unknown) =>
                err instanceof AgentControlError &&
                err.code === "task_conflict",
            );
            assert.equal(stopCalls, 0);

            // Fresh Stop click hits "-32601: Method not found" -> returns unsupported AND
            // latches stopTaskUnsupported (disabling capabilities.stop).
            await assert.rejects(
              () =>
                driver.stopTask(nativeId, "shell-b-reuse", {
                  generation: secondSnap.generation,
                  revision: secondSnap.revision,
                }),
              (err: unknown) =>
                err instanceof AgentControlError && err.code === "unsupported",
            );
            assert.equal(stopCalls, 1);
            const degraded = await driver.refreshTaskSnapshot(nativeId);
            assert.equal(
              degraded?.tasks.find((t) => t.id === "shell-b-reuse")
                ?.capabilities.stop,
              false,
            );
          } finally {
            driver.dispose();
          }
        });
      });

      test("rejects Claude task log read on non-Linux platforms", async () => {
        await withTempDir("p4-claude-mac-", async (baseDir) => {
          const claudeHome = path.join(baseDir, "claude-home");
          const cwd = path.join(baseDir, "repo");
          await fs.mkdir(cwd, { recursive: true });
          const nativeId = "11111111-2222-4333-8444-666666666666";
          await writeClaudeSession(claudeHome, nativeId, {
            cwd,
            title: "Run shell",
          });
          const transport = new ScriptedClaudeTransport({ autoConfig: true });
          const { driver } = makeClaudeDriver(claudeHome, {
            platform: "darwin",
            createTransport: () => transport,
          });
          try {
            await driver.sendMessage(nativeId, { text: "Go" });
            transport.emit({
              type: "system",
              subtype: "task_started",
              task_id: "b1234",
              task_type: "local_bash",
              description: "Watch",
            });
            const snap = await driver.refreshTaskSnapshot(nativeId);
            const shellTask = snap?.tasks.find((t) => t.id === "shell-b1234");
            assert.ok(shellTask);
            assert.equal(shellTask.capabilities.readOutput, false);
            await assert.rejects(
              () => driver.readTaskOutput(nativeId, shellTask.id),
              (err: unknown) =>
                err instanceof AgentControlError && err.code === "unsupported",
            );
          } finally {
            driver.dispose();
          }
        });
      });
    });

    // ---------------------------------------------------------------------------
    // 4. Copilot shell output buffer + events.jsonl subagent permission correlation
    // ---------------------------------------------------------------------------
    suite("Copilot shell output & subagent permission correlation", () => {
      test("captures tool.shell_output ring buffer (migrating placeholder callId -> shellId) and correlates subagent permissions via events.jsonl", async () => {
        await withTempDir("p4-copilot-", async (tmpDir) => {
          const copilotHome = path.join(tmpDir, "copilot-home");
          const cwd = path.join(tmpDir, "workspace");
          await fs.mkdir(cwd, { recursive: true });
          const nativeId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0001";
          await seedCopilotSession(copilotHome, nativeId, cwd);

          const transport = new ScriptedAcpTransport();
          const driver = new CopilotDriver({
            getCopilotHome: () => copilotHome,
            checkCliAvailable: async () => true,
            isPidAlive: () => false,
            createTransport: () => transport,
            permissionCorrelationDelayMs: 5,
            permissionCorrelationRetries: 2,
            idleTimeoutMs: 60_000,
          });

          try {
            await driver.sendMessage(nativeId, { text: "Run bg work" });
            const eventsPath = path.join(
              copilotHome,
              "session-state",
              nativeId,
              "events.jsonl",
            );

            // 1. Async bash starts on disk, then vendor `tool.shell_output` arrives
            // BEFORE `tool.execution_complete` reveals `shellId: sh-7`.
            await fs.appendFile(
              eventsPath,
              jsonl({
                type: "tool.execution_start",
                id: "te-bash-1",
                timestamp: TS,
                data: {
                  toolCallId: "call-bash-1",
                  toolName: "bash",
                  arguments: { command: "npm run dev", mode: "async" },
                },
              }),
              "utf8",
            );
            await driver.refreshTaskSnapshot(nativeId);

            transport.emit({
              jsonrpc: "2.0",
              method: "github.com/copilot/sessionEvent",
              params: {
                sessionId: nativeId,
                type: "tool.shell_output",
                data: {
                  toolCallId: "call-bash-1",
                  text: "chunk-1\n",
                },
              },
            });

            // 2. `tool.execution_complete` reveals `shellId: sh-7` (migrating placeholder buffer),
            // and a subagent launches with a child `permission.requested` record.
            await fs.appendFile(
              eventsPath,
              jsonl(
                {
                  type: "tool.execution_complete",
                  id: "te-bash-1-done",
                  timestamp: TS,
                  data: {
                    toolCallId: "call-bash-1",
                    success: true,
                    result: {
                      content: "Command started with shellId: sh-7",
                    },
                  },
                },
                {
                  type: "subagent.started",
                  id: "sa-1",
                  timestamp: TS,
                  agentId: "agent-exp-1",
                  data: {
                    toolCallId: "call-sub-spawn",
                    agentName: "Explore",
                    agentDisplayName: "Code Explorer",
                  },
                },
                {
                  type: "permission.requested",
                  id: "pr-1",
                  timestamp: TS,
                  agentId: "agent-exp-1",
                  data: {
                    requestId: "pr-req-1",
                    permissionRequest: {
                      kind: "shell",
                      toolCallId: "child-call-55",
                    },
                  },
                },
              ),
              "utf8",
            );

            // Finish parent foreground turn (triggers disk poll -> migrates buffer to `shell-sh-7`).
            assert.ok(transport.pendingPromptId !== undefined);
            transport.replyResult(transport.pendingPromptId, {
              stopReason: "end_turn",
            });
            await waitFor(() => !driver.hasActiveManagedTurn(nativeId));

            // 3. Subsequent `tool.shell_output` with only `toolCallId` routes directly into `shell-sh-7`.
            transport.emit({
              jsonrpc: "2.0",
              method: "github.com/copilot/sessionEvent",
              params: {
                sessionId: nativeId,
                type: "tool.shell_output",
                data: {
                  toolCallId: "call-bash-1",
                  text: "chunk-2\n",
                },
              },
            });

            // Verify shell log migrated to `shell-sh-7` and combines both chunks.
            const snap = await driver.refreshTaskSnapshot(nativeId);
            assert.ok(snap);
            const shellTask = snap.tasks.find((t) => t.id === "shell-sh-7");
            assert.ok(shellTask, "expected migrated shell-sh-7 task");
            assert.equal(shellTask.capabilities.readOutput, true);
            const output = await driver.readTaskOutput(nativeId, "shell-sh-7");
            assert.equal(output.content, "chunk-1\nchunk-2\n");

            // Emit ACP session/request_permission matching child-call-55.
            transport.emit({
              jsonrpc: "2.0",
              id: 901,
              method: "session/request_permission",
              params: {
                sessionId: nativeId,
                toolCall: {
                  toolCallId: "child-call-55",
                  title: "Run child bash",
                  kind: "execute",
                },
                options: [
                  { optionId: "allow_once", name: "Allow", kind: "allow_once" },
                  {
                    optionId: "reject_once",
                    name: "Deny",
                    kind: "reject_once",
                  },
                ],
              },
            });

            await waitFor(
              () => driver.getPendingInteractions(nativeId).length === 1,
            );
            const [childApproval] = driver.getPendingInteractions(nativeId);
            assert.equal(childApproval.origin?.taskId, "sub-agent-exp-1");
            assert.equal(childApproval.actions?.includes("cancel"), false);

            // Foreground isolation: parent status stays idle, hasActiveManagedTurn false.
            assert.equal(driver.hasActiveManagedTurn(nativeId), false);
            const session = await driver.getSession(nativeId);
            assert.equal(session?.status, "idle");

            // Responding with cancel is rejected.
            await assert.rejects(
              () =>
                driver.respondInteraction(nativeId, childApproval.requestId, {
                  kind: "cancel",
                }),
              (err: unknown) =>
                err instanceof AgentControlError && err.code === "unsupported",
            );

            // Unmatched permission while subagent is active still conservatively omits cancel.
            transport.emit({
              jsonrpc: "2.0",
              id: 902,
              method: "session/request_permission",
              params: {
                sessionId: nativeId,
                toolCall: {
                  toolCallId: "uncorrelated-call-99",
                  title: "Unknown origin tool",
                  kind: "execute",
                },
                options: [
                  { optionId: "allow_once", name: "Allow", kind: "allow_once" },
                  {
                    optionId: "reject_once",
                    name: "Deny",
                    kind: "reject_once",
                  },
                ],
              },
            });
            await waitFor(
              () => driver.getPendingInteractions(nativeId).length === 2,
            );
            const unmatched = driver
              .getPendingInteractions(nativeId)
              .find((p) => p.title.includes("Unknown origin tool"));
            assert.ok(unmatched);
            assert.deepEqual(unmatched.origin, {});
            assert.equal(
              unmatched.actions?.includes("cancel"),
              false,
              "conservative omitCancel while subagent active",
            );
            // Uncertain approval uses empty object `origin: {}` so SessionHub and UI
            // never treat it as foreground, parent stays idle, and interruptTurn rejects.
            assert.equal(driver.hasActiveManagedTurn(nativeId), false);
            const sessionAfterUnmatched = await driver.getSession(nativeId);
            assert.equal(sessionAfterUnmatched?.status, "idle");
            await assert.rejects(
              () => driver.interruptTurn(nativeId),
              (err: unknown) =>
                err instanceof AgentControlError &&
                err.code === "turn_not_running",
            );

            // Reused shellId (`sh-7`) on a new callId (`call-bash-2`) resets prior output buffer cleanly
            // EVEN WHEN early `tool.shell_output` already carries `shellId: "sh-7"` alongside `toolCallId`!
            await fs.appendFile(
              eventsPath,
              jsonl(
                {
                  type: "system.notification",
                  id: "sh7-done",
                  timestamp: TS,
                  data: {
                    content: "done",
                    kind: {
                      type: "shell_completed",
                      shellId: "sh-7",
                      exitCode: 0,
                    },
                  },
                },
                {
                  type: "tool.execution_start",
                  id: "te-bash-2",
                  timestamp: TS,
                  data: {
                    toolCallId: "call-bash-2",
                    toolName: "bash",
                    arguments: { command: "echo fresh", mode: "async" },
                  },
                },
              ),
              "utf8",
            );
            await driver.refreshTaskSnapshot(nativeId);
            transport.emit({
              jsonrpc: "2.0",
              method: "github.com/copilot/sessionEvent",
              params: {
                sessionId: nativeId,
                type: "tool.shell_output",
                data: {
                  toolCallId: "call-bash-2",
                  shellId: "sh-7",
                  text: "fresh-only\n",
                },
              },
            });
            await fs.appendFile(
              eventsPath,
              jsonl({
                type: "tool.execution_complete",
                id: "te-bash-2-done",
                timestamp: TS,
                data: {
                  toolCallId: "call-bash-2",
                  success: true,
                  result: { content: "Command started with shellId: sh-7" },
                },
              }),
              "utf8",
            );
            await driver.refreshTaskSnapshot(nativeId);
            const reusedOut = await driver.readTaskOutput(
              nativeId,
              "shell-sh-7",
            );
            assert.equal(reusedOut.content, "fresh-only\n");
            assert.equal(
              reusedOut.totalBytes,
              Buffer.byteLength("fresh-only\n"),
            );
          } finally {
            driver.dispose();
          }
        });
      });

      test("ACP interruptTurn sends cancelled wire responses for pending child approvals and cancels in-flight async permission resolutions", async () => {
        await withTempDir("p4-acp-interrupt-", async (tmpDir) => {
          const copilotHome = path.join(tmpDir, "copilot-home");
          const cwd = path.join(tmpDir, "workspace");
          await fs.mkdir(cwd, { recursive: true });
          const nativeId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0002";
          await seedCopilotSession(copilotHome, nativeId, cwd);

          const transport = new ScriptedAcpTransport();
          const driver = new CopilotDriver({
            getCopilotHome: () => copilotHome,
            checkCliAvailable: async () => true,
            isPidAlive: () => false,
            createTransport: () => transport,
            permissionCorrelationDelayMs: 40,
            permissionCorrelationRetries: 2,
            idleTimeoutMs: 60_000,
          });

          try {
            await driver.sendMessage(nativeId, { text: "Run with child" });
            const eventsPath = path.join(
              copilotHome,
              "session-state",
              nativeId,
              "events.jsonl",
            );
            await fs.appendFile(
              eventsPath,
              jsonl(
                {
                  type: "subagent.started",
                  id: "sa-int-1",
                  timestamp: TS,
                  agentId: "agent-int-1",
                  data: {
                    toolCallId: "call-sub-int",
                    agentName: "Explore",
                    agentDisplayName: "Interrupt Worker",
                  },
                },
                {
                  type: "permission.requested",
                  id: "pr-int-1",
                  timestamp: TS,
                  agentId: "agent-int-1",
                  data: {
                    requestId: "pr-req-int",
                    permissionRequest: {
                      kind: "shell",
                      toolCallId: "child-call-int-1",
                    },
                  },
                },
              ),
              "utf8",
            );
            await driver.refreshTaskSnapshot(nativeId);

            // 1. Registered child approval while parent turn is active.
            transport.emit({
              jsonrpc: "2.0",
              id: 951,
              method: "session/request_permission",
              params: {
                sessionId: nativeId,
                toolCall: {
                  toolCallId: "child-call-int-1",
                  title: "Child tool 1",
                  kind: "execute",
                },
                options: [
                  { optionId: "allow_once", name: "Allow", kind: "allow_once" },
                ],
              },
            });
            await waitFor(
              () => driver.getPendingInteractions(nativeId).length === 1,
            );

            // 2. Second permission enters async correlation (~80ms) right before interruptTurn!
            transport.emit({
              jsonrpc: "2.0",
              id: 952,
              method: "session/request_permission",
              params: {
                sessionId: nativeId,
                toolCall: {
                  toolCallId: "slow-uncorrelated-call-952",
                  title: "Slow resolving tool",
                  kind: "execute",
                },
                options: [
                  { optionId: "allow_once", name: "Allow", kind: "allow_once" },
                ],
              },
            });

            // Interrupt parent turn while 951 is pending and 952 is still resolving.
            // Also verify 951 receives its cancelled wire response BEFORE the prompt
            // settles (preventing a CLI deadlock when prompt waits on permission).
            await driver.interruptTurn(nativeId);
            assert.ok(
              transport.sent.some(
                (m) =>
                  m.id === 951 &&
                  (m.result as { outcome?: { outcome?: string } } | undefined)
                    ?.outcome?.outcome === "cancelled",
              ),
              "interruptTurn must answer pending child/uncertain approval BEFORE prompt settles",
            );
            assert.ok(transport.pendingPromptId !== undefined);
            transport.replyResult(transport.pendingPromptId, {
              stopReason: "cancelled",
            });
            await waitFor(() => !driver.hasActiveManagedTurn(nativeId));
            await sleep(120);

            // Both 951 (registered child) and 952 (in-flight resolving) MUST receive cancelled wire responses
            // and NEITHER may remain pending afterward!
            assert.equal(driver.getPendingInteractions(nativeId).length, 0);
            const sentIds = transport.sent
              .filter((m) => m.id === 951 || m.id === 952)
              .map((m) => ({
                id: m.id,
                outcome: (
                  m.result as { outcome?: { outcome?: string } } | undefined
                )?.outcome?.outcome,
              }));
            assert.deepEqual(
              sentIds.find((s) => s.id === 951),
              { id: 951, outcome: "cancelled" },
            );
            assert.deepEqual(
              sentIds.find((s) => s.id === 952),
              { id: 952, outcome: "cancelled" },
            );

            // Also verify uncertain (`origin: {}`, `omitCancel: true`) approval during an active
            // parent turn is answered synchronously by `interruptTurn` before prompt settles.
            await driver.sendMessage(nativeId, { text: "Second turn" });
            transport.emit({
              jsonrpc: "2.0",
              id: 953,
              method: "session/request_permission",
              params: {
                sessionId: nativeId,
                toolCall: {
                  toolCallId: "uncorrelated-parent-call-953",
                  title: "Uncertain origin tool during active turn",
                  kind: "execute",
                },
                options: [
                  { optionId: "allow_once", name: "Allow", kind: "allow_once" },
                ],
              },
            });
            await waitFor(
              () => driver.getPendingInteractions(nativeId).length === 1,
            );
            assert.deepEqual(
              driver.getPendingInteractions(nativeId)[0].origin,
              {},
            );
            await driver.interruptTurn(nativeId);
            // Scripted CLI only settles the cancelled prompt AFTER 953 gets cancelled!
            assert.ok(
              transport.sent.some(
                (m) =>
                  m.id === 953 &&
                  (m.result as { outcome?: { outcome?: string } } | undefined)
                    ?.outcome?.outcome === "cancelled",
              ),
              "interruptTurn must answer uncertain approval synchronously before prompt settles",
            );
            assert.ok(transport.pendingPromptId !== undefined);
            transport.replyResult(transport.pendingPromptId, {
              stopReason: "cancelled",
            });
            await waitFor(() => !driver.hasActiveManagedTurn(nativeId));
            assert.equal(driver.getPendingInteractions(nativeId).length, 0);

            // Also verify cancelling a foreground approval (decision: "cancel") during
            // an active turn cleans up sibling child approvals AND in-flight async
            // permission resolutions symmetrically with interruptTurn!
            // First finish the subagent so a foreground approval can register cleanly,
            // then start a third turn with a foreground approval, a child approval,
            // and an in-flight async resolving permission.
            await fs.appendFile(
              eventsPath,
              jsonl({
                type: "subagent.completed",
                id: "sa-int-1-done",
                timestamp: TS,
                agentId: "agent-int-1",
                data: { toolCallId: "call-sub-int" },
              }),
              "utf8",
            );
            await driver.refreshTaskSnapshot(nativeId);
            await driver.sendMessage(nativeId, { text: "Third turn" });
            transport.emit({
              jsonrpc: "2.0",
              id: 960,
              method: "session/request_permission",
              params: {
                sessionId: nativeId,
                toolCall: {
                  toolCallId: "fg-call-960",
                  title: "Foreground tool 960",
                  kind: "execute",
                },
                options: [
                  { optionId: "allow_once", name: "Allow", kind: "allow_once" },
                ],
              },
            });
            await waitFor(
              () => driver.getPendingInteractions(nativeId).length === 1,
            );
            const fgReqId =
              driver.getPendingInteractions(nativeId)[0].requestId;
            await fs.appendFile(
              eventsPath,
              jsonl(
                {
                  type: "subagent.started",
                  id: "sa-int-2",
                  timestamp: TS,
                  agentId: "agent-int-2",
                  data: {
                    toolCallId: "call-sub-int-2",
                    agentName: "Explore",
                    agentDisplayName: "Sibling Worker",
                  },
                },
                {
                  type: "permission.requested",
                  id: "pr-int-2",
                  timestamp: TS,
                  agentId: "agent-int-2",
                  data: {
                    requestId: "pr-req-int-2",
                    permissionRequest: {
                      kind: "shell",
                      toolCallId: "child-call-int-961",
                    },
                  },
                },
              ),
              "utf8",
            );
            await driver.refreshTaskSnapshot(nativeId);
            // Register sibling child approval 961.
            transport.emit({
              jsonrpc: "2.0",
              id: 961,
              method: "session/request_permission",
              params: {
                sessionId: nativeId,
                toolCall: {
                  toolCallId: "child-call-int-961",
                  title: "Sibling child tool 961",
                  kind: "execute",
                },
                options: [
                  { optionId: "allow_once", name: "Allow", kind: "allow_once" },
                ],
              },
            });
            await waitFor(
              () => driver.getPendingInteractions(nativeId).length === 2,
            );
            // Trigger in-flight async resolving permission 962 right before cancelling fg 960.
            transport.emit({
              jsonrpc: "2.0",
              id: 962,
              method: "session/request_permission",
              params: {
                sessionId: nativeId,
                toolCall: {
                  toolCallId: "slow-resolving-962",
                  title: "Slow resolving 962",
                  kind: "execute",
                },
                options: [
                  { optionId: "allow_once", name: "Allow", kind: "allow_once" },
                ],
              },
            });
            await driver.respondInteraction(nativeId, fgReqId, {
              kind: "approval",
              decision: "cancel",
            });
            // All three (fg 960, sibling child 961, in-flight resolving 962) must be
            // cancelled immediately BEFORE the prompt settles!
            for (const expectedId of [960, 961, 962]) {
              assert.ok(
                transport.sent.some(
                  (m) =>
                    m.id === expectedId &&
                    (m.result as { outcome?: { outcome?: string } } | undefined)
                      ?.outcome?.outcome === "cancelled",
                ),
                `expected permission ${expectedId} to receive cancelled response`,
              );
            }
            assert.ok(transport.pendingPromptId !== undefined);
            transport.replyResult(transport.pendingPromptId, {
              stopReason: "cancelled",
            });
            await waitFor(() => !driver.hasActiveManagedTurn(nativeId));
            await sleep(120);
            assert.equal(driver.getPendingInteractions(nativeId).length, 0);
          } finally {
            driver.dispose();
          }
        });
      });
    });

    // ---------------------------------------------------------------------------
    // 5. Antigravity task-N.log & <childId>:<rawCallId> subagent permissions
    // ---------------------------------------------------------------------------
    suite("Antigravity task logs & subagent permission attribution", () => {
      test("reads bounded tail from tasks/task-N.log and attributes <childId>:<rawCallId> permission with foreground isolation", async () => {
        await withTempDir("p4-agy-", async (tmpDir) => {
          const agyHome = path.join(tmpDir, "agy-home");
          const cwd = path.join(tmpDir, "workspace");
          await fs.mkdir(cwd, { recursive: true });
          const nativeId = "bbbbbbbb-cccc-4ddd-8eee-ffffffff0001";
          const childId = "cccccccc-dddd-4eee-8fff-aaaaaaaa0002";

          await seedAgyManagedSession(agyHome, nativeId);
          const agyTranscriptPath = path.join(
            agyHome,
            "brain",
            nativeId,
            ".system_generated",
            "logs",
            "transcript_full.jsonl",
          );
          await fs.writeFile(
            agyTranscriptPath,
            jsonl(
              {
                step_index: 1,
                type: "USER_INPUT",
                status: "DONE",
                created_at: TS,
                content: "<USER_REQUEST>Run shell and subagent</USER_REQUEST>",
              },
              {
                step_index: 2,
                type: "GENERIC",
                status: "RUNNING",
                created_at: TS,
                content: `Task Description: Build watcher\ntask id: ${nativeId}/task-2\n`,
              },
            ),
            "utf8",
          );
          await fs.writeFile(
            path.join(agyHome, "history.jsonl"),
            jsonl({
              conversationId: nativeId,
              workspace: cwd,
              timestamp: Date.parse(TS),
            }),
            "utf8",
          );

          const tasksDir = path.join(
            agyHome,
            "brain",
            nativeId,
            ".system_generated",
            "tasks",
          );
          await fs.mkdir(tasksDir, { recursive: true });
          await fs.writeFile(
            path.join(tasksDir, "task-2.log"),
            "watcher started\ncompiled ok\n",
            "utf8",
          );

          const subagentsDir = path.join(
            agyHome,
            "brain",
            nativeId,
            ".system_generated",
            "subagents",
          );
          await fs.mkdir(subagentsDir, { recursive: true });
          await fs.writeFile(
            path.join(subagentsDir, `${childId}.json`),
            JSON.stringify({
              subagentDescriptor: { role: "Agy Research Worker" },
            }),
            "utf8",
          );

          const transport = new ScriptedAcpTransport();
          const driver = new AgyDriver({
            getAgyHome: () => agyHome,
            getHomeDir: () => tmpDir,
            checkCliAvailable: async () => true,
            isPresenceLocked: async () => false,
            createTransport: () => transport,
            idleTimeoutMs: 60_000,
          });

          try {
            await driver.sendMessage(nativeId, { text: "Check progress" });
            assert.ok(transport.pendingPromptId !== undefined);
            transport.replyResult(transport.pendingPromptId, {
              stopReason: "end_turn",
            });
            await waitFor(() => !driver.hasActiveManagedTurn(nativeId));

            const snap = await driver.refreshTaskSnapshot(nativeId);
            assert.ok(snap);
            const shellTask = snap.tasks.find((t) => t.id === "shell-task-2");
            assert.ok(shellTask);
            assert.equal(shellTask.capabilities.readOutput, true);

            const out = await driver.readTaskOutput(nativeId, "shell-task-2");
            assert.equal(out.content, "watcher started\ncompiled ok\n");
            assert.equal(out.truncated, false);

            // Emit ACP permission request with `<childId>:<rawCallId>`.
            transport.emit({
              jsonrpc: "2.0",
              id: 701,
              method: "session/request_permission",
              params: {
                sessionId: nativeId,
                toolCall: {
                  toolCallId: `${childId}:call-raw-1`,
                  title: "Edit file in subagent",
                  kind: "edit",
                },
                options: [
                  { optionId: "allow_once", name: "Allow", kind: "allow_once" },
                  {
                    optionId: "reject_once",
                    name: "Deny",
                    kind: "reject_once",
                  },
                ],
              },
            });
            await waitFor(
              () => driver.getPendingInteractions(nativeId).length === 1,
            );
            const [pending] = driver.getPendingInteractions(nativeId);
            assert.equal(pending.origin?.taskId, `sub-${childId}`);
            assert.equal(
              pending.origin?.childSessionId,
              `antigravity:${childId}`,
            );
            assert.equal(pending.origin?.label, "Agy Research Worker");
            assert.equal(pending.actions?.includes("cancel"), false);

            // Parent foreground status stays idle.
            assert.equal(driver.hasActiveManagedTurn(nativeId), false);
            const session = await driver.getSession(nativeId);
            assert.equal(session?.status, "idle");

            // Isolated Antigravity child conversation with its own `tasks/task-3.log`:
            // `getSession(childId)` stays undefined, yet `SessionHub.readTaskOutput` succeeds!
            const childLogsDir = path.join(
              agyHome,
              "brain",
              childId,
              ".system_generated",
              "logs",
            );
            const childTasksDir = path.join(
              agyHome,
              "brain",
              childId,
              ".system_generated",
              "tasks",
            );
            await fs.mkdir(childLogsDir, { recursive: true });
            await fs.mkdir(childTasksDir, { recursive: true });
            await fs.writeFile(
              path.join(childLogsDir, "transcript_full.jsonl"),
              jsonl(
                {
                  step_index: 1,
                  type: "USER_INPUT",
                  status: "DONE",
                  created_at: TS,
                  content: "<USER_REQUEST>Child work</USER_REQUEST>",
                },
                {
                  step_index: 2,
                  type: "GENERIC",
                  status: "RUNNING",
                  created_at: TS,
                  content: `Task Description: Child build\ntask id: ${childId}/task-3\n`,
                },
              ),
              "utf8",
            );
            await fs.writeFile(
              path.join(childTasksDir, "task-3.log"),
              "child log ok\n",
              "utf8",
            );
            assert.equal(await driver.getSession(childId), undefined);
            const hub = new SessionHub([driver]);
            try {
              const childOut = await hub.readTaskOutput(
                `antigravity:${childId}`,
                "shell-task-3",
              );
              assert.equal(childOut.content, "child log ok\n");
              // Unknown session still fails with session_not_found.
              await assert.rejects(
                () =>
                  hub.readTaskOutput(
                    "antigravity:99999999-9999-4999-8999-999999999999",
                    "shell-task-3",
                  ),
                (err: unknown) =>
                  err instanceof AgentControlError &&
                  err.code === "session_not_found",
              );
            } finally {
              hub.dispose();
            }
          } finally {
            driver.dispose();
          }
        });
      });
    });

    // ---------------------------------------------------------------------------
    // 6. Server routes & federation for /tasks/{taskId}/output and /stop
    // ---------------------------------------------------------------------------
    suite("Server routes & federation for task output and stop", () => {
      test("enforces ownerNodeId 409, Cache-Control: private, no-store, read-only subagent rejection, TASK_CONTROLS_V1_FEATURE 501, and 1,600 KiB escaped 256 KiB log transfer", async () => {
        const peerModernId = "p4mod111";
        const peerLegacyId = "p4leg222";
        const context = createFakeExtensionContext(
          "local-node-p4",
          {
            [PODIUM_ENDPOINTS_STATE_KEY]: [
              {
                id: peerModernId,
                name: "Modern Peer",
                baseUrl: "http://127.0.0.1:27111",
                enabled: true,
                hasApiKey: true,
                secretRef: "sec-mod",
                nodeId: "node-modern-p4",
                createdAt: TS,
                updatedAt: TS,
              },
              {
                id: peerLegacyId,
                name: "Legacy Peer",
                baseUrl: "http://127.0.0.1:27222",
                enabled: true,
                hasApiKey: true,
                secretRef: "sec-leg",
                nodeId: "node-legacy-p4",
                createdAt: TS,
                updatedAt: TS,
              },
            ],
          },
          {
            [`agent-maestro.endpointApiKey.${peerModernId}.sec-mod`]:
              JSON.stringify({
                v: 1,
                baseUrl: "http://127.0.0.1:27111",
                apiKey: "modern-admin-key-0123456789",
              }),
            [`agent-maestro.endpointApiKey.${peerLegacyId}.sec-leg`]:
              JSON.stringify({
                v: 1,
                baseUrl: "http://127.0.0.1:27222",
                apiKey: "legacy-admin-key-0123456789",
              }),
          },
        );

        // Worst-case 256 KiB control-character payload (`\x1b` -> `\u001b`, 6x JSON expansion = 1.5 MiB).
        const heavyEscapedContent = "\x1b".repeat(MAX_TASK_OUTPUT_BYTES);
        let recordedOutputMaxBytes: number | undefined;

        const jsonMock = mock.method(
          transport,
          "safePeerJsonRequest",
          async (input: transport.PeerJsonRequestInput) => {
            const target = normalizeAndValidateEndpointUrl(input.baseUrl);
            const isLegacy = input.baseUrl.includes("27222");
            if (input.path === "/health") {
              return {
                target,
                status: 200,
                headers: { "content-type": "application/json" },
                bodyText: JSON.stringify({ name: "Agent Maestro" }),
              };
            }
            if (input.path === "/api/v1/podium/node") {
              return {
                target,
                status: 200,
                headers: { "content-type": "application/json" },
                bodyText: JSON.stringify({
                  nodeId: isLegacy ? "node-legacy-p4" : "node-modern-p4",
                  hostname: isLegacy ? "legacy" : "modern",
                  version: "3.0.0",
                  platform: "linux",
                  pathSeparator: "/",
                  protocolVersion: 1,
                  authRequired: true,
                  features: isLegacy
                    ? LOCAL_PODIUM_NODE_FEATURES.filter(
                        (f) => f !== TASK_CONTROLS_V1_FEATURE,
                      )
                    : [...LOCAL_PODIUM_NODE_FEATURES],
                }),
              };
            }
            if (input.path.endsWith("/tasks/shell-1/output")) {
              recordedOutputMaxBytes = input.maxBodyBytes;
              return {
                target,
                status: 200,
                headers: { "content-type": "application/json" },
                bodyText: JSON.stringify({
                  content: heavyEscapedContent,
                  truncated: true,
                  totalBytes: MAX_TASK_OUTPUT_BYTES + 1024,
                }),
              };
            }
            if (input.path.endsWith("/tasks/shell-1/stop")) {
              return {
                target,
                status: 200,
                headers: { "content-type": "application/json" },
                bodyText: JSON.stringify({
                  stopped: true,
                  action: "stopped",
                }),
              };
            }
            return {
              target,
              status: 200,
              headers: { "content-type": "application/json" },
              bodyText: JSON.stringify([]),
            };
          },
        );
        const streamMock = mock.method(
          transport,
          "safePeerSseRequest",
          async (input: transport.PeerSseRequestInput) => {
            input.onOpen?.(
              { status: 200, headers: {} },
              { pause() {}, resume() {} },
            );
            await new Promise<void>((resolve) => {
              if (input.signal?.aborted) {
                resolve();
                return;
              }
              input.signal?.addEventListener("abort", () => resolve(), {
                once: true,
              });
            });
          },
        );

        const parentSession: UnifiedSession = {
          id: "codex:p4-parent",
          agentId: "codex",
          nativeId: "p4-parent",
          title: "Local parent",
          cwd: "/workspace/demo",
          source: "cli",
          controlMode: "managed",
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
          createdAt: TS,
          updatedAt: TS,
        };
        const subagentSession: UnifiedSession = {
          ...parentSession,
          id: "codex:p4-child",
          nativeId: "p4-child",
          source: "subagent",
          controlMode: "discovered",
          capabilities: { ...READ_ONLY_SUBAGENT_CAPABILITIES },
          lineage: {
            parentSessionId: "codex:p4-parent",
            relation: "subagent",
          },
        };

        const fakeDriver: AgentDriver = {
          id: "codex",
          async probe() {
            return {
              id: "codex",
              displayName: "Codex",
              installed: true,
              storageReadable: true,
              sessionCount: 2,
              capabilities: parentSession.capabilities,
              warnings: [],
            };
          },
          async listSessions() {
            return [parentSession];
          },
          async getSession(nativeId) {
            if (nativeId === "p4-parent") {
              return parentSession;
            }
            if (nativeId === "p4-child") {
              return subagentSession;
            }
            return undefined;
          },
          async getEvents() {
            return [];
          },
          getCachedTaskSnapshot(): SessionTaskSnapshot | undefined {
            return undefined;
          },
          async readTaskOutput(_nativeId, taskId) {
            if (taskId === "shell-1") {
              return {
                content: "local log\n",
                truncated: false,
                totalBytes: 10,
              };
            }
            throw new AgentControlError("task_not_found", "Task not found");
          },
          async stopTask(_nativeId, taskId, input) {
            if (input.revision !== 5) {
              throw new AgentControlError(
                "task_conflict",
                "Stale task snapshot",
              );
            }
            if (taskId === "shell-1") {
              return { stopped: true, action: "stopped" };
            }
            throw new AgentControlError("task_not_found", "Task not found");
          },
          startWatching() {},
          stopWatching() {},
          dispose() {},
        };

        const hub = new SessionHub([fakeDriver]);
        const mgr = new EndpointManager({
          context,
          getAuthRequired: () => true,
          probeErrorFloorMs: 0,
        });
        const app = new OpenAPIHono();
        registerPodiumRoutes(app, { hub, endpointManager: mgr });
        mgr.resume();
        const unsubFed = mgr.subscribeFederatedEvents(() => undefined);

        try {
          await waitFor(
            () =>
              mgr.listPublicEndpoints().filter((e) => e.status === "connected")
                .length === 2,
            5_000,
          );

          // Local output: ownerNodeId mismatch -> 409 endpoint_modified + Cache-Control header.
          const badOwnerRes = await localRequest(
            app,
            "/sessions/codex%3Ap4-parent/tasks/shell-1/output",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ ownerNodeId: "wrong-node" }),
            },
          );
          assert.equal(badOwnerRes.status, 409);
          assert.equal(
            badOwnerRes.headers.get("cache-control"),
            "private, no-store",
          );

          // Local output: happy path.
          const okOutRes = await localRequest(
            app,
            "/sessions/codex%3Ap4-parent/tasks/shell-1/output",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ ownerNodeId: "local-node-p4" }),
            },
          );
          assert.equal(okOutRes.status, 200);
          assert.equal(
            okOutRes.headers.get("cache-control"),
            "private, no-store",
          );
          assert.deepEqual(await okOutRes.json(), {
            content: "local log\n",
            truncated: false,
            totalBytes: 10,
          });

          // Local stop: stale revision -> 409 task_conflict.
          const staleStopRes = await localRequest(
            app,
            "/sessions/codex%3Ap4-parent/tasks/shell-1/stop",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                ownerNodeId: "local-node-p4",
                generation: "g1",
                revision: 1,
              }),
            },
          );
          assert.equal(staleStopRes.status, 409);
          assert.equal(
            ((await staleStopRes.json()) as { code?: string }).code,
            "task_conflict",
          );

          // Local stop on read-only subagent session rejected with 400 unsupported.
          const subStopRes = await localRequest(
            app,
            "/sessions/codex%3Ap4-child/tasks/shell-1/stop",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                ownerNodeId: "local-node-p4",
                generation: "g1",
                revision: 5,
              }),
            },
          );
          assert.equal(subStopRes.status, 400);

          // Federated modern peer: 1.5 MiB escaped 256 KiB log transfer succeeds & maxBodyBytes >= 1,600 KiB.
          const remoteOutRes = await localRequest(
            app,
            `/sessions/${encodeURIComponent(`ep:${peerModernId}:codex:r1`)}/tasks/shell-1/output`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ ownerNodeId: "node-modern-p4" }),
            },
          );
          assert.equal(remoteOutRes.status, 200);
          const remoteOutBody = (await remoteOutRes.json()) as {
            content: string;
            truncated: boolean;
          };
          assert.equal(remoteOutBody.content.length, MAX_TASK_OUTPUT_BYTES);
          assert.equal(
            recordedOutputMaxBytes,
            6 * MAX_TASK_OUTPUT_BYTES + 64 * 1024,
          );

          // Federated modern peer: stop succeeds.
          const remoteStopRes = await localRequest(
            app,
            `/sessions/${encodeURIComponent(`ep:${peerModernId}:codex:r1`)}/tasks/shell-1/stop`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                ownerNodeId: "node-modern-p4",
                generation: "g1",
                revision: 5,
              }),
            },
          );
          assert.equal(remoteStopRes.status, 200);
          assert.deepEqual(await remoteStopRes.json(), {
            stopped: true,
            action: "stopped",
          });

          // Federated legacy peer without `task_controls_v1` returns 501 for both /output and /stop.
          const legacyOutRes = await localRequest(
            app,
            `/sessions/${encodeURIComponent(`ep:${peerLegacyId}:codex:r1`)}/tasks/shell-1/output`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ ownerNodeId: "node-legacy-p4" }),
            },
          );
          assert.equal(legacyOutRes.status, 501);
          assert.equal(
            ((await legacyOutRes.json()) as { code?: string }).code,
            "endpoint_feature_unsupported",
          );

          const legacyStopRes = await localRequest(
            app,
            `/sessions/${encodeURIComponent(`ep:${peerLegacyId}:codex:r1`)}/tasks/shell-1/stop`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                ownerNodeId: "node-legacy-p4",
                generation: "g1",
                revision: 5,
              }),
            },
          );
          assert.equal(legacyStopRes.status, 501);
          assert.equal(
            ((await legacyStopRes.json()) as { code?: string }).code,
            "endpoint_feature_unsupported",
          );
        } finally {
          unsubFed();
          await mgr.stop();
          hub.dispose();
          streamMock.mock.restore();
          jsonMock.mock.restore();
        }
      });
    });
  },
);
