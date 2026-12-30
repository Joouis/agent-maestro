import * as assert from "assert";
import { execFile, spawn } from "child_process";
import { createHash } from "crypto";
import * as fsPromises from "fs/promises";
import * as os from "os";
import * as path from "path";
import { promisify } from "util";

import { type AcpTransport } from "../../agents/drivers/acpClient";
import { AgyDriver } from "../../agents/drivers/agyDriver";
import { ClaudeDriver } from "../../agents/drivers/claudeDriver";
import {
  ClaudeStreamClient,
  type ClaudeStreamTransport,
} from "../../agents/drivers/claudeStreamClient";
import {
  CodexAppServerClient,
  type CodexRpcTransport,
  JSON_RPC_ERROR_METHOD_NOT_FOUND,
  JSON_RPC_ERROR_TIMEOUT,
} from "../../agents/drivers/codexAppServerClient";
import { CodexDriver } from "../../agents/drivers/codexDriver";
import { probeCodexWriterForDelete } from "../../agents/drivers/codexExternalReply";
import {
  CopilotDriver,
  hasLinuxProcLockForInode,
} from "../../agents/drivers/copilotDriver";
import { AgentControlError } from "../../agents/types";

const execFileAsync = promisify(execFile);

class MockCodexTransport implements CodexRpcTransport {
  sent: Array<Record<string, unknown>> = [];
  closed = false;
  closeAndWaitResult = true;
  closeAndWaitCalls = 0;
  deferExitOnClose = false;
  private lineHandler?: (line: string) => void;
  private closeHandler?: (reason?: string) => void;
  private exited = false;
  private resolveExit?: () => void;
  private readonly exitPromise: Promise<void>;

  constructor(
    private readonly onSend?: (
      msg: Record<string, unknown>,
      transport: MockCodexTransport,
    ) => void,
  ) {
    this.exitPromise = new Promise<void>((resolve) => {
      this.resolveExit = resolve;
    });
  }

  send(line: string): void {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    this.sent.push(parsed);
    this.onSend?.(parsed, this);
  }

  emit(payload: Record<string, unknown>): void {
    this.lineHandler?.(JSON.stringify(payload));
  }

  emitCloseBeforeExit(reason = "stdin error: EPIPE"): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const cb = this.closeHandler;
    this.closeHandler = undefined;
    cb?.(reason);
  }

  finishExit(): void {
    if (this.exited) {
      return;
    }
    this.exited = true;
    this.resolveExit?.();
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (!this.deferExitOnClose) {
      this.finishExit();
    }
    this.closeHandler?.("closed");
  }

  async closeAndWait(): Promise<boolean> {
    this.closeAndWaitCalls += 1;
    if (this.closeAndWaitResult) {
      this.close();
    }
    return this.closeAndWaitResult;
  }

  waitForExit(): Promise<void> {
    return this.exited ? Promise.resolve() : this.exitPromise;
  }

  onLine(handler: (line: string) => void): void {
    this.lineHandler = handler;
  }

  onClose(handler: (reason?: string) => void): void {
    this.closeHandler = handler;
  }
}

class MockClaudeTransport implements ClaudeStreamTransport {
  sent: Array<Record<string, unknown>> = [];
  closed = false;
  closeAndWaitResult = true;
  closeAndWaitCalls = 0;
  deferExitOnClose = false;
  private lineHandler?: (line: string) => void;
  private closeHandler?: (reason?: string) => void;
  private exited = false;
  private resolveExit!: () => void;
  private readonly exitPromise: Promise<void>;

  constructor(
    private readonly onSend?: (
      msg: Record<string, unknown>,
      transport: MockClaudeTransport,
    ) => void,
  ) {
    this.exitPromise = new Promise<void>((resolve) => {
      this.resolveExit = resolve;
    });
  }

  send(line: string): void {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    this.sent.push(parsed);
    this.onSend?.(parsed, this);
  }

  emit(payload: Record<string, unknown>): void {
    this.lineHandler?.(JSON.stringify(payload));
  }

  emitCloseBeforeExit(reason = "stdin error: EPIPE"): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const cb = this.closeHandler;
    this.closeHandler = undefined;
    cb?.(reason);
  }

  finishExit(): void {
    if (this.exited) {
      return;
    }
    this.exited = true;
    this.resolveExit();
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (!this.deferExitOnClose) {
      this.finishExit();
    }
    this.closeHandler?.("closed");
  }

  async closeAndWait(): Promise<boolean> {
    this.closeAndWaitCalls += 1;
    if (this.closeAndWaitResult) {
      this.close();
    }
    return this.closeAndWaitResult;
  }

  waitForExit(): Promise<void> {
    return this.exited ? Promise.resolve() : this.exitPromise;
  }

  onLine(handler: (line: string) => void): void {
    this.lineHandler = handler;
  }

  onClose(handler: (reason?: string) => void): void {
    this.closeHandler = handler;
  }
}

class MockAcpTransport implements AcpTransport {
  sent: Array<Record<string, unknown>> = [];
  closed = false;
  closeAndWaitResult = true;
  closeAndWaitCalls = 0;
  deferExitOnClose = false;
  private lineHandler?: (line: string) => void;
  private closeHandler?: (reason?: string) => void;
  private exited = false;
  private resolveExit!: () => void;
  private readonly exitPromise: Promise<void>;

  constructor(
    private readonly onSend?: (
      msg: Record<string, unknown>,
      transport: MockAcpTransport,
    ) => void,
  ) {
    this.exitPromise = new Promise<void>((resolve) => {
      this.resolveExit = resolve;
    });
  }

  send(line: string): void {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    this.sent.push(parsed);
    this.onSend?.(parsed, this);
  }

  async sendAsync(line: string): Promise<void> {
    this.send(line);
  }

  emit(payload: Record<string, unknown>): void {
    this.lineHandler?.(JSON.stringify(payload));
  }

  emitCloseBeforeExit(reason = "stdin error: EPIPE"): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const cb = this.closeHandler;
    this.closeHandler = undefined;
    cb?.(reason);
  }

  finishExit(): void {
    if (this.exited) {
      return;
    }
    this.exited = true;
    this.resolveExit();
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (!this.deferExitOnClose) {
      this.finishExit();
    }
    this.closeHandler?.("closed");
  }

  async closeAndWait(): Promise<boolean> {
    this.closeAndWaitCalls += 1;
    if (this.closeAndWaitResult) {
      this.close();
    }
    return this.closeAndWaitResult;
  }

  waitForExit(): Promise<void> {
    return this.exited ? Promise.resolve() : this.exitPromise;
  }

  onLine(handler: (line: string) => void): void {
    this.lineHandler = handler;
  }

  onClose(handler: (reason?: string) => void): void {
    this.closeHandler = handler;
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await fsPromises.lstat(p);
    return true;
  } catch {
    return false;
  }
}

suite("Session Delete Drivers", () => {
  let tmpDir: string;
  let projectDir: string;

  setup(async () => {
    tmpDir = await fsPromises.mkdtemp(
      path.join(os.tmpdir(), "am-delete-test-"),
    );
    projectDir = path.join(tmpDir, "workspace");
    await fsPromises.mkdir(projectDir, { recursive: true });
    projectDir = await fsPromises.realpath(projectDir);
  });

  teardown(async () => {
    await fsPromises.rm(tmpDir, { recursive: true, force: true });
  });

  suite("CodexDriver.deleteSession", () => {
    async function seedCodexRollout(
      codexHome: string,
      nativeId: string,
    ): Promise<string> {
      const dayDir = path.join(codexHome, "sessions", "2026", "12", "26");
      await fsPromises.mkdir(dayDir, { recursive: true });
      const filePath = path.join(
        dayDir,
        `rollout-2026-12-26-${nativeId}.jsonl`,
      );
      const lines = [
        JSON.stringify({
          type: "session_meta",
          timestamp: "2026-12-26T10:00:00.000Z",
          payload: { id: nativeId, cwd: projectDir, source: "cli" },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-26T10:00:01.000Z",
          payload: {
            type: "item_completed",
            item: {
              type: "UserMessage",
              id: "u1",
              content: [{ type: "input_text", text: "Hello Codex" }],
            },
          },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-26T10:00:02.000Z",
          payload: { type: "task_complete", turn_id: "t0" },
        }),
      ];
      await fsPromises.writeFile(filePath, `${lines.join("\n")}\n`);
      return filePath;
    }

    test("deletes via private short-lived experimentalApi client, checks queue, removes fork sidecar, and tolerates slow helper exit after commit", async () => {
      const codexHome = path.join(tmpDir, "codex-home");
      const nativeId = "codex-del-1";
      const rolloutPath = await seedCodexRollout(codexHome, nativeId);
      const sidecarDir = path.join(codexHome, ".podium-forks");
      await fsPromises.mkdir(sidecarDir, { recursive: true });
      const sidecarPath = path.join(sidecarDir, `${nativeId}.json`);
      await fsPromises.writeFile(
        sidecarPath,
        JSON.stringify({
          forkedFrom: "codex:parent",
          canonicalCwd: projectDir,
          safePermissionMode: "workspace-write",
        }),
      );

      const createdOpts: Array<{
        mode?: string;
        codexHome?: string;
        experimentalApi?: boolean;
      }> = [];
      const transports: MockCodexTransport[] = [];
      const driver = new CodexDriver({
        getCodexHome: () => codexHome,
        checkCliAvailable: async () => true,
        checkDaemonSocket: async () => false,
        createAppServerClient: (opts) => {
          createdOpts.push({
            mode: opts.mode,
            codexHome: opts.codexHome,
            experimentalApi: opts.experimentalApi,
          });
          const t = new MockCodexTransport((msg, tr) => {
            if (msg.method === "initialize") {
              tr.emit({ id: msg.id, result: { protocolVersion: 1 } });
            } else if (msg.method === "thread/queue/list") {
              tr.emit({ id: msg.id, result: { data: [] } });
            } else if (msg.method === "thread/delete") {
              void fsPromises.unlink(rolloutPath).finally(() => {
                tr.emit({ id: msg.id, result: {} });
              });
            }
          });
          // Simulate helper closeAndWait timing out AFTER thread/delete succeeded.
          t.closeAndWaitResult = false;
          transports.push(t);
          return new CodexAppServerClient({ ...opts, transport: t });
        },
      });

      try {
        const before = await driver.getSession(nativeId);
        assert.ok(before);
        assert.strictEqual(before.capabilities.deleteSession, true);

        await driver.deleteSession(nativeId);

        assert.strictEqual(createdOpts.length, 1);
        assert.strictEqual(createdOpts[0].mode, "managed");
        assert.strictEqual(createdOpts[0].codexHome, codexHome);
        assert.strictEqual(createdOpts[0].experimentalApi, true);
        assert.deepStrictEqual(
          transports[0].sent.map((m) => m.method),
          ["initialize", "initialized", "thread/queue/list", "thread/delete"],
        );
        assert.strictEqual(await exists(sidecarPath), false);
        assert.strictEqual(await driver.getSession(nativeId), undefined);

        // Because closeAndWait timed out, closing guard blocks an immediate retry until process closes.
        await assert.rejects(() => driver.deleteSession(nativeId), {
          code: "session_busy",
        });
        transports[0].close();
      } finally {
        driver.dispose();
      }
    });

    test("maps -32601 on thread/queue/list or thread/delete to 400 unsupported and non-empty queue to 409 session_busy", async () => {
      const codexHome = path.join(tmpDir, "codex-home-err");
      const nativeId = "codex-del-err";
      await seedCodexRollout(codexHome, nativeId);

      let mode: "no-queue" | "non-empty-queue" | "queue-error" | "no-delete" =
        "no-queue";
      const driver = new CodexDriver({
        getCodexHome: () => codexHome,
        checkCliAvailable: async () => true,
        checkDaemonSocket: async () => false,
        createAppServerClient: (opts) => {
          const t = new MockCodexTransport((msg, tr) => {
            if (msg.method === "initialize") {
              tr.emit({ id: msg.id, result: { protocolVersion: 1 } });
            } else if (msg.method === "thread/queue/list") {
              if (mode === "no-queue") {
                tr.emit({
                  id: msg.id,
                  error: {
                    code: JSON_RPC_ERROR_METHOD_NOT_FOUND,
                    message: "Method not found",
                  },
                });
              } else if (mode === "non-empty-queue") {
                tr.emit({
                  id: msg.id,
                  result: { data: [{ id: "q1" }] },
                });
              } else if (mode === "queue-error") {
                tr.emit({
                  id: msg.id,
                  error: { code: -32000, message: "queue failed" },
                });
              } else {
                tr.emit({ id: msg.id, result: { data: [] } });
              }
            } else if (msg.method === "thread/delete") {
              tr.emit({
                id: msg.id,
                error: {
                  code: JSON_RPC_ERROR_METHOD_NOT_FOUND,
                  message: "Method not found",
                },
              });
            }
          });
          return new CodexAppServerClient({ ...opts, transport: t });
        },
      });

      try {
        mode = "no-queue";
        await assert.rejects(() => driver.deleteSession(nativeId), {
          code: "unsupported",
        });

        mode = "non-empty-queue";
        await assert.rejects(() => driver.deleteSession(nativeId), {
          code: "session_busy",
        });

        mode = "queue-error";
        await assert.rejects(() => driver.deleteSession(nativeId), {
          code: "session_busy",
        });

        mode = "no-delete";
        await assert.rejects(() => driver.deleteSession(nativeId), {
          code: "unsupported",
        });
      } finally {
        driver.dispose();
      }
    });

    test("reconciles uncertain timeout via thread/read: confirmed not-found resolves, unrelated or mismatched not-found stays endpoint_outcome_unknown", async () => {
      const codexHome = path.join(tmpDir, "codex-home-timeout");
      const idGone = "codex-timeout-gone";
      const idUnknown = "codex-timeout-unknown";
      const idGenericNotFound = "codex-timeout-generic-nf";
      const idThreadDbNotFound = "codex-timeout-thread-db-nf";
      const idAuthSessionNotFound = "codex-timeout-auth-session-nf";
      const idMismatchedThread = "codex-timeout-mismatch-thread";
      const idMismatchedRollout = "codex-timeout-mismatch-rollout";
      const idTrailingSuffix = "codex-timeout-trailing-suffix";
      await seedCodexRollout(codexHome, idGone);
      await seedCodexRollout(codexHome, idUnknown);
      await seedCodexRollout(codexHome, idGenericNotFound);
      await seedCodexRollout(codexHome, idThreadDbNotFound);
      await seedCodexRollout(codexHome, idAuthSessionNotFound);
      await seedCodexRollout(codexHome, idMismatchedThread);
      await seedCodexRollout(codexHome, idMismatchedRollout);
      await seedCodexRollout(codexHome, idTrailingSuffix);

      let readMode:
        | "not_found"
        | "still_present"
        | "generic_not_found"
        | "thread_db_not_found"
        | "auth_session_not_found"
        | "mismatched_thread"
        | "mismatched_rollout"
        | "trailing_suffix" = "not_found";
      const driver = new CodexDriver({
        getCodexHome: () => codexHome,
        checkCliAvailable: async () => true,
        checkDaemonSocket: async () => false,
        createAppServerClient: (opts) => {
          const t = new MockCodexTransport((msg, tr) => {
            if (msg.method === "initialize") {
              tr.emit({ id: msg.id, result: { protocolVersion: 1 } });
            } else if (msg.method === "thread/queue/list") {
              tr.emit({ id: msg.id, result: { data: [] } });
            } else if (msg.method === "thread/delete") {
              tr.emit({
                id: msg.id,
                error: {
                  code: JSON_RPC_ERROR_TIMEOUT,
                  message: "request timed out",
                },
              });
            } else if (msg.method === "thread/read") {
              if (readMode === "not_found") {
                tr.emit({
                  id: msg.id,
                  error: { code: -32000, message: "thread not found" },
                });
              } else if (readMode === "generic_not_found") {
                tr.emit({
                  id: msg.id,
                  error: { code: -32000, message: "sqlite database not found" },
                });
              } else if (readMode === "thread_db_not_found") {
                tr.emit({
                  id: msg.id,
                  error: {
                    code: -32000,
                    message: "thread database not found",
                  },
                });
              } else if (readMode === "auth_session_not_found") {
                tr.emit({
                  id: msg.id,
                  error: {
                    code: -32000,
                    message: "authentication session not found",
                  },
                });
              } else if (readMode === "mismatched_thread") {
                tr.emit({
                  id: msg.id,
                  error: {
                    code: -32000,
                    message: "thread not found: different-thread-id",
                  },
                });
              } else if (readMode === "mismatched_rollout") {
                tr.emit({
                  id: msg.id,
                  error: {
                    code: -32000,
                    message:
                      "no rollout found for thread id: (different-thread-id)",
                  },
                });
              } else if (readMode === "trailing_suffix") {
                tr.emit({
                  id: msg.id,
                  error: {
                    code: -32000,
                    message: `thread ${idTrailingSuffix} not found in cache; lookup failed`,
                  },
                });
              } else {
                tr.emit({
                  id: msg.id,
                  result: { thread: { id: idUnknown } },
                });
              }
            }
          });
          return new CodexAppServerClient({ ...opts, transport: t });
        },
      });

      try {
        readMode = "not_found";
        await driver.deleteSession(idGone);

        readMode = "still_present";
        await assert.rejects(() => driver.deleteSession(idUnknown), {
          code: "endpoint_outcome_unknown",
        });

        readMode = "generic_not_found";
        await assert.rejects(() => driver.deleteSession(idGenericNotFound), {
          code: "endpoint_outcome_unknown",
        });

        readMode = "thread_db_not_found";
        await assert.rejects(() => driver.deleteSession(idThreadDbNotFound), {
          code: "endpoint_outcome_unknown",
        });

        readMode = "auth_session_not_found";
        await assert.rejects(
          () => driver.deleteSession(idAuthSessionNotFound),
          {
            code: "endpoint_outcome_unknown",
          },
        );

        readMode = "mismatched_thread";
        await assert.rejects(() => driver.deleteSession(idMismatchedThread), {
          code: "endpoint_outcome_unknown",
        });

        readMode = "mismatched_rollout";
        await assert.rejects(() => driver.deleteSession(idMismatchedRollout), {
          code: "endpoint_outcome_unknown",
        });

        readMode = "trailing_suffix";
        await assert.rejects(() => driver.deleteSession(idTrailingSuffix), {
          code: "endpoint_outcome_unknown",
        });
      } finally {
        driver.dispose();
      }
    });

    test("probeCodexWriterForDelete fails closed on lsof/ps errors and multi-fd write masking, ignores owned PID & wrapper child, and unlocks only on confirmed absence", async () => {
      const codexHome = path.join(tmpDir, "codex-probe-darwin");
      const threadId = "12345678-1234-4123-8123-1234567890ab";
      const locksDir = path.join(codexHome, "thread-writer-locks");
      await fsPromises.mkdir(locksDir, { recursive: true });

      const missingRes = await probeCodexWriterForDelete(codexHome, threadId, {
        platform: "darwin",
      });
      assert.deepStrictEqual(missingRes, { status: "unlocked" });

      const lockPath = path.join(locksDir, `${threadId}.lock`);
      await fsPromises.writeFile(lockPath, "");
      const failedRes = await probeCodexWriterForDelete(codexHome, threadId, {
        platform: "darwin",
        getuid: () => undefined,
        execute: async () => {
          throw Object.assign(new Error("lsof timed out"), {
            killed: true,
            code: null,
          });
        },
      });
      assert.deepStrictEqual(failedRes, { status: "unknown" });

      const malformedRes = await probeCodexWriterForDelete(
        codexHome,
        threadId,
        {
          platform: "darwin",
          getuid: () => undefined,
          execute: async () => ({
            stdout: "unexpected non-field warning line\n",
            stderr: "",
          }),
        },
      );
      assert.deepStrictEqual(malformedRes, { status: "unknown" });

      // Multi-descriptor PID: write fd (f7/aw) followed by read fd (f8/ar) must still classify as locked.
      const multiFdWriterRes = await probeCodexWriterForDelete(
        codexHome,
        threadId,
        {
          platform: "darwin",
          getuid: () => undefined,
          execute: async (cmd, args) => {
            if (cmd === "/usr/sbin/lsof") {
              return {
                stdout: "p5151\nccodex\nf7\naw\nf8\nar\n",
                stderr: "",
              };
            }
            if (args.includes("ppid=,comm=")) {
              return { stdout: "1 /usr/local/bin/codex\n", stderr: "" };
            }
            return { stdout: "??\n", stderr: "" };
          },
        },
      );
      assert.strictEqual(multiFdWriterRes.status, "locked");

      const ignoredOwnedPidRes = await probeCodexWriterForDelete(
        codexHome,
        threadId,
        {
          platform: "darwin",
          getuid: () => undefined,
          ignorePid: 4242,
          execute: async (cmd) => {
            if (cmd === "/usr/sbin/lsof") {
              return {
                stdout: "p4242\nccodex\nf7\naw\n",
                stderr: "",
              };
            }
            return {
              stdout: "?? /usr/local/bin/codex app-server\n",
              stderr: "",
            };
          },
        },
      );
      assert.deepStrictEqual(ignoredOwnedPidRes, { status: "unlocked" });

      // npm-style wrapper: native codex child whose parent PID === ignorePid is also unlocked.
      const ignoredWrapperChildRes = await probeCodexWriterForDelete(
        codexHome,
        threadId,
        {
          platform: "darwin",
          getuid: () => undefined,
          ignorePid: 4242,
          execute: async (cmd) => {
            if (cmd === "/usr/sbin/lsof") {
              return {
                stdout: "p4243\nccodex\nf7\naw\n",
                stderr: "",
              };
            }
            return { stdout: "4242 /usr/local/bin/codex\n", stderr: "" };
          },
        },
      );
      assert.deepStrictEqual(ignoredWrapperChildRes, { status: "unlocked" });

      const staleLockRes = await probeCodexWriterForDelete(
        codexHome,
        threadId,
        {
          platform: "darwin",
          getuid: () => undefined,
          execute: async () => {
            throw Object.assign(new Error("exit 1"), {
              code: 1,
              stdout: "",
              stderr: "",
            });
          },
        },
      );
      assert.deepStrictEqual(staleLockRes, { status: "unlocked" });
    });

    test("CodexDriver discards stale delayed metadata reads for deleted thread without discarding recreated thread on unrelated delete", async () => {
      const codexHome = path.join(tmpDir, "codex-delayed-read");
      const idA = "codex-delayed-a";
      const idB = "codex-delayed-b";
      const rolloutA = await seedCodexRollout(codexHome, idA);
      const rolloutB = await seedCodexRollout(codexHome, idB);

      const driver = new CodexDriver({
        getCodexHome: () => codexHome,
        checkCliAvailable: async () => true,
        checkDaemonSocket: async () => false,
        createAppServerClient: (opts) => {
          const t = new MockCodexTransport((msg, tr) => {
            if (msg.method === "initialize") {
              tr.emit({ id: msg.id, result: { protocolVersion: 1 } });
            } else if (msg.method === "thread/queue/list") {
              tr.emit({ id: msg.id, result: { data: [] } });
            } else if (msg.method === "thread/delete") {
              const target = (msg.params as { threadId?: string })?.threadId;
              const targetPath = target === idA ? rolloutA : rolloutB;
              void fsPromises
                .rm(targetPath, { force: true })
                .finally(() => tr.emit({ id: msg.id, result: {} }));
            }
          });
          return new CodexAppServerClient({ ...opts, transport: t });
        },
      });

      const internals = driver as unknown as {
        watching: boolean;
        onSessionCb?: (delta: { type: string; sessionId: string }) => void;
        deleteEpoch: number;
        lastDeletedEpoch: Map<string, number>;
        indexFileMetadata: (filePath: string) => Promise<unknown>;
        handleWatchedFileChange: (filePath: string) => Promise<void>;
        metaCache: Map<string, unknown>;
        idToPath: Map<string, string>;
      };
      const emittedDeltas: Array<{ type: string; sessionId: string }> = [];
      internals.watching = true;
      internals.onSessionCb = (d) => emittedDeltas.push(d);

      try {
        // 1. Delete A and verify delayed metadata read with older epoch cannot resurrect it.
        const origIndex = internals.indexFileMetadata.bind(driver);
        let releaseRead!: () => void;
        let readEntered!: () => void;
        const readEnteredPromise = new Promise<void>((r) => {
          readEntered = r;
        });
        const readGate = new Promise<void>((r) => {
          releaseRead = r;
        });
        internals.indexFileMetadata = async (fp: string) => {
          const result = await origIndex(fp);
          if (fp === rolloutA) {
            readEntered();
            await readGate;
          }
          return result;
        };

        const watchedPromise = internals.handleWatchedFileChange(rolloutA);
        await readEnteredPromise;
        await driver.deleteSession(idA);
        releaseRead();
        await watchedPromise;

        assert.strictEqual(internals.idToPath.has(idA), false);
        assert.strictEqual(internals.metaCache.has(rolloutA), false);
        assert.strictEqual(
          emittedDeltas.some(
            (d) =>
              d.type === "session_upsert" && d.sessionId === `codex:${idA}`,
          ),
          false,
        );

        // 2. Recreate A, start reading A, concurrently delete unrelated B -> A must NOT be discarded.
        internals.indexFileMetadata = origIndex;
        await seedCodexRollout(codexHome, idA);
        let releaseRead2!: () => void;
        let readEntered2!: () => void;
        const readEnteredPromise2 = new Promise<void>((r) => {
          readEntered2 = r;
        });
        const readGate2 = new Promise<void>((r) => {
          releaseRead2 = r;
        });
        internals.indexFileMetadata = async (fp: string) => {
          const result = await origIndex(fp);
          if (fp === rolloutA) {
            readEntered2();
            await readGate2;
          }
          return result;
        };

        const watchedPromise2 = internals.handleWatchedFileChange(rolloutA);
        await readEnteredPromise2;
        await driver.deleteSession(idB);
        releaseRead2();
        await watchedPromise2;

        assert.strictEqual(internals.idToPath.get(idA), rolloutA);
        assert.strictEqual(internals.metaCache.has(rolloutA), true);
      } finally {
        driver.dispose();
      }
    });

    test("blocks delete when darwin external writer is active or check throws", async () => {
      const codexHome = path.join(tmpDir, "codex-home-writer");
      const nativeId = "codex-writer-1";
      await seedCodexRollout(codexHome, nativeId);

      let writerMode: "active" | "throw" = "active";
      const driver = new CodexDriver({
        getCodexHome: () => codexHome,
        platform: "darwin",
        checkCliAvailable: async () => true,
        checkDaemonSocket: async () => false,
        checkExternalWriter: async () => {
          if (writerMode === "throw") {
            throw new Error("lsof failed");
          }
          return "writer-pid-123";
        },
      });

      try {
        writerMode = "active";
        await assert.rejects(() => driver.deleteSession(nativeId), {
          code: "session_busy",
        });

        writerMode = "throw";
        await assert.rejects(() => driver.deleteSession(nativeId), {
          code: "session_busy",
        });
      } finally {
        driver.dispose();
      }
    });

    test("releases idle managed runtime via closeAndWait before thread/delete and marks runtimeReleased on failure", async () => {
      const codexHome = path.join(tmpDir, "codex-home-idle");
      const nativeId = "codex-idle-1";
      await seedCodexRollout(codexHome, nativeId);

      const transports: MockCodexTransport[] = [];
      let callIdx = 0;
      const driver = new CodexDriver({
        getCodexHome: () => codexHome,
        checkCliAvailable: async () => true,
        checkDaemonSocket: async () => false,
        createAppServerClient: (opts) => {
          const idx = callIdx++;
          const t = new MockCodexTransport((msg, tr) => {
            if (msg.method === "initialize") {
              tr.emit({ id: msg.id, result: { protocolVersion: 1 } });
            } else if (msg.method === "thread/resume") {
              tr.emit({
                id: msg.id,
                result: { thread: { id: nativeId } },
              });
            } else if (msg.method === "turn/start") {
              tr.emit({ id: msg.id, result: { turnId: "t1" } });
              setTimeout(() => {
                tr.emit({
                  method: "turn/completed",
                  params: { threadId: nativeId, turn: { id: "t1" } },
                });
              }, 5);
            } else if (msg.method === "thread/queue/list") {
              // Return empty during cold sendMessage (idx === 0) and non-empty
              // during the subsequent deleteSession pre-check (idx > 0).
              tr.emit({
                id: msg.id,
                result: { data: idx === 0 ? [] : [{ id: "queued-1" }] },
              });
            }
          });
          transports.push(t);
          assert.ok(idx >= 0);
          return new CodexAppServerClient({ ...opts, transport: t });
        },
      });

      try {
        await driver.sendMessage(nativeId, { text: "hello" });
        await new Promise((r) => setTimeout(r, 25));
        assert.strictEqual(transports.length, 1);

        let caught: unknown;
        try {
          await driver.deleteSession(nativeId);
        } catch (err) {
          caught = err;
        }
        assert.ok(caught instanceof AgentControlError);
        assert.strictEqual(caught.code, "session_busy");
        assert.strictEqual(caught.runtimeReleased, true);
        assert.strictEqual(transports[0].closeAndWaitCalls, 1);
      } finally {
        driver.dispose();
      }
    });

    test("retains closing guard after ordinary idle teardown until Codex child exits", async () => {
      const codexHome = path.join(tmpDir, "codex-ordinary-idle-exit");
      const nativeId = "codex-ordinary-idle-1";
      await seedCodexRollout(codexHome, nativeId);

      const transports: MockCodexTransport[] = [];
      const driver = new CodexDriver({
        getCodexHome: () => codexHome,
        managedIdleTimeoutMs: 20,
        checkCliAvailable: async () => true,
        checkDaemonSocket: async () => false,
        createAppServerClient: (opts) => {
          const t = new MockCodexTransport((msg, tr) => {
            if (msg.method === "initialize") {
              tr.emit({ id: msg.id, result: { protocolVersion: 1 } });
            } else if (msg.method === "thread/resume") {
              tr.emit({
                id: msg.id,
                result: { thread: { id: nativeId } },
              });
            } else if (msg.method === "turn/start") {
              tr.emit({ id: msg.id, result: { turnId: "t1" } });
              setTimeout(() => {
                tr.emit({
                  method: "turn/completed",
                  params: { threadId: nativeId, turn: { id: "t1" } },
                });
              }, 5);
            } else if (msg.method === "thread/queue/list") {
              tr.emit({ id: msg.id, result: { data: [] } });
            } else if (msg.method === "thread/delete") {
              tr.emit({ id: msg.id, result: {} });
            }
          });
          if (transports.length === 0) {
            t.deferExitOnClose = true;
          }
          transports.push(t);
          return new CodexAppServerClient({ ...opts, transport: t });
        },
      });

      try {
        await driver.sendMessage(nativeId, { text: "hello" });
        for (let i = 0; i < 100 && !transports[0]?.closed; i++) {
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.strictEqual(transports[0]?.closed, true);

        await assert.rejects(() => driver.deleteSession(nativeId), {
          code: "session_busy",
        });

        transports[0].finishExit();
        await new Promise((r) => setTimeout(r, 10));
        await driver.deleteSession(nativeId);
      } finally {
        transports[0]?.finishExit();
        driver.dispose();
      }
    });

    test("retains closing guard when transport closes before OS exit until Codex child exits", async () => {
      const codexHome = path.join(tmpDir, "codex-unexpected-close-before-exit");
      const nativeId = "codex-stdin-err-1";
      await seedCodexRollout(codexHome, nativeId);

      const transports: MockCodexTransport[] = [];
      const driver = new CodexDriver({
        getCodexHome: () => codexHome,
        checkCliAvailable: async () => true,
        checkDaemonSocket: async () => false,
        createAppServerClient: (opts) => {
          const t = new MockCodexTransport((msg, tr) => {
            if (msg.method === "initialize") {
              tr.emit({ id: msg.id, result: { protocolVersion: 1 } });
            } else if (msg.method === "thread/resume") {
              tr.emit({
                id: msg.id,
                result: { thread: { id: nativeId } },
              });
            } else if (msg.method === "turn/start") {
              tr.emit({ id: msg.id, result: { turnId: "t1" } });
              setTimeout(() => {
                tr.emit({
                  method: "turn/completed",
                  params: { threadId: nativeId, turn: { id: "t1" } },
                });
              }, 5);
            } else if (msg.method === "thread/queue/list") {
              tr.emit({ id: msg.id, result: { data: [] } });
            } else if (msg.method === "thread/delete") {
              tr.emit({ id: msg.id, result: {} });
            }
          });
          transports.push(t);
          return new CodexAppServerClient({ ...opts, transport: t });
        },
      });

      try {
        await driver.sendMessage(nativeId, { text: "hello" });
        await new Promise((r) => setTimeout(r, 25));
        assert.strictEqual(transports.length, 1);

        // Simulate `StdioChildTransport.closeWithReason()` firing on stdin error before OS exit.
        transports[0].emitCloseBeforeExit("stdin error: EPIPE");

        await assert.rejects(() => driver.deleteSession(nativeId), {
          code: "session_busy",
        });

        transports[0].finishExit();
        await new Promise((r) => setTimeout(r, 10));
        await driver.deleteSession(nativeId);
      } finally {
        transports[0]?.finishExit();
        driver.dispose();
      }
    });

    test("retains closing guard after failed cold resume until Codex child exits", async () => {
      const codexHome = path.join(tmpDir, "codex-failed-resume-exit");
      const nativeId = "11111111-1111-4111-8111-111111111111";
      await seedCodexRollout(codexHome, nativeId);

      const transports: MockCodexTransport[] = [];
      const driver = new CodexDriver({
        getCodexHome: () => codexHome,
        checkCliAvailable: async () => true,
        checkDaemonSocket: async () => false,
        createAppServerClient: (opts) => {
          const t = new MockCodexTransport((msg, tr) => {
            if (msg.method === "initialize") {
              tr.emit({ id: msg.id, result: { protocolVersion: 1 } });
            } else if (msg.method === "thread/resume") {
              tr.emit({
                id: msg.id,
                error: { code: -32000, message: "resume failed" },
              });
            } else if (msg.method === "thread/queue/list") {
              tr.emit({ id: msg.id, result: { data: [] } });
            } else if (msg.method === "thread/delete") {
              tr.emit({ id: msg.id, result: {} });
            }
          });
          if (transports.length === 0) {
            t.deferExitOnClose = true;
          }
          transports.push(t);
          return new CodexAppServerClient({ ...opts, transport: t });
        },
      });

      try {
        await assert.rejects(
          () => driver.sendMessage(nativeId, { text: "hello" }),
          AgentControlError,
        );
        assert.strictEqual(transports.length, 1);
        assert.strictEqual(transports[0].closed, true);

        await assert.rejects(() => driver.deleteSession(nativeId), {
          code: "session_busy",
        });

        transports[0].finishExit();
        await new Promise((r) => setTimeout(r, 10));
        await driver.deleteSession(nativeId);
      } finally {
        transports[0]?.finishExit();
        driver.dispose();
      }
    });

    test("rejects noncanonical UUID aliases before spawning a delete client while allowing canonical lowercase UUID", async () => {
      const codexHome = path.join(tmpDir, "codex-noncanonical-uuid");
      const canonicalId = "550e8400-e29b-41d4-a716-446655440000";
      const uppercaseId = canonicalId.toUpperCase();
      const mixedCaseId = "550E8400-e29b-41d4-a716-446655440000";
      const unhyphenatedId = canonicalId.replace(/-/g, "");
      const unhyphenatedUpperId = uppercaseId.replace(/-/g, "");
      const rolloutPath = await seedCodexRollout(codexHome, canonicalId);

      let clientSpawnCount = 0;
      const driver = new CodexDriver({
        getCodexHome: () => codexHome,
        checkCliAvailable: async () => true,
        checkDaemonSocket: async () => false,
        createAppServerClient: (opts) => {
          clientSpawnCount += 1;
          const t = new MockCodexTransport((msg, tr) => {
            if (msg.method === "initialize") {
              tr.emit({ id: msg.id, result: { protocolVersion: 1 } });
            } else if (msg.method === "thread/queue/list") {
              tr.emit({ id: msg.id, result: { data: [] } });
            } else if (msg.method === "thread/delete") {
              void fsPromises
                .rm(rolloutPath, { force: true })
                .finally(() => tr.emit({ id: msg.id, result: {} }));
            }
          });
          return new CodexAppServerClient({ ...opts, transport: t });
        },
      });

      try {
        for (const alias of [
          uppercaseId,
          mixedCaseId,
          unhyphenatedId,
          unhyphenatedUpperId,
        ]) {
          await assert.rejects(() => driver.deleteSession(alias), {
            code: "session_not_found",
          });
        }
        assert.strictEqual(clientSpawnCount, 0);
        assert.strictEqual(await exists(rolloutPath), true);

        await driver.deleteSession(canonicalId);
        assert.strictEqual(clientSpawnCount, 1);
        assert.strictEqual(await exists(rolloutPath), false);
      } finally {
        driver.dispose();
      }
    });
  });

  suite("ClaudeDriver.deleteSession", () => {
    async function seedClaudeSession(
      claudeHome: string,
      projectSlug: string,
      nativeId: string,
      headerSessionId = nativeId,
    ): Promise<string> {
      const projDir = path.join(claudeHome, "projects", projectSlug);
      await fsPromises.mkdir(projDir, { recursive: true });
      const filePath = path.join(projDir, `${nativeId}.jsonl`);
      const lines = [
        JSON.stringify({
          type: "user",
          sessionId: headerSessionId,
          cwd: projectDir,
          timestamp: "2026-12-26T10:00:00.000Z",
          message: { role: "user", content: "Hello Claude" },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: headerSessionId,
          cwd: projectDir,
          timestamp: "2026-12-26T10:00:01.000Z",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Hi there" }],
          },
        }),
      ];
      await fsPromises.writeFile(filePath, `${lines.join("\n")}\n`);
      return filePath;
    }

    test("writes golden SHA-256 tombstones, removes companions and numeric superseded dir, preserves file-history, and works when CLI is absent", async () => {
      const realHome = path.join(tmpDir, "claude-real-home");
      const linkHome = path.join(tmpDir, "claude-link-home");
      const projectSlug = "proj-MyApp";
      const nativeId = "Session-AbC-123";
      const transcriptPath = await seedClaudeSession(
        realHome,
        projectSlug,
        nativeId,
      );
      await fsPromises.symlink(realHome, linkHome);

      const projDir = path.join(realHome, "projects", projectSlug);
      const companionDir = path.join(projDir, nativeId);
      const supersededRc = path.join(
        projDir,
        `${nativeId}.jsonl.superseded-rc-1`,
      );
      const supersededDir = path.join(projDir, `${nativeId}.superseded-42`);
      const nonNumericDir = path.join(projDir, `${nativeId}.superseded-backup`);
      const sessionEnvDir = path.join(realHome, "session-env", nativeId);
      const fileHistoryDir = path.join(realHome, "file-history", nativeId);

      await fsPromises.mkdir(companionDir, { recursive: true });
      await fsPromises.writeFile(path.join(companionDir, "sub.txt"), "sub");
      await fsPromises.writeFile(supersededRc, "rc");
      await fsPromises.mkdir(supersededDir, { recursive: true });
      await fsPromises.writeFile(path.join(supersededDir, "old.txt"), "old");
      await fsPromises.mkdir(nonNumericDir, { recursive: true });
      await fsPromises.mkdir(sessionEnvDir, { recursive: true });
      await fsPromises.writeFile(path.join(sessionEnvDir, "env"), "1");
      await fsPromises.mkdir(fileHistoryDir, { recursive: true });
      await fsPromises.writeFile(path.join(fileHistoryDir, "v1"), "keep");

      const driver = new ClaudeDriver({
        getClaudeHome: () => linkHome,
        checkCliAvailable: async () => false,
        isPidAlive: () => false,
      });

      try {
        const probe = await driver.probe();
        assert.strictEqual(probe.capabilities.deleteSession, true);

        const snap = await driver.getSession(nativeId);
        assert.ok(snap);
        assert.strictEqual(snap.capabilities.deleteSession, true);

        await driver.deleteSession(nativeId);

        // Verify exact SHA-256 tombstones matching SDK formula.
        const hash1 = createHash("sha256")
          .update(`${projectSlug}/${nativeId}.jsonl`.toLowerCase())
          .digest("hex");
        const hash2 = createHash("sha256")
          .update(`${nativeId}.jsonl`.toLowerCase())
          .digest("hex");
        const tombstoneRoot = path.join(
          realHome,
          "state",
          "deleted-transcripts",
        );
        assert.strictEqual(await exists(path.join(tombstoneRoot, hash1)), true);
        assert.strictEqual(await exists(path.join(tombstoneRoot, hash2)), true);

        // Verify removals and preservations.
        assert.strictEqual(await exists(transcriptPath), false);
        assert.strictEqual(await exists(companionDir), false);
        assert.strictEqual(await exists(supersededRc), false);
        assert.strictEqual(await exists(supersededDir), false);
        assert.strictEqual(await exists(sessionEnvDir), false);
        assert.strictEqual(await exists(nonNumericDir), true);
        assert.strictEqual(await exists(fileHistoryDir), true);

        // Cache cleaned across symlinked alias and realpath.
        assert.strictEqual(await driver.getSession(nativeId), undefined);
      } finally {
        driver.dispose();
      }
    });

    test("rejects duplicate matches across projects, header mismatch, live backup alias, and case mismatch", async () => {
      const claudeHome = path.join(tmpDir, "claude-guards");
      const dupId = "dup-session-1";
      await seedClaudeSession(claudeHome, "proj-a", dupId);
      await seedClaudeSession(claudeHome, "proj-b", dupId);

      const mismatchId = "mismatch-session-1";
      await seedClaudeSession(
        claudeHome,
        "proj-c",
        mismatchId,
        "other-header-id",
      );

      const caseId = "CaseSensitive-Id";
      await seedClaudeSession(claudeHome, "proj-d", caseId);

      const aliasId = "alias-session-1";
      const canonicalFile = await seedClaudeSession(
        claudeHome,
        "proj-e",
        aliasId,
      );
      const backupFile = path.join(
        claudeHome,
        "projects",
        "proj-e",
        "backup-copy.jsonl",
      );
      await fsPromises.copyFile(canonicalFile, backupFile);

      const driver = new ClaudeDriver({
        getClaudeHome: () => claudeHome,
        checkCliAvailable: async () => true,
        isPidAlive: () => false,
      });

      try {
        await assert.rejects(() => driver.deleteSession(dupId), {
          code: "session_busy",
        });
        await assert.rejects(() => driver.deleteSession(mismatchId), {
          code: "unsupported",
        });
        await assert.rejects(() => driver.deleteSession(caseId.toLowerCase()), {
          code: "session_not_found",
        });

        // Populate metaCache with backup-copy.jsonl claiming aliasId via listSessions.
        await driver.listSessions(50);
        await assert.rejects(() => driver.deleteSession(aliasId), {
          code: "unsupported",
        });
        assert.strictEqual(await exists(canonicalFile), true);
      } finally {
        driver.dispose();
      }
    });

    test("ignores dead-PID corrupt session owner files, blocks on live-PID corrupt files, and refuses symlinked tombstone dir", async () => {
      const claudeHome = path.join(tmpDir, "claude-owners");
      const id1 = "owner-session-1";
      const id2 = "owner-session-2";
      await seedClaudeSession(claudeHome, "proj-a", id1);
      await seedClaudeSession(claudeHome, "proj-a", id2);

      const sessionsDir = path.join(claudeHome, "sessions");
      await fsPromises.mkdir(sessionsDir, { recursive: true });
      await fsPromises.writeFile(path.join(sessionsDir, "999991.json"), "{bad");

      let livePids = new Set<number>([999991]);
      const driver = new ClaudeDriver({
        getClaudeHome: () => claudeHome,
        checkCliAvailable: async () => true,
        isPidAlive: (pid) => livePids.has(pid),
      });

      try {
        // Live PID with corrupt JSON -> fail closed with 409 session_busy.
        await assert.rejects(() => driver.deleteSession(id1), {
          code: "session_busy",
        });

        // Dead PID with corrupt JSON -> ignored, delete succeeds.
        livePids = new Set<number>();
        await driver.deleteSession(id1);

        // Symlinked state/deleted-transcripts -> refuse with unsupported.
        const stateDir = path.join(claudeHome, "state");
        const outsideDir = path.join(tmpDir, "outside-tombstones");
        await fsPromises.rm(path.join(stateDir, "deleted-transcripts"), {
          recursive: true,
          force: true,
        });
        await fsPromises.mkdir(stateDir, { recursive: true });
        await fsPromises.mkdir(outsideDir, { recursive: true });
        await fsPromises.symlink(
          outsideDir,
          path.join(stateDir, "deleted-transcripts"),
        );

        await assert.rejects(() => driver.deleteSession(id2), {
          code: "unsupported",
        });
      } finally {
        driver.dispose();
      }
    });

    test("closes idle managed Claude runtime via closeAndWait before deletion", async () => {
      const claudeHome = path.join(tmpDir, "claude-idle");
      const nativeId = "claude-idle-1";
      await seedClaudeSession(claudeHome, "proj-a", nativeId);

      const transports: MockClaudeTransport[] = [];
      const driver = new ClaudeDriver({
        getClaudeHome: () => claudeHome,
        checkCliAvailable: async () => true,
        isPidAlive: () => false,
        createStreamClient: (opts) => {
          const t = new MockClaudeTransport((msg, tr) => {
            if (msg.type === "control_request") {
              const req = msg.request as Record<string, unknown>;
              if (req.subtype === "initialize") {
                tr.emit({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: msg.request_id,
                    response: { current_permission_mode: "default" },
                  },
                });
              }
            } else if (msg.type === "user") {
              tr.emit({
                type: "result",
                subtype: "success",
                is_error: false,
                session_id: nativeId,
              });
            }
          });
          transports.push(t);
          return new ClaudeStreamClient({ ...opts, transport: t });
        },
      });

      try {
        await driver.sendMessage(nativeId, { text: "hello" });
        await new Promise((r) => setTimeout(r, 25));
        assert.strictEqual(transports.length, 1);

        await driver.deleteSession(nativeId);
        assert.strictEqual(transports[0].closeAndWaitCalls, 1);
        assert.strictEqual(await driver.getSession(nativeId), undefined);
      } finally {
        driver.dispose();
      }
    });

    test("retains closing guard after ordinary idle teardown until Claude child exits", async () => {
      const claudeHome = path.join(tmpDir, "claude-ordinary-idle-exit");
      const nativeId = "claude-ordinary-idle-1";
      const filePath = await seedClaudeSession(claudeHome, "proj-a", nativeId);

      const transports: MockClaudeTransport[] = [];
      const driver = new ClaudeDriver({
        getClaudeHome: () => claudeHome,
        managedIdleTimeoutMs: 20,
        checkCliAvailable: async () => true,
        isPidAlive: () => false,
        createStreamClient: (opts) => {
          const t = new MockClaudeTransport((msg, tr) => {
            if (msg.type === "control_request") {
              const req = msg.request as Record<string, unknown>;
              if (req.subtype === "initialize") {
                tr.emit({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: msg.request_id,
                    response: { current_permission_mode: "default" },
                  },
                });
              }
            } else if (msg.type === "user") {
              tr.emit({
                type: "result",
                subtype: "success",
                is_error: false,
                session_id: nativeId,
              });
            }
          });
          t.deferExitOnClose = true;
          transports.push(t);
          return new ClaudeStreamClient({ ...opts, transport: t });
        },
      });

      try {
        await driver.sendMessage(nativeId, { text: "hello" });
        for (let i = 0; i < 100 && !transports[0]?.closed; i++) {
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.strictEqual(transports[0]?.closed, true);

        await assert.rejects(() => driver.deleteSession(nativeId), {
          code: "session_busy",
        });
        assert.strictEqual(await exists(filePath), true);

        transports[0].finishExit();
        await new Promise((r) => setTimeout(r, 10));
        await driver.deleteSession(nativeId);
        assert.strictEqual(await exists(filePath), false);
      } finally {
        transports[0]?.finishExit();
        driver.dispose();
      }
    });

    test("retains closing guard when transport closes before OS exit until Claude child exits", async () => {
      const claudeHome = path.join(
        tmpDir,
        "claude-unexpected-close-before-exit",
      );
      const nativeId = "claude-stdin-err-1";
      const filePath = await seedClaudeSession(claudeHome, "proj-a", nativeId);

      const transports: MockClaudeTransport[] = [];
      const driver = new ClaudeDriver({
        getClaudeHome: () => claudeHome,
        checkCliAvailable: async () => true,
        isPidAlive: () => false,
        createStreamClient: (opts) => {
          const t = new MockClaudeTransport((msg, tr) => {
            if (msg.type === "control_request") {
              const req = msg.request as Record<string, unknown>;
              if (req.subtype === "initialize") {
                tr.emit({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: msg.request_id,
                    response: { current_permission_mode: "default" },
                  },
                });
              }
            } else if (msg.type === "user") {
              tr.emit({
                type: "result",
                subtype: "success",
                is_error: false,
                session_id: nativeId,
              });
            }
          });
          transports.push(t);
          return new ClaudeStreamClient({ ...opts, transport: t });
        },
      });

      try {
        await driver.sendMessage(nativeId, { text: "hello" });
        await new Promise((r) => setTimeout(r, 25));
        assert.strictEqual(transports.length, 1);

        // Simulate `ClaudeStdioTransport.closeWithReason()` firing on stdin error before OS exit.
        transports[0].emitCloseBeforeExit("stdin error: EPIPE");

        await assert.rejects(() => driver.deleteSession(nativeId), {
          code: "session_busy",
        });
        assert.strictEqual(await exists(filePath), true);

        transports[0].finishExit();
        await new Promise((r) => setTimeout(r, 10));
        await driver.deleteSession(nativeId);
        assert.strictEqual(await exists(filePath), false);
      } finally {
        transports[0]?.finishExit();
        driver.dispose();
      }
    });

    test("rechecks closing guard when idle teardown fires during deleteSession preflight", async () => {
      const claudeHome = path.join(tmpDir, "claude-preflight-idle-race");
      const nativeId = "claude-preflight-idle-1";
      const filePath = await seedClaudeSession(claudeHome, "proj-a", nativeId);

      const transports: MockClaudeTransport[] = [];
      const driver = new ClaudeDriver({
        getClaudeHome: () => claudeHome,
        managedIdleTimeoutMs: 40,
        checkCliAvailable: async () => true,
        isPidAlive: () => false,
        createStreamClient: (opts) => {
          const t = new MockClaudeTransport((msg, tr) => {
            if (msg.type === "control_request") {
              const req = msg.request as Record<string, unknown>;
              if (req.subtype === "initialize") {
                tr.emit({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: msg.request_id,
                    response: { current_permission_mode: "default" },
                  },
                });
              }
            } else if (msg.type === "user") {
              tr.emit({
                type: "result",
                subtype: "success",
                is_error: false,
                session_id: nativeId,
              });
            }
          });
          t.deferExitOnClose = true;
          transports.push(t);
          return new ClaudeStreamClient({ ...opts, transport: t });
        },
      });

      const internals = driver as unknown as {
        scanExternalSessionOwnersForDelete: (
          id: string,
        ) => Promise<"locked" | "unlocked" | "unknown">;
      };
      const origScan =
        internals.scanExternalSessionOwnersForDelete.bind(driver);
      let delayedOnce = false;
      internals.scanExternalSessionOwnersForDelete = async (id: string) => {
        if (!delayedOnce && id === nativeId) {
          delayedOnce = true;
          // Hold preflight open until the idle timer tears down the runtime
          // while the child process has not yet exited at the OS level.
          for (let i = 0; i < 100 && !transports[0]?.closed; i++) {
            await new Promise((r) => setTimeout(r, 10));
          }
        }
        return origScan(id);
      };

      try {
        await driver.sendMessage(nativeId, { text: "hello" });
        assert.strictEqual(transports.length, 1);
        assert.strictEqual(transports[0].closed, false);

        // Delete enters while runtime is still live (closingClientsBySession empty),
        // then idle teardown fires during preflight leaving a closing child alive.
        await assert.rejects(() => driver.deleteSession(nativeId), {
          code: "session_busy",
        });
        assert.strictEqual(transports[0].closed, true);
        assert.strictEqual(await exists(filePath), true);

        // Once the child confirms OS exit, delete succeeds.
        transports[0].finishExit();
        await new Promise((r) => setTimeout(r, 10));
        await driver.deleteSession(nativeId);
        assert.strictEqual(await exists(filePath), false);
      } finally {
        transports[0]?.finishExit();
        driver.dispose();
      }
    });

    test("retains closing guard after failed cold resume until Claude child exits", async () => {
      const claudeHome = path.join(tmpDir, "claude-failed-resume-exit");
      const nativeId = "claude-failed-resume-1";
      const filePath = await seedClaudeSession(claudeHome, "proj-a", nativeId);

      const transports: MockClaudeTransport[] = [];
      const driver = new ClaudeDriver({
        getClaudeHome: () => claudeHome,
        checkCliAvailable: async () => true,
        isPidAlive: () => false,
        createStreamClient: (opts) => {
          const t = new MockClaudeTransport((msg, tr) => {
            if (msg.type === "control_request") {
              const req = msg.request as Record<string, unknown>;
              if (req.subtype === "initialize") {
                tr.emit({
                  type: "control_response",
                  response: {
                    subtype: "error",
                    request_id: msg.request_id,
                    error: "initialize failed",
                  },
                });
              }
            }
          });
          t.deferExitOnClose = true;
          transports.push(t);
          return new ClaudeStreamClient({ ...opts, transport: t });
        },
      });

      try {
        await assert.rejects(
          () => driver.sendMessage(nativeId, { text: "hello" }),
          AgentControlError,
        );
        assert.strictEqual(transports.length, 1);
        assert.strictEqual(transports[0].closed, true);

        await assert.rejects(() => driver.deleteSession(nativeId), {
          code: "session_busy",
        });
        assert.strictEqual(await exists(filePath), true);

        transports[0].finishExit();
        await new Promise((r) => setTimeout(r, 10));
        await driver.deleteSession(nativeId);
        assert.strictEqual(await exists(filePath), false);
      } finally {
        transports[0]?.finishExit();
        driver.dispose();
      }
    });

    test("fails closed without hanging when a FIFO occupies the tombstone path", async () => {
      if (process.platform === "win32") {
        return;
      }
      const claudeHome = path.join(tmpDir, "claude-fifo-tombstone");
      const nativeId = "claude-fifo-1";
      const filePath = await seedClaudeSession(claudeHome, "proj-a", nativeId);
      const tombstoneDir = path.join(
        claudeHome,
        "state",
        "deleted-transcripts",
      );
      await fsPromises.mkdir(tombstoneDir, { recursive: true });
      const hash = createHash("sha256")
        .update(`proj-a/${nativeId}.jsonl`.toLowerCase(), "utf8")
        .digest("hex");
      const fifoPath = path.join(tombstoneDir, hash);
      await execFileAsync("mkfifo", [fifoPath]);

      const driver = new ClaudeDriver({
        getClaudeHome: () => claudeHome,
        checkCliAvailable: async () => true,
        isPidAlive: () => false,
      });

      try {
        await assert.rejects(() => driver.deleteSession(nativeId), {
          code: "unsupported",
        });
        assert.strictEqual(await exists(filePath), true);
      } finally {
        driver.dispose();
      }
    });

    test("preserves superseded companion directories when sibling scan hits unreadable project dir", async () => {
      if (process.platform === "win32" || process.getuid?.() === 0) {
        return;
      }
      const claudeHome = path.join(tmpDir, "claude-sibling-unreadable");
      const nativeId = "claude-sib-1";
      await seedClaudeSession(claudeHome, "proj-a", nativeId);
      const supersededDir = path.join(
        claudeHome,
        "projects",
        "proj-a",
        `${nativeId}.superseded-1`,
      );
      await fsPromises.mkdir(supersededDir, { recursive: true });
      await fsPromises.writeFile(path.join(supersededDir, "keep.txt"), "keep");

      const otherProj = path.join(claudeHome, "projects", "proj-b");
      await fsPromises.mkdir(otherProj, { recursive: true });

      const driver = new ClaudeDriver({
        getClaudeHome: () => claudeHome,
        checkCliAvailable: async () => true,
        isPidAlive: () => false,
        createStreamClient: (opts) => {
          const t = new MockClaudeTransport((msg, tr) => {
            if (msg.type === "control_request") {
              const req = msg.request as Record<string, unknown>;
              if (req.subtype === "initialize") {
                tr.emit({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: msg.request_id,
                    response: { current_permission_mode: "default" },
                  },
                });
              }
            } else if (msg.type === "user") {
              tr.emit({
                type: "result",
                subtype: "success",
                is_error: false,
                session_id: nativeId,
              });
            }
          });
          const origCloseAndWait = t.closeAndWait.bind(t);
          t.closeAndWait = async () => {
            // Preflight project scan has completed; make otherProj unreadable
            // before step-3 sibling scan runs so it hits real EACCES.
            await fsPromises.chmod(otherProj, 0o000);
            return origCloseAndWait();
          };
          return new ClaudeStreamClient({ ...opts, transport: t });
        },
      });

      try {
        await driver.sendMessage(nativeId, { text: "seed idle runtime" });
        await new Promise((r) => setTimeout(r, 25));

        await driver.deleteSession(nativeId);
        assert.strictEqual(
          await exists(
            path.join(claudeHome, "projects", "proj-a", `${nativeId}.jsonl`),
          ),
          false,
        );
        assert.strictEqual(await exists(supersededDir), true);
      } finally {
        await fsPromises.chmod(otherProj, 0o755).catch(() => undefined);
        driver.dispose();
      }
    });

    test("ClaudeDriver preserves conflicting alias on revalidation EACCES and guards delayed metadata reads without discarding recreated sessions", async () => {
      if (process.platform === "win32" || process.getuid?.() === 0) {
        return;
      }
      const claudeHome = path.join(tmpDir, "claude-conflict-and-delayed");
      const idA = "claude-delayed-a";
      const idB = "claude-delayed-b";
      const fileA = await seedClaudeSession(claudeHome, "proj-a", idA);
      await seedClaudeSession(claudeHome, "proj-a", idB);

      const driver = new ClaudeDriver({
        getClaudeHome: () => claudeHome,
        checkCliAvailable: async () => true,
        isPidAlive: () => false,
      });

      const internals = driver as unknown as {
        watching: boolean;
        onSessionCb?: (delta: { type: string; sessionId: string }) => void;
        indexFileMetadata: (
          filePath: string,
          opts?: { skipStat?: boolean },
        ) => Promise<unknown>;
        handleFileChanged: (filePath: string) => Promise<void>;
        metaCache: Map<string, unknown>;
        idToPath: Map<string, string>;
      };
      const emittedDeltas: Array<{ type: string; sessionId: string }> = [];
      internals.watching = true;
      internals.onSessionCb = (d) => emittedDeltas.push(d);

      const conflictDir = path.join(claudeHome, "projects", "proj-conflict");
      const conflictId = "claude-conflict-io";
      const conflictCanonical = await seedClaudeSession(
        claudeHome,
        "proj-canonical",
        conflictId,
      );
      const conflictCopy = path.join(conflictDir, "alias-copy.jsonl");
      try {
        // 1. Conflict revalidation encountering EACCES on a cached alias file in the same project dir
        //    must fail closed with session_busy and preserve the cached alias entry.
        await fsPromises.mkdir(conflictDir, { recursive: true });
        await fsPromises.copyFile(conflictCanonical, conflictCopy);
        await driver.listSessions(50);
        assert.strictEqual(internals.metaCache.has(conflictCopy), true);

        await fsPromises.chmod(conflictCopy, 0o000);
        await assert.rejects(() => driver.deleteSession(conflictId), {
          code: "session_busy",
        });
        assert.strictEqual(internals.metaCache.has(conflictCopy), true);
        await fsPromises.chmod(conflictCopy, 0o644);

        // 2. Delayed watcher read of A overlapping delete of A must not resurrect A.
        const origIndex = internals.indexFileMetadata.bind(driver);
        let releaseRead!: () => void;
        let readEntered!: () => void;
        const enteredPromise = new Promise<void>((r) => {
          readEntered = r;
        });
        const gate = new Promise<void>((r) => {
          releaseRead = r;
        });
        internals.indexFileMetadata = async (fp, opts) => {
          const res = await origIndex(fp, opts);
          if (fp === fileA) {
            readEntered();
            await gate;
          }
          return res;
        };

        const watched1 = internals.handleFileChanged(fileA);
        await enteredPromise;
        await driver.deleteSession(idA);
        releaseRead();
        await watched1;
        assert.strictEqual(internals.idToPath.has(idA), false);
        assert.strictEqual(
          emittedDeltas.some(
            (d) =>
              d.type === "session_upsert" && d.sessionId === `claude:${idA}`,
          ),
          false,
        );

        // 3. Recreate A, start delayed read of A, concurrently delete unrelated B -> A stays indexed.
        internals.indexFileMetadata = origIndex;
        await seedClaudeSession(claudeHome, "proj-a", idA);
        let releaseRead2!: () => void;
        let readEntered2!: () => void;
        const enteredPromise2 = new Promise<void>((r) => {
          readEntered2 = r;
        });
        const gate2 = new Promise<void>((r) => {
          releaseRead2 = r;
        });
        internals.indexFileMetadata = async (fp, opts) => {
          const res = await origIndex(fp, opts);
          if (fp === fileA) {
            readEntered2();
            await gate2;
          }
          return res;
        };

        const watched2 = internals.handleFileChanged(fileA);
        await enteredPromise2;
        await driver.deleteSession(idB);
        releaseRead2();
        await watched2;
        assert.strictEqual(internals.idToPath.has(idA), true);
      } finally {
        await fsPromises.chmod(conflictCopy, 0o644).catch(() => undefined);
        await fsPromises.chmod(conflictDir, 0o755).catch(() => undefined);
        driver.dispose();
      }
    });
  });

  suite("CopilotDriver.deleteSession", () => {
    async function seedCopilotSession(
      copilotHome: string,
      nativeId: string,
      opts: { withEvents?: boolean } = {},
    ): Promise<string> {
      const dir = path.join(copilotHome, "session-state", nativeId);
      await fsPromises.mkdir(dir, { recursive: true });
      await fsPromises.writeFile(
        path.join(dir, "workspace.yaml"),
        `id: ${nativeId}\ncwd: ${projectDir}\nsummary: Copilot Chat\n`,
      );
      if (opts.withEvents !== false) {
        await fsPromises.writeFile(
          path.join(dir, "events.jsonl"),
          `${JSON.stringify({
            type: "user.message",
            timestamp: "2026-12-26T10:00:00.000Z",
            data: { content: "Hello Copilot" },
          })}\n`,
        );
      }
      return dir;
    }

    test("deletes session directory, cleans dead lock files, cleans session-store.db, and works when CLI is absent", async () => {
      const copilotHome = path.join(tmpDir, "copilot-home");
      const nativeId = "copilot-del-1";
      const sessionDir = await seedCopilotSession(copilotHome, nativeId);
      await fsPromises.mkdir(path.join(sessionDir, "checkpoints"), {
        recursive: true,
      });
      await fsPromises.writeFile(
        path.join(sessionDir, "checkpoints", "c1.json"),
        "{}",
      );
      await fsPromises.writeFile(
        path.join(sessionDir, "inuse.888888.lock"),
        "",
      );
      await fsPromises.writeFile(
        path.join(sessionDir, ".workspace-fork.lock"),
        "",
      );

      // Seed session-store.db if node:sqlite is available in this runtime.
      const getBuiltin = (
        process as unknown as {
          getBuiltinModule?: (id: string) => unknown;
        }
      ).getBuiltinModule;
      const sqlite =
        typeof getBuiltin === "function"
          ? (getBuiltin("node:sqlite") as
              | {
                  DatabaseSync?: new (loc: string) => {
                    exec: (sql: string) => void;
                    prepare: (sql: string) => {
                      all: (...args: unknown[]) => unknown[];
                      run: (...args: unknown[]) => unknown;
                    };
                    close: () => void;
                  };
                }
              | undefined)
          : undefined;
      const dbPath = path.join(copilotHome, "session-store.db");
      if (sqlite?.DatabaseSync) {
        const db = new sqlite.DatabaseSync(dbPath);
        db.exec(
          `CREATE TABLE sessions (id TEXT);
           CREATE TABLE turns (session_id TEXT);
           INSERT INTO sessions VALUES ('${nativeId}'), ('keep-me');
           INSERT INTO turns VALUES ('${nativeId}'), ('keep-me');`,
        );
        db.close();
      }

      const driver = new CopilotDriver({
        getCopilotHome: () => copilotHome,
        checkCliAvailable: async () => false,
        isPidAlive: () => false,
      });

      try {
        const probe = await driver.probe();
        assert.strictEqual(probe.capabilities.deleteSession, true);

        await driver.deleteSession(nativeId);
        assert.strictEqual(await exists(sessionDir), false);

        if (sqlite?.DatabaseSync) {
          const db = new sqlite.DatabaseSync(dbPath);
          const sessions = db.prepare("SELECT id FROM sessions").all();
          const turns = db.prepare("SELECT session_id FROM turns").all();
          db.close();
          assert.strictEqual(sessions.length, 1);
          assert.strictEqual(turns.length, 1);
        }
      } finally {
        driver.dispose();
      }
    });

    test("rejects workspace-only stub with 404, pre-existing locks with 409, and case mismatch with 404 leaving files intact", async () => {
      const copilotHome = path.join(tmpDir, "copilot-guards");
      const stubId = "copilot-stub-1";
      const stubDir = await seedCopilotSession(copilotHome, stubId, {
        withEvents: false,
      });

      const lockedId = "copilot-locked-1";
      const lockedDir = await seedCopilotSession(copilotHome, lockedId);
      await fsPromises.writeFile(path.join(lockedDir, "inuse.777777.hold"), "");
      await fsPromises.writeFile(path.join(lockedDir, "extra.txt"), "keep");

      const forkLockId = "copilot-fork-lock-1";
      const forkLockDir = await seedCopilotSession(copilotHome, forkLockId);
      await fsPromises.writeFile(
        path.join(forkLockDir, ".workspace-fork.lock"),
        "unexpected-payload",
      );
      await fsPromises.writeFile(path.join(forkLockDir, "extra.txt"), "keep");

      const symlinkForkLockId = "copilot-symlink-fork-lock-1";
      const symlinkForkLockDir = await seedCopilotSession(
        copilotHome,
        symlinkForkLockId,
      );
      await fsPromises.writeFile(
        path.join(symlinkForkLockDir, "extra.txt"),
        "keep",
      );
      const symlinkTarget = path.join(tmpDir, "external-fork-lock-target");
      await fsPromises.writeFile(symlinkTarget, "");
      let symlinkCreated = false;
      try {
        await fsPromises.symlink(
          symlinkTarget,
          path.join(symlinkForkLockDir, ".workspace-fork.lock"),
        );
        symlinkCreated = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "EPERM" && code !== "EACCES") {
          throw err;
        }
      }

      const caseId = "CopilotCase-1";
      await seedCopilotSession(copilotHome, caseId);

      const driver = new CopilotDriver({
        getCopilotHome: () => copilotHome,
        checkCliAvailable: async () => true,
        isPidAlive: (pid) => pid === 777777,
      });

      try {
        await assert.rejects(() => driver.deleteSession(stubId), {
          code: "session_not_found",
        });
        assert.strictEqual(
          await exists(path.join(stubDir, "workspace.yaml")),
          true,
        );

        await assert.rejects(() => driver.deleteSession(lockedId), {
          code: "session_busy",
        });
        assert.strictEqual(
          await exists(path.join(lockedDir, "extra.txt")),
          true,
        );

        await assert.rejects(() => driver.deleteSession(forkLockId), {
          code: "session_busy",
        });
        assert.strictEqual(
          await exists(path.join(forkLockDir, "extra.txt")),
          true,
        );

        if (symlinkCreated) {
          await assert.rejects(() => driver.deleteSession(symlinkForkLockId), {
            code: "session_busy",
          });
          assert.strictEqual(
            await exists(path.join(symlinkForkLockDir, "extra.txt")),
            true,
          );
        }

        await assert.rejects(() => driver.deleteSession(caseId.toLowerCase()), {
          code: "session_not_found",
        });
      } finally {
        driver.dispose();
      }
    });

    test("hasLinuxProcLockForInode parses standard, blocked-waiter, and btrfs rows without suffix collisions", () => {
      const sample = [
        "1: FLOCK  ADVISORY  WRITE 1234 00:47:9123 0 EOF",
        "2: POSIX  ADVISORY  WRITE 2345 08:30:4567 0 1024",
        "3: -> FLOCK  ADVISORY  WRITE 3456 00:2a:7890 0 EOF",
        "4: malformed line without devino",
        "5: FLOCK  ADVISORY  WRITE 4567 zz:01:6543 0 EOF",
      ].join("\n");
      assert.strictEqual(hasLinuxProcLockForInode(sample, 123n), false);
      assert.strictEqual(hasLinuxProcLockForInode(sample, 9123n), true);
      assert.strictEqual(hasLinuxProcLockForInode(sample, 4567n), true);
      assert.strictEqual(hasLinuxProcLockForInode(sample, 7890n), true);
      assert.strictEqual(hasLinuxProcLockForInode(sample, 6543n), false);
      assert.strictEqual(hasLinuxProcLockForInode(sample, 0n), false);
    });

    test("probes .workspace-fork.lock via lsof on macOS and allows 0-byte idle marker on Windows", async () => {
      const copilotHome = path.join(tmpDir, "copilot-platform-fork-lock");

      // macOS: held (lsof prints PID) -> 409; probe error / exit-0 stderr / timeout -> 409;
      // live inuse.<pid>.hold created during lsof -> 409; idle (lsof exit 1 empty) -> deletes.
      const macBusyId = "copilot-mac-busy";
      const macBusyDir = await seedCopilotSession(copilotHome, macBusyId);
      await fsPromises.writeFile(
        path.join(macBusyDir, ".workspace-fork.lock"),
        "",
      );
      await fsPromises.writeFile(path.join(macBusyDir, "extra.txt"), "keep");

      const macErrId = "copilot-mac-err";
      const macErrDir = await seedCopilotSession(copilotHome, macErrId);
      await fsPromises.writeFile(
        path.join(macErrDir, ".workspace-fork.lock"),
        "",
      );
      await fsPromises.writeFile(path.join(macErrDir, "extra.txt"), "keep");

      const macRaceId = "copilot-mac-race";
      const macRaceDir = await seedCopilotSession(copilotHome, macRaceId);
      await fsPromises.writeFile(
        path.join(macRaceDir, ".workspace-fork.lock"),
        "",
      );
      await fsPromises.writeFile(path.join(macRaceDir, "extra.txt"), "keep");

      const macSwapId = "copilot-mac-swap";
      const macSwapDir = await seedCopilotSession(copilotHome, macSwapId);
      await fsPromises.writeFile(
        path.join(macSwapDir, ".workspace-fork.lock"),
        "",
      );

      const macIdleId = "copilot-mac-idle";
      const macIdleDir = await seedCopilotSession(copilotHome, macIdleId);
      await fsPromises.writeFile(
        path.join(macIdleDir, ".workspace-fork.lock"),
        "",
      );

      let lsofMode:
        | "locked"
        | "mixed_owned_and_external"
        | "orphan_fd"
        | "error"
        | "exit0_stderr"
        | "timeout"
        | "malformed_stdout"
        | "race_inuse"
        | "swap_fork_lock"
        | "unlocked" = "locked";
      let raceProbeCount = 0;
      let swapProbeCount = 0;
      const seenCalls: Array<{ command: string; args: string[] }> = [];
      const macDriver = new CopilotDriver({
        getCopilotHome: () => copilotHome,
        platform: "darwin",
        checkCliAvailable: async () => true,
        isPidAlive: (pid) => pid === 777777,
        execLockProbe: async (command, args) => {
          seenCalls.push({ command, args });
          if (lsofMode === "locked") {
            return { stdout: "p4242\nf3\n", stderr: "" };
          }
          if (lsofMode === "mixed_owned_and_external") {
            return { stdout: "p4242\nf3\np7777\nf5\n", stderr: "" };
          }
          if (lsofMode === "orphan_fd") {
            return { stdout: "f3\n", stderr: "" };
          }
          if (lsofMode === "exit0_stderr") {
            return { stdout: "", stderr: "lsof: WARNING: cannot stat" };
          }
          if (lsofMode === "malformed_stdout") {
            return { stdout: "unexpected-token\n", stderr: "" };
          }
          if (lsofMode === "timeout") {
            throw Object.assign(new Error("lsof timed out"), {
              code: 1,
              killed: true,
              signal: "SIGTERM",
              stdout: "",
              stderr: "",
            });
          }
          if (lsofMode === "error") {
            throw Object.assign(new Error("lsof failed"), {
              code: 1,
              stdout: "",
              stderr: "lsof: permission denied",
            });
          }
          if (lsofMode === "race_inuse") {
            raceProbeCount += 1;
            // Create the live marker during the 2nd lsof (`lockAfter`, right before companion removal)
            // so the test specifically exercises the post-lsof readdir refresh.
            if (raceProbeCount === 2) {
              await fsPromises.writeFile(
                path.join(macRaceDir, "inuse.777777.hold"),
                "",
              );
            }
          }
          if (lsofMode === "swap_fork_lock") {
            swapProbeCount += 1;
            // Replace `.workspace-fork.lock` with a distinct inode during the 3rd lsof (`postLock` in Phase b)
            // so Phase (b)'s `(dev, ino)` identity check rejects deletion leaving `events.jsonl` intact.
            if (swapProbeCount === 3) {
              const lockFile = path.join(macSwapDir, ".workspace-fork.lock");
              const replacement = path.join(
                copilotHome,
                "replacement-fork-lock",
              );
              await fsPromises.writeFile(replacement, "");
              await fsPromises.rename(replacement, lockFile);
            }
          }
          throw Object.assign(new Error("no open files"), {
            code: 1,
            stdout: "",
            stderr: "",
          });
        },
      });

      const winIdleId = "copilot-win-idle";
      const winIdleDir = await seedCopilotSession(copilotHome, winIdleId);
      const winIdleLock = path.join(winIdleDir, ".workspace-fork.lock");
      await fsPromises.writeFile(winIdleLock, "");
      const winNonEmptyId = "copilot-win-nonempty";
      const winNonEmptyDir = await seedCopilotSession(
        copilotHome,
        winNonEmptyId,
      );
      const winNonEmptyLock = path.join(winNonEmptyDir, ".workspace-fork.lock");
      await fsPromises.writeFile(winNonEmptyLock, "payload");

      const winDriver = new CopilotDriver({
        getCopilotHome: () => copilotHome,
        platform: "win32",
        checkCliAvailable: async () => true,
        isPidAlive: () => false,
      });

      try {
        lsofMode = "locked";
        await assert.rejects(() => macDriver.deleteSession(macBusyId), {
          code: "session_busy",
        });
        assert.strictEqual(
          await exists(path.join(macBusyDir, "extra.txt")),
          true,
        );
        assert.strictEqual(seenCalls[0]?.command, "/usr/sbin/lsof");
        assert.deepStrictEqual(seenCalls[0]?.args.slice(0, 3), [
          "-nP",
          "-Fp",
          "--",
        ]);

        // Verify owned-PID exemption with `f<fd>` lines, mixed owned+external rejection, and orphan `f<fd>` fail-closed.
        const probeMac = macDriver as unknown as {
          probeWorkspaceForkLock(
            lockPath: string,
            ownedPids?: ReadonlySet<number>,
          ): Promise<{ state: "locked" | "unlocked" | "unknown" }>;
        };
        assert.strictEqual(
          (
            await probeMac.probeWorkspaceForkLock(
              path.join(macBusyDir, ".workspace-fork.lock"),
              new Set([4242]),
            )
          ).state,
          "unlocked",
        );
        lsofMode = "mixed_owned_and_external";
        assert.strictEqual(
          (
            await probeMac.probeWorkspaceForkLock(
              path.join(macBusyDir, ".workspace-fork.lock"),
              new Set([4242]),
            )
          ).state,
          "locked",
        );
        lsofMode = "orphan_fd";
        assert.strictEqual(
          (
            await probeMac.probeWorkspaceForkLock(
              path.join(macBusyDir, ".workspace-fork.lock"),
              new Set([4242]),
            )
          ).state,
          "unknown",
        );

        for (const mode of [
          "error",
          "exit0_stderr",
          "malformed_stdout",
          "orphan_fd",
          "timeout",
        ] as const) {
          lsofMode = mode;
          await assert.rejects(() => macDriver.deleteSession(macErrId), {
            code: "session_busy",
          });
          assert.strictEqual(
            await exists(path.join(macErrDir, "extra.txt")),
            true,
          );
        }

        lsofMode = "race_inuse";
        raceProbeCount = 0;
        await assert.rejects(() => macDriver.deleteSession(macRaceId), {
          code: "session_busy",
        });
        assert.strictEqual(
          await exists(path.join(macRaceDir, "extra.txt")),
          true,
        );

        lsofMode = "swap_fork_lock";
        swapProbeCount = 0;
        await assert.rejects(() => macDriver.deleteSession(macSwapId), {
          code: "session_busy",
        });
        assert.strictEqual(
          await exists(path.join(macSwapDir, "events.jsonl")),
          true,
        );

        lsofMode = "unlocked";
        await macDriver.deleteSession(macIdleId);
        assert.strictEqual(await exists(macIdleDir), false);

        // Probe the Windows branch directly so POSIX runners do not trip path.win32.join on /tmp;
        // on native Windows runners, also run full end-to-end deleteSession assertions.
        const probeWin = winDriver as unknown as {
          probeWorkspaceForkLock(
            lockPath: string,
          ): Promise<{ state: "locked" | "unlocked" | "unknown" }>;
        };
        assert.strictEqual(
          (await probeWin.probeWorkspaceForkLock(winNonEmptyLock)).state,
          "unknown",
        );
        assert.strictEqual(
          (await probeWin.probeWorkspaceForkLock(winIdleLock)).state,
          "unlocked",
        );
        if (process.platform === "win32") {
          await assert.rejects(() => winDriver.deleteSession(winNonEmptyId), {
            code: "session_busy",
          });
          await winDriver.deleteSession(winIdleId);
          assert.strictEqual(await exists(winIdleDir), false);
        }
      } finally {
        macDriver.dispose();
        winDriver.dispose();
      }
    });

    test("blocks deletion while .workspace-fork.lock is actively locked on Linux and deletes after release", async function () {
      if (process.platform !== "linux") {
        this.skip();
      }
      this.timeout(10_000);
      const copilotHome = path.join(tmpDir, "copilot-live-fork-lock");
      const nativeId = "copilot-live-fork-lock-1";
      const sessionDir = await seedCopilotSession(copilotHome, nativeId);
      const lockPath = path.join(sessionDir, ".workspace-fork.lock");
      await fsPromises.writeFile(lockPath, "");
      await fsPromises.writeFile(path.join(sessionDir, "extra.txt"), "keep");

      const holder = spawn("flock", ["--no-fork", lockPath, "sleep", "15"], {
        stdio: "ignore",
      });
      const exitPromise = new Promise<void>((resolve) => {
        holder.once("exit", () => resolve());
        holder.once("error", () => resolve());
      });
      const spawned = await new Promise<boolean>((resolve) => {
        holder.once("spawn", () => resolve(true));
        holder.once("error", () => resolve(false));
      });
      if (!spawned) {
        this.skip();
      }

      const driver = new CopilotDriver({
        getCopilotHome: () => copilotHome,
        checkCliAvailable: async () => true,
        isPidAlive: () => false,
      });

      try {
        const st = await fsPromises.lstat(lockPath, { bigint: true });
        let lockedObserved = false;
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          let locks = "";
          try {
            locks = await fsPromises.readFile("/proc/locks", "utf8");
          } catch {
            break;
          }
          if (hasLinuxProcLockForInode(locks, st.ino)) {
            lockedObserved = true;
            break;
          }
          if (holder.exitCode !== null || holder.signalCode !== null) {
            break;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        if (!lockedObserved) {
          this.skip();
        }

        await assert.rejects(() => driver.deleteSession(nativeId), {
          code: "session_busy",
        });
        assert.strictEqual(
          await exists(path.join(sessionDir, "extra.txt")),
          true,
        );

        if (holder.exitCode === null && holder.signalCode === null) {
          holder.kill("SIGTERM");
        }
        await exitPromise;

        await driver.deleteSession(nativeId);
        assert.strictEqual(await exists(sessionDir), false);
      } finally {
        try {
          if (holder.exitCode === null && holder.signalCode === null) {
            holder.kill("SIGKILL");
          }
        } catch {
          // ignore
        }
        await exitPromise;
        driver.dispose();
      }
    });

    test("releases idle managed ACP runtime silently before deletion and fails closed if lingering child refuses exit", async () => {
      const copilotHome = path.join(tmpDir, "copilot-idle");
      const nativeId = "copilot-idle-1";
      const sessionDir = await seedCopilotSession(copilotHome, nativeId);

      const transports: MockAcpTransport[] = [];
      const driver = new CopilotDriver({
        getCopilotHome: () => copilotHome,
        checkCliAvailable: async () => true,
        isPidAlive: () => false,
        createTransport: () => {
          const t = new MockAcpTransport((msg, tr) => {
            if (msg.method === "initialize") {
              tr.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { protocolVersion: 1, agentCapabilities: {} },
              });
            } else if (msg.method === "session/load") {
              tr.emit({ jsonrpc: "2.0", id: msg.id, result: {} });
            } else if (msg.method === "session/prompt") {
              tr.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { stopReason: "end_turn" },
              });
            } else if (msg.method === "session/close") {
              tr.emit({ jsonrpc: "2.0", id: msg.id, result: {} });
            }
          });
          t.closeAndWaitResult = false;
          transports.push(t);
          return t;
        },
      });

      try {
        await driver.sendMessage(nativeId, { text: "ping" });
        assert.strictEqual(transports.length, 1);

        let caught: unknown;
        try {
          await driver.deleteSession(nativeId);
        } catch (err) {
          caught = err;
        }
        assert.ok(caught instanceof AgentControlError);
        assert.strictEqual(caught.code, "session_busy");
        assert.strictEqual(caught.runtimeReleased, true);
        assert.strictEqual(await exists(sessionDir), true);

        // Once the lingering child exits, subsequent delete succeeds.
        transports[0].close();
        await driver.deleteSession(nativeId);
        assert.strictEqual(await exists(sessionDir), false);
      } finally {
        driver.dispose();
      }
    });

    test("retains closing guard after ordinary idle teardown until child OS exit is confirmed", async () => {
      const copilotHome = path.join(tmpDir, "copilot-ordinary-idle-exit");
      const nativeId = "copilot-ordinary-idle-1";
      const sessionDir = await seedCopilotSession(copilotHome, nativeId);

      const transports: MockAcpTransport[] = [];
      const driver = new CopilotDriver({
        getCopilotHome: () => copilotHome,
        idleTimeoutMs: 20,
        checkCliAvailable: async () => true,
        isPidAlive: () => false,
        createTransport: () => {
          const t = new MockAcpTransport((msg, tr) => {
            if (msg.method === "initialize") {
              tr.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { protocolVersion: 1, agentCapabilities: {} },
              });
            } else if (msg.method === "session/load") {
              tr.emit({ jsonrpc: "2.0", id: msg.id, result: {} });
            } else if (msg.method === "session/prompt") {
              tr.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { stopReason: "end_turn" },
              });
            } else if (msg.method === "session/close") {
              tr.emit({ jsonrpc: "2.0", id: msg.id, result: {} });
            }
          });
          t.deferExitOnClose = true;
          transports.push(t);
          return t;
        },
      });

      try {
        await driver.sendMessage(nativeId, { text: "ping" });
        assert.strictEqual(transports.length, 1);

        // Wait for ordinary idle teardown to call client.close() while OS exit is still pending.
        for (let i = 0; i < 100 && !transports[0].closed; i++) {
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.strictEqual(transports[0].closed, true);

        // Delete must be rejected until the child confirms exit.
        await assert.rejects(() => driver.deleteSession(nativeId), {
          code: "session_busy",
        });
        assert.strictEqual(await exists(sessionDir), true);

        // Once the child actually exits, the closing guard clears and delete succeeds.
        transports[0].finishExit();
        await new Promise((r) => setTimeout(r, 10));
        await driver.deleteSession(nativeId);
        assert.strictEqual(await exists(sessionDir), false);
      } finally {
        transports[0]?.finishExit();
        driver.dispose();
      }
    });

    test("retains closing guard after failed ACP session/load until child OS exit is confirmed, blocks retry sends, and re-enables deleteSession via fingerprint", async () => {
      const copilotHome = path.join(tmpDir, "copilot-failed-load-exit");
      const nativeId = "copilot-failed-load-1";
      const sessionDir = await seedCopilotSession(copilotHome, nativeId);

      const transports: MockAcpTransport[] = [];
      let failLoad = true;
      const driver = new CopilotDriver({
        getCopilotHome: () => copilotHome,
        checkCliAvailable: async () => true,
        isPidAlive: () => false,
        createTransport: () => {
          const t = new MockAcpTransport((msg, tr) => {
            if (msg.method === "initialize") {
              tr.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { protocolVersion: 1, agentCapabilities: {} },
              });
            } else if (msg.method === "session/load") {
              if (failLoad) {
                tr.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  error: { code: -32000, message: "load failed" },
                });
              } else {
                tr.emit({ jsonrpc: "2.0", id: msg.id, result: {} });
              }
            } else if (msg.method === "session/prompt") {
              tr.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { stopReason: "end_turn" },
              });
            }
          });
          t.deferExitOnClose = true;
          transports.push(t);
          return t;
        },
      });

      const internals = driver as unknown as {
        watching: boolean;
        onSessionCb?: (delta: {
          type: string;
          sessionId: string;
          session?: { capabilities?: { deleteSession?: boolean } };
        }) => void;
        managed: { closingWaitTimeoutMs: number };
        emitSessionUpdate: (id: string) => Promise<void>;
      };
      const emittedDeltas: Array<{
        type: string;
        sessionId: string;
        session?: { capabilities?: { deleteSession?: boolean } };
      }> = [];
      internals.watching = true;
      internals.onSessionCb = (d) => emittedDeltas.push(d);
      internals.managed.closingWaitTimeoutMs = 40;

      try {
        await assert.rejects(
          () => driver.sendMessage(nativeId, { text: "ping" }),
          AgentControlError,
        );
        assert.strictEqual(transports.length, 1);
        assert.strictEqual(transports[0].closed, true);

        // Wait for onRuntimeClosed to emit the busy snapshot (deleteSession: false).
        for (
          let i = 0;
          i < 50 &&
          !emittedDeltas.some(
            (d) =>
              d.type === "session_upsert" &&
              d.session?.capabilities?.deleteSession === false,
          );
          i++
        ) {
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.strictEqual(
          emittedDeltas.some(
            (d) =>
              d.type === "session_upsert" &&
              d.session?.capabilities?.deleteSession === false,
          ),
          true,
        );

        // Retried sendMessage must NOT spawn a second child while the failed
        // child is still exiting; it must reject with 409 session_busy.
        failLoad = false;
        await assert.rejects(
          () => driver.sendMessage(nativeId, { text: "retry" }),
          { code: "session_busy" },
        );
        assert.strictEqual(transports.length, 1);

        await assert.rejects(() => driver.deleteSession(nativeId), {
          code: "session_busy",
        });
        assert.strictEqual(await exists(sessionDir), true);

        // Once the failed child finishes exiting, the fingerprint includes
        // `capabilities.deleteSession` so a recovery `session_upsert` with
        // `deleteSession: true` is published and deletion succeeds.
        transports[0].finishExit();
        for (
          let i = 0;
          i < 50 &&
          !emittedDeltas.some(
            (d) =>
              d.type === "session_upsert" &&
              d.session?.capabilities?.deleteSession === true,
          );
          i++
        ) {
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.strictEqual(
          emittedDeltas.some(
            (d) =>
              d.type === "session_upsert" &&
              d.session?.capabilities?.deleteSession === true,
          ),
          true,
        );

        await driver.deleteSession(nativeId);
        assert.strictEqual(await exists(sessionDir), false);
      } finally {
        transports[0]?.finishExit();
        driver.dispose();
      }
    });

    test("fails closed with 409 session_busy when session-state readdir fails before teardown", async () => {
      if (process.platform === "win32" || process.getuid?.() === 0) {
        return;
      }
      const copilotHome = path.join(tmpDir, "copilot-readdir-eio");
      const nativeId = "copilot-eio-1";
      await seedCopilotSession(copilotHome, nativeId);
      const stateDir = path.join(copilotHome, "session-state");

      const driver = new CopilotDriver({
        getCopilotHome: () => copilotHome,
        checkCliAvailable: async () => false,
        isPidAlive: () => false,
      });

      try {
        await fsPromises.chmod(stateDir, 0o000);
        try {
          let caught: unknown;
          try {
            await driver.deleteSession(nativeId);
          } catch (err) {
            caught = err;
          }
          assert.ok(caught instanceof AgentControlError);
          assert.strictEqual(caught.code, "session_busy");
          assert.strictEqual(caught.runtimeReleased, undefined);
        } finally {
          await fsPromises.chmod(stateDir, 0o755).catch(() => undefined);
        }
      } finally {
        driver.dispose();
      }
    });

    test("treats post-commit corrupt session-store.db cleanup failure as non-fatal", async () => {
      const copilotHome = path.join(tmpDir, "copilot-corrupt-db");
      const nativeId = "copilot-corrupt-db-1";
      await seedCopilotSession(copilotHome, nativeId);
      const stateDir = path.join(copilotHome, "session-state");
      const corruptDbFile = path.join(copilotHome, "session-store.db");
      await fsPromises.writeFile(
        corruptDbFile,
        "not-a-valid-sqlite-database",
        "utf8",
      );

      const driver = new CopilotDriver({
        getCopilotHome: () => copilotHome,
        checkCliAvailable: async () => false,
        isPidAlive: () => false,
      });

      try {
        await driver.deleteSession(nativeId);
        assert.strictEqual(await exists(path.join(stateDir, nativeId)), false);
      } finally {
        driver.dispose();
      }
    });
  });

  suite("AgyDriver.deleteSession", () => {
    async function seedAgySession(
      agyHome: string,
      nativeId: string,
      opts: { withConversation?: boolean; forkMarkerOnly?: boolean } = {},
    ): Promise<{ brainDir: string; convFile: string }> {
      const brainDir = path.join(agyHome, "brain", nativeId);
      await fsPromises.mkdir(brainDir, { recursive: true });
      if (opts.forkMarkerOnly) {
        await fsPromises.writeFile(
          path.join(brainDir, ".podium-fork.json"),
          JSON.stringify({
            forkedFrom: "p1",
            title: "Forked Agy",
            cwd: projectDir,
            safePermissionMode: "default",
            createdAt: "2026-12-26T10:00:00.000Z",
          }),
        );
      } else {
        const logsDir = path.join(brainDir, ".system_generated", "logs");
        await fsPromises.mkdir(logsDir, { recursive: true });
        await fsPromises.writeFile(
          path.join(logsDir, "transcript.jsonl"),
          `${JSON.stringify({
            type: "USER_INPUT",
            timestamp: "2026-12-26T10:00:00.000Z",
            content: "Hello Antigravity",
          })}\n`,
        );
      }

      const convFile = path.join(agyHome, "conversations", `${nativeId}.pb`);
      if (opts.withConversation) {
        await fsPromises.mkdir(path.dirname(convFile), { recursive: true });
        await fsPromises.writeFile(convFile, "pb");
      }
      return { brainDir, convFile };
    }

    test("disables deleteSession on non-default agyHome and rejects with 400 unsupported", async () => {
      const fakeHome = path.join(tmpDir, "user-home-nondefault");
      const customAgyHome = path.join(fakeHome, ".custom", "agy-alt");
      await seedAgySession(customAgyHome, "agy-custom-1");

      const driver = new AgyDriver({
        getHomeDir: () => fakeHome,
        getAgyHome: () => customAgyHome,
        checkCliAvailable: async () => true,
      });

      try {
        const probe = await driver.probe();
        assert.strictEqual(probe.capabilities.deleteSession, false);
        await assert.rejects(() => driver.deleteSession("agy-custom-1"), {
          code: "unsupported",
        });
      } finally {
        driver.dispose();
      }
    });

    test("deletes brain-only session (ENOENT conversations/), cleans leftover .podium-fork.json only when conversations absent, and preserves fork marker if conversations survive", async () => {
      const fakeHome = path.join(tmpDir, "user-home-default");
      const agyHome = path.join(fakeHome, ".gemini", "antigravity-cli");

      const idForkCleanup = "agy-fork-cleanup";
      const seeded1 = await seedAgySession(agyHome, idForkCleanup, {
        forkMarkerOnly: true,
        withConversation: false,
      });

      const idSurvivingConv = "agy-surviving-conv";
      const seeded2 = await seedAgySession(agyHome, idSurvivingConv, {
        forkMarkerOnly: true,
        withConversation: true,
      });

      const driver = new AgyDriver({
        getHomeDir: () => fakeHome,
        getAgyHome: () => agyHome,
        checkCliAvailable: async () => true,
        probePresenceLockForDelete: async () => "unlocked",
        runDeleteCommand: async () => ({
          code: 0,
          timedOut: false,
          stderr: "",
        }),
      });

      try {
        const probe = await driver.probe();
        assert.strictEqual(probe.capabilities.deleteSession, true);

        // Brain-only fork marker cleaned up once conversations/ is ENOENT.
        await driver.deleteSession(idForkCleanup);
        assert.strictEqual(await exists(seeded1.brainDir), false);

        // When conversations/<id>.* survives exit 0 unlocked -> throws AgentControlError
        // with an explicit reason and preserves .podium-fork.json.
        await assert.rejects(() => driver.deleteSession(idSurvivingConv), {
          code: "runtime_unavailable",
          message: /still remain on disk/,
        });
        assert.strictEqual(
          await exists(path.join(seeded2.brainDir, ".podium-fork.json")),
          true,
        );
      } finally {
        driver.dispose();
      }
    });

    test("removes leftover brain/<id>/ after agy conversations clean exits 0 and removes conversations/<id>.db", async () => {
      const fakeHome = path.join(tmpDir, "user-home-clean-leaves-brain");
      const agyHome = path.join(fakeHome, ".gemini", "antigravity-cli");

      const id = "agy-clean-leaves-brain-1";
      const seeded = await seedAgySession(agyHome, id, {
        withConversation: true,
      });

      const driver = new AgyDriver({
        getHomeDir: () => fakeHome,
        getAgyHome: () => agyHome,
        checkCliAvailable: async () => true,
        probePresenceLockForDelete: async () => "unlocked",
        // Real `agy conversations clean --yes <id>` deletes `conversations/<id>.*`
        // and exits 0 while leaving `brain/<id>/` intact on disk.
        runDeleteCommand: async () => {
          await fsPromises.rm(seeded.convFile, { force: true });
          return { code: 0, timedOut: false, stderr: "" };
        },
      });

      try {
        await driver.deleteSession(id);
        assert.strictEqual(await exists(seeded.convFile), false);
        assert.strictEqual(await exists(seeded.brainDir), false);
      } finally {
        driver.dispose();
      }
    });

    test("refuses to clean leftover brain/<id>/ when lock becomes held after agy conversations clean exits 0", async () => {
      const fakeHome = path.join(tmpDir, "user-home-clean-relocked");
      const agyHome = path.join(fakeHome, ".gemini", "antigravity-cli");

      const id = "agy-clean-relocked-1";
      const seeded = await seedAgySession(agyHome, id, {
        withConversation: true,
      });

      let lockCalls = 0;
      const driver = new AgyDriver({
        getHomeDir: () => fakeHome,
        getAgyHome: () => agyHome,
        checkCliAvailable: async () => true,
        probePresenceLockForDelete: async () => {
          lockCalls += 1;
          // Unlocked before and after runtime release, then locked after clean exits.
          return lockCalls >= 3 ? "locked" : "unlocked";
        },
        runDeleteCommand: async () => {
          await fsPromises.rm(seeded.convFile, { force: true });
          return { code: 0, timedOut: false, stderr: "" };
        },
      });

      try {
        await assert.rejects(() => driver.deleteSession(id), {
          code: "session_busy",
        });
        assert.strictEqual(await exists(seeded.brainDir), true);
      } finally {
        driver.dispose();
      }
    });

    test("safely deletes orphaned brain-only session when agy conversations clean reports not found and conversations/<id>.* is absent", async () => {
      const fakeHome = path.join(tmpDir, "user-home-orphan-brain");
      const agyHome = path.join(fakeHome, ".gemini", "antigravity-cli");

      const idOrphan = "agy-orphan-brain-1";
      const seededOrphan = await seedAgySession(agyHome, idOrphan, {
        withConversation: false,
      });

      const idWithConv = "agy-with-conv-not-found";
      const seededWithConv = await seedAgySession(agyHome, idWithConv, {
        withConversation: true,
      });

      const driver = new AgyDriver({
        getHomeDir: () => fakeHome,
        getAgyHome: () => agyHome,
        checkCliAvailable: async () => true,
        probePresenceLockForDelete: async () => "unlocked",
        runDeleteCommand: async (id) => ({
          code: 1,
          timedOut: false,
          stderr: `Error: conversation "${id}" not found\n`,
        }),
      });

      try {
        // Orphaned brain-only session (no conversations/<id>.*) is safely deleted.
        await driver.deleteSession(idOrphan);
        assert.strictEqual(await exists(seededOrphan.brainDir), false);

        // If conversations/<id>.* still exists, do NOT fall back to manual brain deletion.
        await assert.rejects(() => driver.deleteSession(idWithConv), {
          code: "runtime_unavailable",
        });
        assert.strictEqual(await exists(seededWithConv.brainDir), true);
        assert.strictEqual(await exists(seededWithConv.convFile), true);
      } finally {
        driver.dispose();
      }
    });

    test("enforces exact-case check, fail-closed presence lock, and timeout reconciliation", async () => {
      const fakeHome = path.join(tmpDir, "user-home-guards");
      const agyHome = path.join(fakeHome, ".gemini", "antigravity-cli");

      const idCase = "AgyCase-1";
      await seedAgySession(agyHome, idCase);

      const idLocked = "agy-locked-1";
      await seedAgySession(agyHome, idLocked);

      const idTimeoutAbsent = "agy-timeout-absent";
      const seededAbsent = await seedAgySession(agyHome, idTimeoutAbsent);

      const idTimeoutPresent = "agy-timeout-present";
      await seedAgySession(agyHome, idTimeoutPresent);

      let lockState: "locked" | "unlocked" | "unknown" = "unlocked";
      const driver = new AgyDriver({
        getHomeDir: () => fakeHome,
        getAgyHome: () => agyHome,
        checkCliAvailable: async () => true,
        probePresenceLockForDelete: async () => lockState,
        runDeleteCommand: async (id) => {
          if (id === idTimeoutAbsent) {
            await fsPromises.rm(seededAbsent.brainDir, {
              recursive: true,
              force: true,
            });
            return { code: null, timedOut: true, stderr: "" };
          }
          if (id === idTimeoutPresent) {
            return { code: null, timedOut: true, stderr: "" };
          }
          return { code: 0, timedOut: false, stderr: "" };
        },
      });

      try {
        await assert.rejects(() => driver.deleteSession(idCase.toLowerCase()), {
          code: "session_not_found",
        });

        lockState = "unknown";
        await assert.rejects(() => driver.deleteSession(idLocked), {
          code: "session_busy",
        });

        lockState = "locked";
        await assert.rejects(() => driver.deleteSession(idLocked), {
          code: "session_busy",
        });

        lockState = "unlocked";
        // Timed out, exited, and artifacts already absent -> reconciles to success.
        await driver.deleteSession(idTimeoutAbsent);

        // Timed out, artifacts still present -> endpoint_outcome_unknown.
        await assert.rejects(() => driver.deleteSession(idTimeoutPresent), {
          code: "endpoint_outcome_unknown",
        });
      } finally {
        driver.dispose();
      }
    });

    test("requires fresh unlocked lock before cleaning fork marker on timeout and nonzero exit", async () => {
      const fakeHome = path.join(tmpDir, "user-home-relocked-cleanup");
      const agyHome = path.join(fakeHome, ".gemini", "antigravity-cli");

      const idTimeoutRelocked = "agy-timeout-relocked";
      const seededTimeout = await seedAgySession(agyHome, idTimeoutRelocked, {
        forkMarkerOnly: true,
        withConversation: false,
      });

      const idNonZeroRelocked = "agy-nonzero-relocked";
      const seededNonZero = await seedAgySession(agyHome, idNonZeroRelocked, {
        forkMarkerOnly: true,
        withConversation: false,
      });

      const lockCallsById = new Map<string, number>();
      const driver = new AgyDriver({
        getHomeDir: () => fakeHome,
        getAgyHome: () => agyHome,
        checkCliAvailable: async () => true,
        probePresenceLockForDelete: async (id) => {
          const n = (lockCallsById.get(id) ?? 0) + 1;
          lockCallsById.set(id, n);
          // Unlocked before and after runtime release, then locked once clean finishes.
          return n >= 3 ? "locked" : "unlocked";
        },
        runDeleteCommand: async (id) => {
          if (id === idTimeoutRelocked) {
            return { code: null, timedOut: true, stderr: "" };
          }
          return {
            code: 1,
            timedOut: false,
            stderr: `Error: conversation "${id}" not found\n`,
          };
        },
      });

      try {
        // Timeout path: lock acquired after timeout -> must NOT delete fork marker or report success.
        await assert.rejects(() => driver.deleteSession(idTimeoutRelocked), {
          code: "endpoint_outcome_unknown",
        });
        assert.strictEqual(
          await exists(path.join(seededTimeout.brainDir, ".podium-fork.json")),
          true,
        );

        // Nonzero-exit path: lock acquired after exit -> must fail with session_busy and keep fork marker intact.
        await assert.rejects(() => driver.deleteSession(idNonZeroRelocked), {
          code: "session_busy",
        });
        assert.strictEqual(
          await exists(path.join(seededNonZero.brainDir, ".podium-fork.json")),
          true,
        );
      } finally {
        driver.dispose();
      }
    });

    test("fails closed when agy conversations list returns malformed or mixed rows or pre-teardown readdir fails", async () => {
      const fakeHome = path.join(tmpDir, "user-home-malformed-list");
      const agyHome = path.join(fakeHome, ".gemini", "antigravity-cli");
      const nativeId = "agy-malformed-1";
      await seedAgySession(agyHome, nativeId);
      const presenceDir = path.join(agyHome, "presence");
      await fsPromises.mkdir(presenceDir, { recursive: true });
      await fsPromises.writeFile(
        path.join(presenceDir, `${nativeId}.lock`),
        "",
      );

      let stdoutPayload = "unexpected warning banner without table rows\n";
      const driver = new AgyDriver({
        getHomeDir: () => fakeHome,
        getAgyHome: () => agyHome,
        platform: "win32",
        checkCliAvailable: async () => true,
        execFileFn: async () => ({
          code: 0,
          stdout: stdoutPayload,
          stderr: "",
        }),
      });

      try {
        await assert.rejects(() => driver.deleteSession(nativeId), {
          code: "session_busy",
        });

        // Empty stdout, truncated declared count, header-only, or unknown status must fail closed.
        for (const payload of [
          "",
          "ID SIZE STATUS\nnot-a-valid-row-format\n",
          "id lookup failed\n",
          "1 conversation failed\n",
          "Saved conversations: 1 (total 1.0 MB)\nID SIZE MODIFIED STATUS TITLE\n",
          "Saved conversations: 2 (total 1.0 MB)\nSaved conversations: 0 (total 0 B)\n",
          "No conversations found.\nSaved conversations: 1 (total 1.0 MB)\nID SIZE MODIFIED STATUS TITLE\n47921efc-7e0e-47b2-8bbd-138799c292dd  1.0 MB  2026-12-26 10:00  idle  Contradictory\n",
          "ID SIZE MODIFIED STATUS TITLE\n",
          "Saved conversations: 1 (total 1.0 MB)\nID SIZE MODIFIED STATUS TITLE\n47921efc-7e0e-47b2-8bbd-138799c292dd  1.0 MB  2026-12-26 10:00  running  Active with unknown token\n",
        ]) {
          stdoutPayload = payload;
          await assert.rejects(() => driver.deleteSession(nativeId), {
            code: "session_busy",
          });
        }
      } finally {
        driver.dispose();
      }

      if (process.platform === "win32" || process.getuid?.() === 0) {
        return;
      }

      const driverEio = new AgyDriver({
        getHomeDir: () => fakeHome,
        getAgyHome: () => agyHome,
        checkCliAvailable: async () => true,
        probePresenceLockForDelete: async () => "unlocked",
      });
      const brainDir = path.join(agyHome, "brain");
      await fsPromises.chmod(brainDir, 0o000);

      try {
        let caught: unknown;
        try {
          await driverEio.deleteSession(nativeId);
        } catch (err) {
          caught = err;
        }
        assert.ok(caught instanceof AgentControlError);
        assert.strictEqual(caught.code, "session_busy");
        assert.strictEqual(caught.runtimeReleased, undefined);
      } finally {
        await fsPromises.chmod(brainDir, 0o755).catch(() => undefined);
        driverEio.dispose();
      }
    });

    test("prevents stale in-flight ensureTail lookup from repopulating activeTails or restoring a deleted session", async () => {
      const fakeHome = path.join(tmpDir, "user-home-stale-tail");
      const agyHome = path.join(fakeHome, ".gemini", "antigravity-cli");
      const nativeId = "agy-stale-tail-1";
      const seeded = await seedAgySession(agyHome, nativeId, {
        withConversation: true,
      });
      await fsPromises.writeFile(
        path.join(agyHome, "history.jsonl"),
        `${JSON.stringify({
          sessionId: nativeId,
          display: "Surviving History Entry",
          workspace: projectDir,
          timestamp: Date.now(),
        })}\n`,
      );

      const driver = new AgyDriver({
        getHomeDir: () => fakeHome,
        getAgyHome: () => agyHome,
        checkCliAvailable: async () => true,
        probePresenceLockForDelete: async () => "unlocked",
        runDeleteCommand: async () => {
          await fsPromises.rm(seeded.convFile, { force: true });
          await fsPromises.rm(seeded.brainDir, {
            recursive: true,
            force: true,
          });
          return { code: 0, timedOut: false, stderr: "" };
        },
      });

      const internals = driver as unknown as {
        watching: boolean;
        onSessionCb?: (delta: { type: string; sessionId: string }) => void;
        activeTails: Map<string, unknown>;
        resolveTranscript: (nativeId: string) => Promise<unknown>;
        ensureTail: (nativeId: string) => Promise<unknown>;
        emitSessionUpdate: (nativeId: string) => Promise<void>;
      };
      const emittedDeltas: Array<{ type: string; sessionId: string }> = [];
      internals.watching = true;
      internals.onSessionCb = (d) => emittedDeltas.push(d);

      const origResolve = internals.resolveTranscript.bind(driver);
      let entered!: () => void;
      let release!: () => void;
      const enteredPromise = new Promise<void>((r) => {
        entered = r;
      });
      const gate = new Promise<void>((r) => {
        release = r;
      });
      let intercepted = false;
      internals.resolveTranscript = async (id: string) => {
        const res = await origResolve(id);
        if (id === nativeId && !intercepted) {
          intercepted = true;
          entered();
          await gate;
        }
        return res;
      };

      try {
        const staleAttach = internals.ensureTail(nativeId);
        await enteredPromise;

        await driver.deleteSession(nativeId);

        release();
        const returnedTail = await staleAttach;
        assert.strictEqual(returnedTail, undefined);
        assert.strictEqual(internals.activeTails.has(nativeId), false);

        // Even with a surviving history.jsonl entry, a follow-up update must not
        // resurrect the deleted row.
        await internals.emitSessionUpdate(nativeId);
        assert.strictEqual(
          emittedDeltas.some(
            (d) =>
              d.type === "session_upsert" && d.sessionId === `agy:${nativeId}`,
          ),
          false,
        );
      } finally {
        release();
        driver.dispose();
      }
    });
  });
});
