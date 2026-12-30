import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import {
  AcpClient,
  AcpRpcError,
  type AcpTransport,
} from "../../agents/drivers/acpClient";
import { AcpManagedSessionController } from "../../agents/drivers/acpManagedController";
import {
  CopilotDriver,
  parseCopilotWorkspaceYaml,
  updateCopilotWorkspaceYamlTitle,
} from "../../agents/drivers/copilotDriver";
import { captureDirectoryIdentity } from "../../agents/drivers/cwdValidation";
import { SessionQueueManager } from "../../agents/sessionQueue";
import { TurnJournal } from "../../agents/turnJournal";
import {
  AgentControlError,
  type SessionStreamEvent,
  type UnifiedEvent,
} from "../../agents/types";
import { PodiumQueueStore } from "../../server/utils/podiumQueueStore";

class ScriptedAcpTransport implements AcpTransport {
  readonly pid?: number;
  readonly usesWindowsCmdWrapper?: boolean;
  readonly sent: Array<Record<string, unknown>> = [];
  closed = false;

  private lineHandler?: (line: string) => void;
  private closeHandler?: (reason?: string) => void;
  private readonly onCloseCall?: (transport: ScriptedAcpTransport) => void;
  private readonly customWaitForExit?: () => Promise<void>;
  pendingPromptId?: number;
  private readonly onSend?: (
    msg: Record<string, unknown>,
    transport: ScriptedAcpTransport,
  ) => boolean;

  constructor(
    options: {
      pid?: number;
      usesWindowsCmdWrapper?: boolean;
      onSend?: (
        msg: Record<string, unknown>,
        transport: ScriptedAcpTransport,
      ) => boolean;
      onCloseCall?: (transport: ScriptedAcpTransport) => void;
      waitForExit?: () => Promise<void>;
    } = {},
  ) {
    this.pid = options.pid;
    this.usesWindowsCmdWrapper = options.usesWindowsCmdWrapper;
    this.onSend = options.onSend;
    this.onCloseCall = options.onCloseCall;
    this.customWaitForExit = options.waitForExit;
  }

  send(line: string): void {
    if (this.closed) {
      throw new Error("transport closed");
    }
    const msg = JSON.parse(line) as Record<string, unknown>;
    this.sent.push(msg);

    if (this.onSend?.(msg, this)) {
      return;
    }

    const id = msg.id as number | undefined;
    const method = msg.method as string | undefined;
    if (method === "initialize" && id !== undefined) {
      queueMicrotask(() => {
        if (!this.closed) {
          this.emit({
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true },
            },
          });
        }
      });
    } else if (method === "session/load" && id !== undefined) {
      queueMicrotask(() => {
        if (!this.closed) {
          this.emit({ jsonrpc: "2.0", id, result: {} });
        }
      });
    } else if (method === "session/prompt" && id !== undefined) {
      this.pendingPromptId = id;
    } else if (method === "session/close" && id !== undefined) {
      queueMicrotask(() => {
        if (!this.closed) {
          this.emit({ jsonrpc: "2.0", id, result: {} });
        }
      });
    }
  }

  close(): void {
    this.closed = true;
    this.onCloseCall?.(this);
  }

  finishClose(reason = "child exited"): void {
    this.closed = true;
    this.closeHandler?.(reason);
  }

  waitForExit(): Promise<void> {
    if (this.customWaitForExit) {
      return this.customWaitForExit();
    }
    return Promise.resolve();
  }

  rejectPrompt(code: number, message: string): void {
    if (this.pendingPromptId === undefined) {
      return;
    }
    const id = this.pendingPromptId;
    this.pendingPromptId = undefined;
    this.emit({
      jsonrpc: "2.0",
      id,
      error: { code, message },
    });
  }

  onLine(handler: (line: string) => void): void {
    this.lineHandler = handler;
  }

  onClose(handler: (reason?: string) => void): void {
    this.closeHandler = handler;
  }

  emit(obj: Record<string, unknown>): void {
    this.lineHandler?.(JSON.stringify(obj));
  }

  resolvePrompt(stopReason = "end_turn"): void {
    if (this.pendingPromptId === undefined) {
      return;
    }
    const id = this.pendingPromptId;
    this.pendingPromptId = undefined;
    this.emit({
      jsonrpc: "2.0",
      id,
      result: { stopReason },
    });
  }

  simulateCrash(reason = "child exited"): void {
    this.closed = true;
    this.closeHandler?.(reason);
  }
}

async function seedCopilotSession(
  copilotHome: string,
  sessionId: string,
  cwd: string,
): Promise<string> {
  const dir = path.join(copilotHome, "session-state", sessionId);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "workspace.yaml"),
    `id: ${sessionId}\ncwd: ${cwd}\nname: Managed Copilot Test\n`,
    "utf8",
  );
  await fs.writeFile(
    path.join(dir, "events.jsonl"),
    [
      JSON.stringify({
        type: "session.start",
        id: "s0",
        timestamp: "2026-12-10T04:00:00.000Z",
        data: { context: { cwd } },
      }),
      JSON.stringify({
        type: "user.message",
        id: "u1",
        timestamp: "2026-12-10T04:00:01.000Z",
        data: { content: "Initial Copilot prompt" },
      }),
    ].join("\n") + "\n",
    "utf8",
  );
  return dir;
}

suite("CopilotDriver Managed ACP Control Test Suite", () => {
  let tmpDir: string;
  let workspaceDir: string;

  setup(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-copilot-ctrl-"));
    workspaceDir = path.join(tmpDir, "workspace");
    await fs.mkdir(workspaceDir, { recursive: true });
  });

  teardown(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test("Copilot cannot match an unread identical prompt after a failed refresh", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const file = path.join(
      await seedCopilotSession(tmpDir, id, workspaceDir),
      "events.jsonl",
    );
    const transport = new ScriptedAcpTransport({ pid: 5500 });
    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      createTransport: () => transport,
    });
    const append = (interactionId: string) =>
      fs.appendFile(
        file,
        JSON.stringify({
          type: "user.message",
          id: interactionId,
          data: { messageId: interactionId, interactionId, content: "same" },
        }) + "\n",
      );
    try {
      await driver.getEvents(id);
      const reader = driver["activeTails"].get(id)!.tailer;
      const read = reader.readNewLines.bind(reader);
      let failed = false;
      reader.readNewLines = async () => {
        if (!driver["managed"].hasRuntime(id) || failed) {
          return read();
        }
        failed = true;
        await append("A");
        throw new Error("EIO");
      };
      assert.equal(
        (await driver.sendMessage(id, { text: "same" })).action,
        "started",
      );
      assert.ok(failed);
      assert.equal(driver["managed"].getTurnJournal(id), undefined);
      transport.resolvePrompt();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.ok(
        (await driver.getEvents(id)).some(
          (e) => e.type === "user_message" && e.id === "A",
        ),
      );
      await driver.sendMessage(id, { text: "same" });
      assert.ok(driver["managed"].getTurnJournal(id));
      await append("B");
      transport.resolvePrompt("cancelled");
      await new Promise<void>((resolve) => setImmediate(resolve));
      await driver.getEvents(id);
      const before = driver.getTurnJournal(id)?.snapshot();
      await append("C");
      await driver.getEvents(id);
      assert.deepStrictEqual(
        [before, driver.getTurnJournal(id)?.snapshot()],
        [[], []],
      );
    } finally {
      driver.dispose();
    }
  });
  test("rebuilds a managed Copilot transcript under a new generation after disconnect", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const dir = await seedCopilotSession(tmpDir, id, workspaceDir);
    const file = path.join(dir, "events.jsonl");
    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      createTransport: () => new ScriptedAcpTransport({ pid: 5500 }),
    });
    try {
      const cursor = (await driver.getEvents(id)).at(-1)!.seq;
      await driver.sendMessage(id, { text: "work" });
      const previous = driver.getTurnJournal(id)!;
      assert.equal(driver["managed"].getTurnJournal(id), previous);
      const retiring = driver["activeTails"].get(id)!;
      await retiring.polling;
      let finishRead!: () => void;
      const blocked = new Promise<void>((resolve) => {
        finishRead = resolve;
      });
      retiring.tailer.readNewLines = async () => {
        await blocked;
        return { lines: [], truncated: true, mtimeMs: 1, size: 0 };
      };
      const pending = driver["pollTail"](retiring, true);
      driver.stopWatching();
      const replacement = Array.from({ length: cursor + 2 }, (_, i) => ({
        type: "user.message",
        id: "new-" + i,
        data: { content: "New prompt " + i },
      }));
      await fs.writeFile(
        file + ".new",
        replacement.map((x) => JSON.stringify(x)).join("\n") + "\n",
      );
      await fs.rename(file + ".new", file);
      const resumed = await driver.getEvents(id, cursor);
      assert.equal(resumed.length, 2);
      const current = driver.getTurnJournal(id)!;
      assert.notEqual(current.generation, previous.generation);
      finishRead();
      await pending;
      assert.equal(driver["managed"].getTurnJournal(id), current);
    } finally {
      driver.dispose();
    }
  });

  test("Copilot pre-send refresh reads past an earlier watcher's snapshot", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    await seedCopilotSession(tmpDir, id, workspaceDir);
    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
    });
    try {
      await driver.getEvents(id);
      const tail = driver["activeTails"].get(id)!;
      const read = tail.tailer.readNewLines.bind(tail.tailer);
      let sampled!: () => void, release!: () => void;
      const snapshot = new Promise<void>((resolve) => {
        sampled = resolve;
      });
      const resume = new Promise<void>((resolve) => {
        release = resolve;
      });
      tail.tailer.readNewLines = async () => {
        tail.tailer.readNewLines = read;
        const stale = await read();
        sampled();
        await resume;
        return stale;
      };
      const watcher = driver["pollTail"](tail, false);
      await snapshot;
      await fs.appendFile(
        tail.eventsPath,
        JSON.stringify({
          id: "old",
          type: "user.message",
          data: { content: "same" },
        }) + "\n",
      );
      const refresh = driver["pollSessionTail"](id, true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      release();
      await Promise.all([watcher, refresh]);
      const last = tail.events.at(-1);
      assert.ok(last?.type === "user_message" && last.text === "same");
    } finally {
      driver.dispose();
    }
  });

  test("a failed pre-send refresh skips only this dispatch's journal", async () => {
    const transport = new ScriptedAcpTransport();
    let unavailable = false;
    const journal = new TurnJournal(() => {});
    const events: UnifiedEvent[] = [];
    const controller = new AcpManagedSessionController({
      agentId: "copilot",
      displayName: "Copilot",
      busyLockReason: "busy",
      createClient: (_id, _cwd, callbacks) =>
        new AcpClient({ label: "test", transport, ...callbacks }),
      assertNotExternallyLocked: async () => {},
      onSessionChanged: async () => {},
      onStreamEvent: () => {},
      onPollDisk: async () => {
        if (unavailable) {
          throw new Error("EACCES");
        }
        return true;
      },
      beginTurn: (_id, text, verified) =>
        journal.begin(events, text, { verified }),
    });
    try {
      for (const text of ["first", "during error", "recovered"]) {
        unavailable = text === "during error";
        const result = await controller.sendMessage("demo", workspaceDir, {
          text,
        });
        assert.equal(result.action, "started");
        assert.equal(!!controller.getTurnJournal("demo"), !unavailable);
        events.push({
          type: "user_message",
          id: text,
          seq: events.length + 1,
          ts: new Date().toISOString(),
          text,
          turnId: "copilot-interaction:" + text,
        });
        transport.resolvePrompt("cancelled");
        await new Promise<void>((resolve) => setImmediate(resolve));
        journal.reconcile("copilot", events, false);
      }
      assert.deepStrictEqual(
        journal.snapshot().map((o) => o.opener.id),
        ["first", "recovered"],
      );
      assert.equal(
        transport.sent.filter((m) => m.method === "session/prompt").length,
        3,
      );
    } finally {
      controller.dispose();
    }
  });

  test("lazy spawn, non-blocking sendMessage, single-turn 409, steer 400, permissions (accept/accept_session/decline/cancel), unified interruptTurn, and idle release", async () => {
    const sessId = "11111111-1111-4111-8111-111111111111";
    await seedCopilotSession(tmpDir, sessId, workspaceDir);

    const transports: ScriptedAcpTransport[] = [];
    const streamEvents: SessionStreamEvent[] = [];
    let pendingChangeCount = 0;

    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      idleTimeoutMs: 60,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      createTransport: () => {
        const t = new ScriptedAcpTransport({ pid: 5500 });
        transports.push(t);
        return t;
      },
    });
    driver.setOnPendingInteractionsChanged(() => {
      pendingChangeCount++;
    });
    driver.startWatching(
      () => {},
      (_nativeId, ev) => streamEvents.push(ev),
    );

    try {
      // Viewing never spawns ACP child.
      const before = await driver.getSession(sessId);
      assert.strictEqual(before?.controlMode, "discovered");
      assert.strictEqual(before?.capabilities.sendMessage, true);
      assert.strictEqual(before?.capabilities.interruptTurn, false);
      assert.strictEqual(transports.length, 0);

      // Steer mode rejected with 400 unsupported.
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Steer me", mode: "steer" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );

      // Non-blocking sendMessage returns `{ action: "started" }` while prompt is still running.
      const res = await driver.sendMessage(sessId, { text: "Run pwd" });
      assert.strictEqual(res.action, "started");
      assert.strictEqual(transports.length, 1);

      const t = transports[0];
      const running = await driver.getSession(sessId);
      assert.strictEqual(running?.controlMode, "managed");
      assert.strictEqual(running?.status, "running");
      assert.strictEqual(running?.capabilities.interruptTurn, true);

      // Second send while turn in flight throws 409 turn_in_progress.
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Concurrent" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "turn_in_progress",
      );

      // Permission request with allow_once, allow_always, reject_once (numeric rpcId = 0).
      t.emit({
        jsonrpc: "2.0",
        id: 0,
        method: "session/request_permission",
        params: {
          sessionId: sessId,
          toolCall: {
            toolCallId: "tc-1",
            kind: "execute",
            title: "Run shell command",
            rawInput: { command: "pwd", cwd: workspaceDir },
          },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            {
              optionId: "allow_always",
              name: "Allow pwd for session",
              kind: "allow_always",
            },
            { optionId: "reject_once", name: "Reject", kind: "reject_once" },
          ],
        },
      });

      const pending = driver.getPendingInteractions(sessId);
      assert.strictEqual(pending.length, 1);
      assert.strictEqual(pending[0].kind, "command_approval");
      assert.deepStrictEqual(pending[0].actions, [
        "accept",
        "accept_session",
        "decline",
        "cancel",
      ]);
      assert.strictEqual(
        pending[0].sessionScopeSummary,
        "Allow pwd for session",
      );
      assert.strictEqual(
        (await driver.getSession(sessId))?.status,
        "waiting_approval",
      );
      assert.ok(pendingChangeCount >= 1);

      // Rejecting user_input reply on ACP approval throws 400 unsupported.
      await assert.rejects(
        driver.respondInteraction(sessId, pending[0].requestId, {
          kind: "user_input",
          answers: {},
        }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );

      // Accept session maps to allow_always optionId.
      await driver.respondInteraction(sessId, pending[0].requestId, {
        kind: "approval",
        decision: "accept_session",
      });
      assert.strictEqual(driver.getPendingInteractions(sessId).length, 0);
      assert.ok(
        t.sent.some(
          (m) =>
            m.id === 0 &&
            (
              (m.result as Record<string, unknown>)?.outcome as Record<
                string,
                unknown
              >
            )?.optionId === "allow_always",
        ),
      );

      // Emit a permission request offering only allow_once and reject_always (no reject_once):
      // Decline must NOT be offered because Decline is documented to deny just the request.
      t.emit({
        jsonrpc: "2.0",
        id: 99,
        method: "session/request_permission",
        params: {
          sessionId: sessId,
          toolCall: {
            toolCallId: "tc-reject-always",
            kind: "execute",
            title: "Run shell command",
            rawInput: { command: "rm -rf /tmp/demo", cwd: workspaceDir },
          },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            {
              optionId: "reject_always",
              name: "Reject always",
              kind: "reject_always",
            },
          ],
        },
      });
      const rejectAlwaysPending = driver.getPendingInteractions(sessId);
      assert.strictEqual(rejectAlwaysPending.length, 1);
      assert.deepStrictEqual(rejectAlwaysPending[0].actions, [
        "accept",
        "cancel",
      ]);
      // Direct API decline without reject_once must reject as unsupported and keep request pending.
      await assert.rejects(
        driver.respondInteraction(sessId, rejectAlwaysPending[0].requestId, {
          kind: "approval",
          decision: "decline",
        }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      assert.strictEqual(driver.getPendingInteractions(sessId).length, 1);
      await driver.respondInteraction(
        sessId,
        rejectAlwaysPending[0].requestId,
        {
          kind: "approval",
          decision: "cancel",
        },
      );
      assert.strictEqual(driver.getPendingInteractions(sessId).length, 0);

      // Emit a second permission request and interruptTurn while waiting_approval.
      t.emit({
        jsonrpc: "2.0",
        id: 1,
        method: "session/request_permission",
        params: {
          sessionId: sessId,
          toolCall: {
            toolCallId: "tc-2",
            kind: "edit",
            title: "Edit README.md",
          },
          options: [
            { optionId: "allow_once", name: "Allow", kind: "allow_once" },
            { optionId: "reject_once", name: "Deny", kind: "reject_once" },
          ],
        },
      });
      const pending2 = driver.getPendingInteractions(sessId);
      assert.strictEqual(pending2.length, 1);
      assert.strictEqual(pending2[0].kind, "file_change_approval");
      assert.deepStrictEqual(pending2[0].actions, [
        "accept",
        "decline",
        "cancel",
      ]);

      await driver.interruptTurn(sessId);
      assert.strictEqual(driver.getPendingInteractions(sessId).length, 0);
      assert.ok(
        t.sent.some(
          (m) =>
            m.id === 1 &&
            (
              (m.result as Record<string, unknown>)?.outcome as Record<
                string,
                unknown
              >
            )?.outcome === "cancelled",
        ),
      );
      assert.ok(t.sent.some((m) => m.method === "session/cancel"));

      // Resolve prompt -> status becomes idle and idle timer closes runtime after 60ms.
      t.resolvePrompt("cancelled");
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual((await driver.getSession(sessId))?.status, "idle");

      await new Promise((r) => setTimeout(r, 100));
      assert.strictEqual(t.closed, true);
      assert.ok(t.sent.some((m) => m.method === "session/close"));
      assert.strictEqual(
        (await driver.getSession(sessId))?.controlMode,
        "discovered",
      );
      assert.ok(streamEvents.some((e) => e.kind === "interaction_resolved"));
    } finally {
      driver.dispose();
    }
  });

  test("enforces external PID lock on cold send and idle runtime reuse, maps -32002 to 409 session_busy, and expires pending prompts on crash", async () => {
    const sessId = "22222222-2222-4222-8222-222222222222";
    const sessDir = await seedCopilotSession(tmpDir, sessId, workspaceDir);
    const alivePids = new Set<number>([7777]);
    const transports: ScriptedAcpTransport[] = [];
    let failLoadWithNotFound = false;

    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      idleTimeoutMs: 60_000,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => alivePids.has(pid),
      createTransport: () => {
        const t = new ScriptedAcpTransport({
          pid: 6600,
          onSend(msg, self) {
            if (failLoadWithNotFound && msg.method === "session/load") {
              queueMicrotask(() => {
                self.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  error: { code: -32002, message: "Session not found" },
                });
              });
              return true;
            }
            return false;
          },
        });
        transports.push(t);
        return t;
      },
    });

    try {
      // External PID lock present before cold spawn -> 409 session_busy without spawning.
      await fs.writeFile(path.join(sessDir, "inuse.7777.lock"), "", "utf8");
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Blocked" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
      assert.strictEqual(transports.length, 0);

      // Release external PID lock; simulate -32002 race on session/load -> 409 session_busy.
      alivePids.clear();
      failLoadWithNotFound = true;
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Race busy" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );

      // Normal send succeeds and finishes, leaving an idle managed runtime.
      failLoadWithNotFound = false;
      await driver.sendMessage(sessId, { text: "Turn 1" });
      const activeTransport = transports[transports.length - 1];
      // Our own managed PID lock (6600) must NOT make the session appear externally busy!
      alivePids.add(6600);
      await fs.writeFile(path.join(sessDir, "inuse.6600.lock"), "", "utf8");
      assert.strictEqual(
        (await driver.getSession(sessId))?.lockState,
        "available",
      );

      activeTransport.resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 20));

      // Now an external PID (8888) acquires a lock while our managed child is idle.
      alivePids.add(8888);
      await fs.writeFile(path.join(sessDir, "inuse.8888.lock"), "", "utf8");
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Blocked on idle reuse" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
      assert.strictEqual(
        activeTransport.closed,
        true,
        "idle ACP child must close when external lock is detected",
      );

      // Release external lock, start a turn, open a permission, then crash child -> interaction expires.
      // Also clear the previous closed runtime's simulated pid (6600) so it doesn't look alive.
      alivePids.delete(8888);
      alivePids.delete(6600);
      await driver.sendMessage(sessId, { text: "Crash turn" });
      const crashTransport = transports[transports.length - 1];
      crashTransport.emit({
        jsonrpc: "2.0",
        id: 5,
        method: "session/request_permission",
        params: {
          sessionId: sessId,
          toolCall: { toolCallId: "tc-c", kind: "execute", title: "Run" },
          options: [
            { optionId: "allow_once", name: "Allow", kind: "allow_once" },
          ],
        },
      });
      assert.strictEqual(driver.getPendingInteractions(sessId).length, 1);

      const resolvedEvents: SessionStreamEvent[] = [];
      driver.startWatching(
        () => {},
        (_id, ev) => resolvedEvents.push(ev),
      );
      crashTransport.simulateCrash("SIGSEGV");
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(driver.getPendingInteractions(sessId).length, 0);
      assert.ok(
        resolvedEvents.some(
          (e) =>
            e.kind === "interaction_resolved" &&
            e.resolution.outcome === "expired",
        ),
      );
    } finally {
      driver.dispose();
    }
  });

  test("tracks Windows .cmd wrapper child PID created during session/load so AM never self-locks", async () => {
    const sessId = "33333333-3333-4333-8333-333333333333";
    const sessDir = await seedCopilotSession(tmpDir, sessId, workspaceDir);
    // Simulate a Windows .cmd wrapper (pid 4000) spawning real copilot (pid 4001)
    // that creates `inuse.4001.lock` during `session/load`.
    const alivePids = new Set<number>([4000, 4001]);
    let transportRef: ScriptedAcpTransport | undefined;

    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      idleTimeoutMs: 60_000,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => alivePids.has(pid),
      createTransport: () => {
        const t = new ScriptedAcpTransport({
          pid: 4000,
          usesWindowsCmdWrapper: true,
          onSend(msg, self) {
            if (msg.method === "session/load" && msg.id !== undefined) {
              void fs
                .writeFile(path.join(sessDir, "inuse.4001.lock"), "", "utf8")
                .then(() => {
                  self.emit({ jsonrpc: "2.0", id: msg.id, result: {} });
                });
              return true;
            }
            return false;
          },
        });
        transportRef = t;
        return t;
      },
    });

    try {
      await driver.sendMessage(sessId, { text: "First Windows turn" });
      transportRef!.resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 20));

      // Real child PID 4001 must be tracked as AM-owned, so follow-up succeeds!
      const snap = await driver.getSession(sessId);
      assert.strictEqual(snap?.lockState, "available");
      const res2 = await driver.sendMessage(sessId, {
        text: "Second Windows turn",
      });
      assert.strictEqual(res2.action, "started");
      transportRef!.resolvePrompt("end_turn");
    } finally {
      driver.dispose();
    }
  });

  test("renameSession atomically updates workspace.yaml name + user_named while preserving fields and enforcing lock/turn/symlink guards", async () => {
    const sessId = "44444444-4444-4444-8444-444444444444";
    const sessDir = await seedCopilotSession(tmpDir, sessId, workspaceDir);
    const yamlPath = path.join(sessDir, "workspace.yaml");
    await fs.writeFile(
      yamlPath,
      [
        `id: ${sessId}`,
        `cwd: ${workspaceDir}`,
        "name: Old Copilot Title",
        "client_name: copilot-cli",
        "created_at: 2026-12-10T01:00:00.000Z",
        "updated_at: 2026-12-10T01:05:00.000Z",
        "",
      ].join("\n"),
      "utf8",
    );

    const alivePids = new Set<number>();
    let transportRef: ScriptedAcpTransport | undefined;
    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => alivePids.has(pid),
      createTransport: () => {
        const t = new ScriptedAcpTransport({ pid: 5500 });
        transportRef = t;
        return t;
      },
    });

    try {
      const trickyTitle = 'Fix: bug #42 "quoted" & slash\\path';
      const updated = await driver.renameSession(sessId, trickyTitle);
      assert.strictEqual(updated.title, trickyTitle);
      assert.strictEqual(updated.capabilities.renameSession, true);

      const rawYaml = await fs.readFile(yamlPath, "utf8");
      assert.ok(rawYaml.includes("user_named: true"));
      assert.ok(rawYaml.includes("client_name: copilot-cli"));
      assert.ok(rawYaml.includes(`cwd: ${workspaceDir}`));
      assert.ok(!rawYaml.includes("Old Copilot Title"));

      // Re-reading via getSession / listSessions returns the exact unescaped title.
      assert.strictEqual((await driver.getSession(sessId))?.title, trickyTitle);

      // External PID lock -> 409 session_busy.
      alivePids.add(9292);
      const lockPath = path.join(sessDir, "inuse.9292.lock");
      await fs.writeFile(lockPath, "", "utf8");
      await assert.rejects(
        driver.renameSession(sessId, "Blocked by lock"),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
      alivePids.delete(9292);
      await fs.rm(lockPath, { force: true });

      // Running managed turn -> capabilities.renameSession is false and renameSession rejects with 409 turn_in_progress.
      await driver.sendMessage(sessId, { text: "Start turn" });
      const runningSnap = await driver.getSession(sessId);
      assert.strictEqual(runningSnap?.capabilities.renameSession, false);
      await assert.rejects(
        driver.renameSession(sessId, "Blocked by turn"),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "turn_in_progress",
      );
      // External lock appearing mid-turn keeps Stop (`interruptTurn`) enabled while hiding Rename.
      alivePids.add(9294);
      const runningExtLock = path.join(sessDir, "inuse.9294.lock");
      await fs.writeFile(runningExtLock, "", "utf8");
      const runningLockedSnap = await driver.getSession(sessId);
      assert.strictEqual(runningLockedSnap?.lockState, "busy");
      assert.strictEqual(runningLockedSnap?.capabilities.renameSession, false);
      assert.strictEqual(runningLockedSnap?.capabilities.interruptTurn, true);
      alivePids.delete(9294);
      await fs.rm(runningExtLock, { force: true });
      transportRef!.resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 20));

      // Idle managed session + live external PID lock -> lockState busy & renameSession false.
      alivePids.add(9293);
      const managedExtLock = path.join(sessDir, "inuse.9293.lock");
      await fs.writeFile(managedExtLock, "", "utf8");
      const managedLockedSnap = await driver.getSession(sessId);
      assert.strictEqual(managedLockedSnap?.lockState, "busy");
      assert.strictEqual(managedLockedSnap?.capabilities.renameSession, false);
      alivePids.delete(9293);
      await fs.rm(managedExtLock, { force: true });

      // Symlinked workspace.yaml is refused safely.
      if (process.platform !== "win32") {
        const target = path.join(tmpDir, "outside.yaml");
        await fs.writeFile(target, "name: outside\n", "utf8");
        await fs.rm(yamlPath);
        await fs.symlink(target, yamlPath);
        await assert.rejects(
          driver.renameSession(sessId, "Should not follow symlink"),
          (err: unknown) =>
            err instanceof AgentControlError && err.code === "unsupported",
        );
        assert.strictEqual(
          await fs.readFile(target, "utf8"),
          "name: outside\n",
        );
      }
    } finally {
      driver.dispose();
    }

    // CLI unavailable rejects renameSession with runtime_unavailable (matches capability).
    const noCliDriver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => false,
    });
    try {
      await assert.rejects(
        noCliDriver.renameSession(sessId, "No CLI"),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "runtime_unavailable",
      );
    } finally {
      noCliDriver.dispose();
    }
  });

  test("updateCopilotWorkspaceYamlTitle and parseCopilotWorkspaceYaml preserve nested keys, replace block scalars cleanly, and round-trip tricky YAML scalars & CRLF", () => {
    const complexYaml = [
      "id: sess-yaml-1",
      "cwd: /workspace/app",
      "name: |-",
      "  Line one of old title",
      "  Line two of old title",
      "metadata:",
      "  name: Nested Item Name",
      "  user_named: false",
      "client_name: copilot-cli",
      "",
    ].join("\r\n");

    const trickyTitles = [
      "- Draft item",
      "true",
      "123",
      "null",
      'Fix: #42 "quoted" \\ slash',
    ];
    for (const title of trickyTitles) {
      const updated = updateCopilotWorkspaceYamlTitle(
        complexYaml,
        title,
        "sess-yaml-1",
      );
      // Preserves CRLF line endings and nested indented keys verbatim.
      assert.ok(updated.includes("\r\n"));
      assert.ok(updated.includes("  name: Nested Item Name\r\n"));
      assert.ok(updated.includes("  user_named: false\r\n"));
      // Removes old block scalar continuation lines.
      assert.ok(!updated.includes("Line one of old title"));
      assert.ok(!updated.includes("Line two of old title"));
      // Top-level user_named set to true and title round-trips identically.
      assert.ok(updated.includes("\r\nuser_named: true\r\n"));
      const parsed = parseCopilotWorkspaceYaml(updated);
      assert.strictEqual(parsed.name, title);
      assert.strictEqual(parsed.cwd, "/workspace/app");
      assert.strictEqual(parsed.clientName, "copilot-cli");
    }

    // Missing workspace.yaml creates a valid minimal file.
    const created = updateCopilotWorkspaceYamlTitle("", "Fresh Title", "new-1");
    const parsedCreated = parseCopilotWorkspaceYaml(created);
    assert.strictEqual(parsedCreated.id, "new-1");
    assert.strictEqual(parsedCreated.name, "Fresh Title");
    assert.ok(created.includes("user_named: true\n"));

    // Multiline plain and multiline quoted scalars have their continuation lines stripped cleanly,
    // while blank separator lines after a block scalar remain intact.
    const multilinePlain = [
      "id: sess-yaml-2",
      "name: Old plain title",
      "  continuation line two",
      "  continuation line three",
      "client_name: copilot-cli",
      "",
    ].join("\n");
    const updatedPlain = updateCopilotWorkspaceYamlTitle(
      multilinePlain,
      "Single Line",
      "sess-yaml-2",
    );
    assert.ok(!updatedPlain.includes("continuation line"));
    assert.strictEqual(
      parseCopilotWorkspaceYaml(updatedPlain).name,
      "Single Line",
    );
    assert.strictEqual(
      parseCopilotWorkspaceYaml(updatedPlain).clientName,
      "copilot-cli",
    );

    const multilineQuoted = [
      "id: sess-yaml-3",
      'name: "Old quoted title',
      "",
      '  still quoted after blank"',
      "",
      "client_name: copilot-cli",
      "",
    ].join("\n");
    const updatedQuoted = updateCopilotWorkspaceYamlTitle(
      multilineQuoted,
      "Clean Quoted",
      "sess-yaml-3",
    );
    assert.ok(!updatedQuoted.includes("still quoted"));
    assert.ok(updatedQuoted.includes("\n\nclient_name: copilot-cli\n"));
    assert.strictEqual(
      parseCopilotWorkspaceYaml(updatedQuoted).name,
      "Clean Quoted",
    );

    const multilinePlainWithBlank = [
      "id: sess-yaml-4",
      "name: Plain paragraph one",
      "",
      "  plain paragraph two",
      "client_name: copilot-cli",
      "",
    ].join("\n");
    const updatedPlainBlank = updateCopilotWorkspaceYamlTitle(
      multilinePlainWithBlank,
      "Collapsed Plain",
      "sess-yaml-4",
    );
    assert.ok(!updatedPlainBlank.includes("plain paragraph two"));
    assert.strictEqual(
      parseCopilotWorkspaceYaml(updatedPlainBlank).name,
      "Collapsed Plain",
    );
    assert.strictEqual(
      parseCopilotWorkspaceYaml(updatedPlainBlank).clientName,
      "copilot-cli",
    );
  });

  test("extracts Copilot events.jsonl model/effort, probes ACP configOptions, replays cold overrides on load, and sends live session/set_config_option", async () => {
    const sessId = "55555555-5555-4555-8555-555555555555";
    const sessDir = await seedCopilotSession(tmpDir, sessId, workspaceDir);
    await fs.appendFile(
      path.join(sessDir, "events.jsonl"),
      `${JSON.stringify({
        type: "session.model_change",
        id: "mc1",
        timestamp: "2026-12-10T04:01:00.000Z",
        data: { newModel: "claude-sonnet-4.6", reasoningEffort: "high" },
      })}\n`,
      "utf8",
    );

    const sampleConfigOptions = [
      {
        id: "model",
        category: "model",
        currentValue: "claude-sonnet-4.6",
        options: [
          { value: "claude-sonnet-4.6", name: "Claude Sonnet 4.6" },
          { value: "gpt-5.4", name: "GPT-5.4" },
        ],
      },
      {
        id: "reasoning_effort",
        category: "thought_level",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
      {
        id: "allow_all",
        category: "permissions",
        currentValue: "off",
        options: [
          { value: "off", name: "Manual" },
          { value: "auto", name: "Assisted" },
          { value: "on", name: "Allow All" },
        ],
      },
    ];

    const transports: ScriptedAcpTransport[] = [];
    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      idleTimeoutMs: 60_000,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      createTransport: () => {
        const t = new ScriptedAcpTransport({
          pid: 5800,
          onSend(msg, self) {
            if (msg.method === "session/new" && msg.id !== undefined) {
              queueMicrotask(() => {
                self.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    sessionId: "ephemeral-probe-1",
                    configOptions: sampleConfigOptions,
                  },
                });
              });
              return true;
            }
            if (msg.method === "session/load" && msg.id !== undefined) {
              queueMicrotask(() => {
                self.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { configOptions: sampleConfigOptions },
                });
              });
              return true;
            }
            if (
              msg.method === "session/set_config_option" &&
              msg.id !== undefined
            ) {
              const p = msg.params as { configId?: string; value?: string };
              const next = sampleConfigOptions.map((item) =>
                item.id === p.configId
                  ? { ...item, currentValue: p.value }
                  : item,
              );
              queueMicrotask(() => {
                self.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { configOptions: next },
                });
              });
              return true;
            }
            return false;
          },
        });
        transports.push(t);
        return t;
      },
    });

    try {
      const snap = await driver.getSession(sessId);
      assert.deepStrictEqual(snap?.config, {
        model: "claude-sonnet-4.6",
        effort: "high",
      });

      // First getConfigOptions uses isolated `session/new` probe (never `session/load`) and closes cleanly.
      const agentOpts = await driver.getConfigOptions();
      assert.strictEqual(transports.length, 1);
      assert.strictEqual(transports[0].closed, true);
      assert.ok(transports[0].sent.some((m) => m.method === "session/new"));
      assert.ok(!transports[0].sent.some((m) => m.method === "session/load"));
      assert.deepStrictEqual(
        agentOpts.models.map((m) => m.value),
        ["claude-sonnet-4.6", "gpt-5.4"],
      );

      const opts = await driver.getConfigOptions(sessId);
      // Cached catalog reused without spawning a second probe transport.
      assert.strictEqual(transports.length, 1);
      assert.deepStrictEqual(
        opts.models.map((m) => m.value),
        ["claude-sonnet-4.6", "gpt-5.4"],
      );
      assert.strictEqual(
        opts.permissionModes.find((m) => m.value === "on")?.dangerous,
        true,
      );
      // Models/efforts must NEVER be tagged dangerous.
      assert.strictEqual(
        opts.models.some((m) => m.dangerous),
        false,
      );

      // Invalid permission mode rejected with 400 unsupported.
      await assert.rejects(
        driver.updateSessionConfig(sessId, { permissionMode: "yolo" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );

      // Cold update queues overrides, then replays via session/set_config_option during afterLoad.
      // Model-only selection clears stale effort from the previous model so the new model picks its default.
      const cold = await driver.updateSessionConfig(sessId, {
        model: "gpt-5.4",
        permissionMode: "on",
      });
      assert.deepStrictEqual(cold.config, {
        model: "gpt-5.4",
        permissionMode: "on",
      });

      await driver.sendMessage(sessId, { text: "Run with queued config" });
      assert.strictEqual(transports.length, 2);
      const liveT = transports[1];
      assert.ok(
        liveT.sent.some(
          (m) =>
            m.method === "session/set_config_option" &&
            (m.params as Record<string, unknown>)?.configId === "model" &&
            (m.params as Record<string, unknown>)?.value === "gpt-5.4",
        ),
      );
      assert.ok(
        liveT.sent.some(
          (m) =>
            m.method === "session/set_config_option" &&
            (m.params as Record<string, unknown>)?.configId === "allow_all" &&
            (m.params as Record<string, unknown>)?.value === "on",
        ),
      );

      // Mid-turn config change defers until the next turn instead of throwing 409.
      const runningSnap = await driver.getSession(sessId);
      assert.strictEqual(runningSnap?.capabilities.configureSession, true);
      const sentBeforeMidTurn = liveT.sent.length;
      const deferred = await driver.updateSessionConfig(sessId, {
        effort: "medium",
      });
      assert.strictEqual(deferred.config?.effort, "medium");
      assert.strictEqual(
        liveT.sent.length,
        sentBeforeMidTurn,
        "mid-turn Copilot config update must defer without sending RPC mid-turn",
      );

      // Finish turn -> live update sends session/set_config_option on open child.
      liveT.resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 20));
      const live = await driver.updateSessionConfig(sessId, { effort: "low" });
      assert.strictEqual(live.config?.effort, "low");
      assert.ok(
        liveT.sent.some(
          (m) =>
            m.method === "session/set_config_option" &&
            (m.params as Record<string, unknown>)?.configId ===
              "reasoning_effort" &&
            (m.params as Record<string, unknown>)?.value === "low",
        ),
      );
    } finally {
      driver.dispose();
    }
  });

  test("CopilotDriver aborts sendMessage when afterLoad config replay fails, isolates per-session current config, consumes overrides, and preserves partial live updates", async () => {
    const sessA = "56565656-5656-4565-8565-565656565651";
    const sessB = "56565656-5656-4565-8565-565656565652";
    const dirA = await seedCopilotSession(tmpDir, sessA, workspaceDir);
    await seedCopilotSession(tmpDir, sessB, workspaceDir);
    await fs.appendFile(
      path.join(dirA, "events.jsonl"),
      `${JSON.stringify({
        type: "session.model_change",
        id: "mca1",
        timestamp: "2026-12-10T04:01:00.000Z",
        data: { newModel: "claude-sonnet-4.6", reasoningEffort: "high" },
      })}\n`,
      "utf8",
    );

    const makeOptions = (perm = "off", model = "claude-sonnet-4.6") => [
      {
        id: "model",
        category: "model",
        currentValue: model,
        options: [
          { value: "claude-sonnet-4.6", name: "Claude Sonnet 4.6" },
          { value: "gpt-5.4", name: "GPT-5.4" },
        ],
      },
      {
        id: "reasoning_effort",
        category: "thought_level",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
      {
        id: "allow_all",
        category: "permissions",
        currentValue: perm,
        options: [
          { value: "off", name: "Manual" },
          { value: "auto", name: "Assisted" },
          { value: "on", name: "Allow All" },
        ],
      },
    ];

    let failConfigId: string | undefined = "allow_all";
    const transports: ScriptedAcpTransport[] = [];
    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      idleTimeoutMs: 30,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      createTransport: () => {
        const t = new ScriptedAcpTransport({
          pid: 5900 + transports.length,
          onSend(msg, self) {
            if (msg.method === "session/new" && msg.id !== undefined) {
              queueMicrotask(() => {
                self.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    sessionId: "probe-iso",
                    configOptions: makeOptions("off"),
                  },
                });
              });
              return true;
            }
            if (msg.method === "session/load" && msg.id !== undefined) {
              queueMicrotask(() => {
                self.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { configOptions: makeOptions("on", "gpt-5.4") },
                });
              });
              return true;
            }
            if (
              msg.method === "session/set_config_option" &&
              msg.id !== undefined
            ) {
              const p = msg.params as { configId?: string; value?: string };
              queueMicrotask(() => {
                if (failConfigId && p.configId === failConfigId) {
                  self.emit({
                    jsonrpc: "2.0",
                    id: msg.id,
                    error: { code: -32602, message: "config option rejected" },
                  });
                } else {
                  self.emit({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: {
                      configOptions: makeOptions(
                        p.configId === "allow_all" ? (p.value ?? "off") : "off",
                        p.configId === "model"
                          ? (p.value ?? "gpt-5.4")
                          : "gpt-5.4",
                      ),
                    },
                  });
                }
              });
              return true;
            }
            return false;
          },
        });
        transports.push(t);
        return t;
      },
    });

    try {
      // 1. Failed afterLoad replay aborts sendMessage BEFORE session/prompt and clears rejected override.
      await driver.updateSessionConfig(sessA, { permissionMode: "on" });
      await assert.rejects(
        driver.sendMessage(sessA, { text: "Must not run with wrong mode" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      assert.strictEqual(transports.length, 1);
      assert.strictEqual(
        transports[0].sent.some((m) => m.method === "session/prompt"),
        false,
        "session/prompt must NEVER be sent if queued config replay failed",
      );
      assert.strictEqual(transports[0].closed, true);
      assert.strictEqual(
        (await driver.getSession(sessA))?.config?.permissionMode,
        undefined,
        "rejected queued override must be cleared after failed replay",
      );

      // 2. Load sessA cleanly -> sessA's `allow_all=on` must NEVER leak into unprobed sessB's `current`.
      failConfigId = undefined;
      await driver.sendMessage(sessA, { text: "Load A" });
      const liveA = transports[transports.length - 1];
      liveA.resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 10));

      const optsB = await driver.getConfigOptions(sessB);
      assert.strictEqual(optsB.current?.permissionMode, undefined);
      assert.strictEqual(optsB.current?.model, undefined);
      assert.deepStrictEqual(
        optsB.models.map((m) => m.value),
        ["claude-sonnet-4.6", "gpt-5.4"],
      );

      // 3. Partial live failure preserves acknowledged field (`model`) while rejecting second field (`allow_all`),
      //    and a concurrent sendMessage awaiting a failing config change MUST abort rather than run under stale mode!
      failConfigId = "allow_all";
      const failingConfigUpdate = driver.updateSessionConfig(sessA, {
        model: "claude-sonnet-4.6",
        permissionMode: "off",
      });
      const concurrentSend = driver.sendMessage(sessA, {
        text: "Must abort when permission downgrade fails",
      });
      await assert.rejects(
        failingConfigUpdate,
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      await assert.rejects(
        concurrentSend,
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      assert.strictEqual(
        (await driver.getSession(sessA))?.config?.model,
        "claude-sonnet-4.6",
      );

      // Mixed-case effort normalizes to lowercase cleanly.
      failConfigId = undefined;
      const mixedEffort = await driver.updateSessionConfig(sessA, {
        effort: "High",
      });
      assert.strictEqual(mixedEffort.config?.effort, "high");

      // 4. After idle release, live-applied overrides are not re-persisted so external disk updates win.
      await new Promise((r) => setTimeout(r, 60));
      await fs.appendFile(
        path.join(dirA, "events.jsonl"),
        `${JSON.stringify({
          type: "session.model_change",
          id: "mca2",
          timestamp: "2026-12-10T04:05:00.000Z",
          data: { newModel: "gpt-5.4", reasoningEffort: "low" },
        })}\n`,
        "utf8",
      );
      const afterExternal = await driver.getSession(sessA);
      assert.strictEqual(afterExternal?.config?.model, "gpt-5.4");
      assert.strictEqual(afterExternal?.config?.effort, "low");
    } finally {
      driver.dispose();
    }
  });

  test("CopilotDriver emits onTurnFinished outcomes (completed/interrupted/failed) and distinguishes post-write uncertainDispatch from pre-write close", async () => {
    const sessId = "57575757-5757-4575-8575-575757575757";
    await seedCopilotSession(tmpDir, sessId, workspaceDir);

    const finished: Array<import("../../agents/types").TurnFinishedEvent> = [];
    let promptFailureMode: "none" | "write-error" | "pre-write-closed" = "none";
    const transports: ScriptedAcpTransport[] = [];

    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      idleTimeoutMs: 60_000,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      createTransport: () => {
        const t = new ScriptedAcpTransport({
          pid: 6100 + transports.length,
          onSend(msg) {
            if (msg.method === "session/prompt") {
              if (promptFailureMode === "write-error") {
                throw new Error("EPIPE during write");
              }
              if (promptFailureMode === "pre-write-closed") {
                t.simulateCrash("transport closed before write");
                throw new Error("transport closed");
              }
            }
            return false;
          },
        });
        transports.push(t);
        return t;
      },
    });
    driver.setOnTurnFinished((ev) => finished.push(ev));

    try {
      // 1. Clean end_turn -> completed.
      await driver.sendMessage(sessId, { text: "Turn 1" });
      assert.strictEqual(driver.hasActiveManagedTurn(sessId), true);
      const snap = await driver.getSession(sessId);
      assert.strictEqual(snap?.capabilities.queueMessage, true);
      transports[0].resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(driver.hasActiveManagedTurn(sessId), false);
      assert.strictEqual(finished.at(-1)?.outcome, "completed");

      // 2. Cancelled stopReason -> interrupted.
      await driver.sendMessage(sessId, { text: "Turn 2" });
      transports[0].resolvePrompt("cancelled");
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(finished.at(-1)?.outcome, "interrupted");

      // 3. Non-end_turn stopReason (max_tokens) -> failed.
      await driver.sendMessage(sessId, { text: "Turn 3" });
      transports[0].resolvePrompt("max_tokens");
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(finished.at(-1)?.outcome, "failed");

      // 4. Write error during session/prompt sets uncertainDispatch: true so Host queue
      //    pauses as deliveryUncertain instead of auto-retrying.
      promptFailureMode = "write-error";
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Turn 4 uncertain" }),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "runtime_unavailable" &&
          err.uncertainDispatch === true,
      );

      // 5. Definite pre-write closed client does NOT mark uncertainDispatch.
      promptFailureMode = "none";
      await driver.sendMessage(sessId, { text: "Warm new child" });
      const live2 = transports[transports.length - 1];
      live2.resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 20));
      live2.simulateCrash("exited before next write");
      await new Promise((r) => setTimeout(r, 15));
      // Next sendMessage spawns a fresh client cleanly instead of throwing uncertainDispatch.
      const res = await driver.sendMessage(sessId, {
        text: "Fresh after crash",
      });
      assert.strictEqual(res.action, "started");
      transports[transports.length - 1].resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 15));
    } finally {
      driver.dispose();
    }
  });

  test("handles Copilot ACP elicitation/create forms with waiting_question status, typed encoding, validation, cancel, and interruptTurn", async () => {
    const sessId = "58585858-5858-4585-8585-585858585858";
    await seedCopilotSession(tmpDir, sessId, workspaceDir);

    const transports: ScriptedAcpTransport[] = [];
    const streamEvents: SessionStreamEvent[] = [];
    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      idleTimeoutMs: 60_000,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      createTransport: () => {
        const t = new ScriptedAcpTransport({ pid: 6200 });
        transports.push(t);
        return t;
      },
    });
    driver.startWatching(
      () => {},
      (_nativeId, ev) => streamEvents.push(ev),
    );

    try {
      await driver.sendMessage(sessId, { text: "Ask a structured form" });
      const t = transports[0];

      // Initialize must advertise elicitation.form.
      const initReq = t.sent.find((m) => m.method === "initialize");
      assert.deepStrictEqual(
        (
          (initReq?.params as Record<string, unknown>)
            ?.clientCapabilities as Record<string, unknown>
        )?.elicitation,
        { form: {} },
      );

      // Emit a multi-field elicitation/create form (enum, array, boolean, integer, number, optional note).
      const eventsPath = path.join(
        tmpDir,
        "session-state",
        sessId,
        "events.jsonl",
      );
      await fs.appendFile(
        eventsPath,
        `${JSON.stringify({
          type: "assistant.turn_start",
          data: { turnId: "1" },
        })}\n${JSON.stringify({
          type: "tool.execution_start",
          data: {
            toolCallId: "call_live_form_1",
            toolName: "ask_user",
            arguments: {
              message: "Configure release",
              requestedSchema: {
                type: "object",
                properties: {
                  color: { type: "string", enum: ["blue", "green"] },
                },
              },
            },
            turnId: "1",
          },
        })}\n`,
        "utf8",
      );

      t.emit({
        jsonrpc: "2.0",
        id: 21,
        method: "elicitation/create",
        params: {
          sessionId: sessId,
          mode: "form",
          message: "Configure release",
          requestedSchema: {
            type: "object",
            properties: {
              color: {
                type: "string",
                title: "Color",
                oneOf: [
                  { const: "blue", title: "Sky Blue" },
                  { const: "green", title: "Forest Green" },
                ],
              },
              checks: {
                type: "array",
                title: "Checks",
                items: { type: "string", enum: ["lint", "test"] },
              },
              confirm: {
                type: "boolean",
                title: "Proceed?",
              },
              retries: {
                type: "integer",
                title: "Retries",
                description: "0-5",
              },
              timeoutSec: {
                type: "number",
                title: "Timeout",
              },
              maxErrors: {
                type: "integer",
                title: "Max errors",
              },
              constructor: {
                type: "string",
                title: "Note",
              },
            },
            required: [
              "color",
              "checks",
              "confirm",
              "retries",
              "timeoutSec",
              "maxErrors",
            ],
          },
        },
      });

      const pending = driver.getPendingInteractions(sessId);
      assert.strictEqual(pending.length, 1);
      assert.strictEqual(pending[0].kind, "user_input");
      assert.strictEqual(pending[0].title, "Configure release");
      assert.deepStrictEqual(pending[0].actions, ["cancel"]);
      assert.strictEqual(pending[0].questions?.length, 7);
      assert.deepStrictEqual(pending[0].questions?.[0].options, [
        { id: "blue", label: "Sky Blue" },
        { id: "green", label: "Forest Green" },
      ]);
      assert.strictEqual(pending[0].questions?.[1].multiSelect, true);
      assert.deepStrictEqual(pending[0].questions?.[2].options, [
        { id: "true", label: "Yes" },
        { id: "false", label: "No" },
      ]);
      assert.strictEqual(pending[0].questions?.[3].question, "Retries — 0-5");
      assert.strictEqual(pending[0].questions?.[3].optional, undefined);
      assert.strictEqual(pending[0].questions?.[6].optional, true);

      // Session snapshot reports waiting_question WITHOUT disk observedRequestId while managed.
      const pendingSnap = await driver.getSession(sessId);
      assert.strictEqual(pendingSnap?.status, "waiting_question");
      assert.strictEqual(pendingSnap?.observedRequestId, undefined);

      // Approval reply on a question is rejected as unsupported.
      await assert.rejects(
        driver.respondInteraction(sessId, pending[0].requestId, {
          kind: "approval",
          decision: "accept",
        }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );

      // Incomplete required answers and unknown keys are rejected and leave request pending.
      await assert.rejects(
        driver.respondInteraction(sessId, pending[0].requestId, {
          kind: "user_input",
          answers: { color: ["blue"] },
        }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      await assert.rejects(
        driver.respondInteraction(sessId, pending[0].requestId, {
          kind: "user_input",
          answers: {
            color: ["blue"],
            checks: ["lint"],
            confirm: ["true"],
            retries: ["3"],
            timeoutSec: ["1.5"],
            maxErrors: ["3.5"],
            extra: ["nope"],
          },
        }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      assert.strictEqual(driver.getPendingInteractions(sessId).length, 1);

      // Valid answers omit optional prototype-named field `constructor`, encode integer/number/boolean/array,
      // and keep non-integer float on an integer field as free text.
      await driver.respondInteraction(sessId, pending[0].requestId, {
        kind: "user_input",
        answers: {
          color: ["blue"],
          checks: ["lint", "test"],
          confirm: ["true"],
          retries: ["3"],
          timeoutSec: ["1.5"],
          maxErrors: ["3.5"],
        },
      });
      assert.strictEqual(driver.getPendingInteractions(sessId).length, 0);
      // Even before tool.execution_complete reaches disk, managed status stays running without observedRequestId.
      const afterReplySnap = await driver.getSession(sessId);
      assert.strictEqual(afterReplySnap?.status, "running");
      assert.strictEqual(afterReplySnap?.observedRequestId, undefined);
      assert.deepStrictEqual(
        t.sent.find((m) => m.id === 21),
        {
          jsonrpc: "2.0",
          id: 21,
          result: {
            action: "accept",
            content: {
              color: "blue",
              checks: ["lint", "test"],
              confirm: true,
              retries: 3,
              timeoutSec: 1.5,
              maxErrors: "3.5",
            },
          },
        },
      );
      assert.ok(
        streamEvents.some(
          (e) =>
            e.kind === "interaction_resolved" &&
            e.resolution.requestId === pending[0].requestId &&
            e.resolution.outcome === "answered",
        ),
      );

      // Unsupported schema or mismatched sessionId cancels automatically without surfacing a card.
      t.emit({
        jsonrpc: "2.0",
        id: 22,
        method: "elicitation/create",
        params: {
          sessionId: "wrong-session",
          mode: "form",
          message: "Ignore",
          requestedSchema: {
            type: "object",
            properties: { a: { type: "string" } },
          },
        },
      });
      t.emit({
        jsonrpc: "2.0",
        id: 23,
        method: "elicitation/create",
        params: {
          sessionId: sessId,
          mode: "form",
          message: "Unsupported",
          requestedSchema: {
            type: "object",
            properties: { nested: { type: "object" } },
          },
        },
      });
      assert.strictEqual(driver.getPendingInteractions(sessId).length, 0);
      assert.deepStrictEqual(
        t.sent.find((m) => m.id === 22),
        { jsonrpc: "2.0", id: 22, result: { action: "cancel" } },
      );
      assert.deepStrictEqual(
        t.sent.find((m) => m.id === 23),
        { jsonrpc: "2.0", id: 23, result: { action: "cancel" } },
      );

      // Form omitting `requestedSchema.required` treats all properties as optional per JSON Schema,
      // while still requiring at least one answered field.
      t.emit({
        jsonrpc: "2.0",
        id: 25,
        method: "elicitation/create",
        params: {
          sessionId: sessId,
          mode: "form",
          message: "Optional details",
          requestedSchema: {
            type: "object",
            properties: {
              color: { type: "string", title: "Color", enum: ["Blue", "Red"] },
              note: { type: "string", title: "Note" },
            },
          },
        },
      });
      const omittedReqPending = driver.getPendingInteractions(sessId);
      assert.strictEqual(omittedReqPending.length, 1);
      assert.strictEqual(omittedReqPending[0].questions?.[0].optional, true);
      assert.strictEqual(omittedReqPending[0].questions?.[1].optional, true);
      await assert.rejects(
        driver.respondInteraction(sessId, omittedReqPending[0].requestId, {
          kind: "user_input",
          answers: {},
        }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      await driver.respondInteraction(sessId, omittedReqPending[0].requestId, {
        kind: "user_input",
        answers: { color: ["Blue"] },
      });
      assert.deepStrictEqual(
        t.sent.find((m) => m.id === 25),
        {
          jsonrpc: "2.0",
          id: 25,
          result: {
            action: "accept",
            content: { color: "Blue" },
          },
        },
      );

      // Second form (single untitled field falls back to message; interruptTurn clears waiting_question immediately).
      t.emit({
        jsonrpc: "2.0",
        id: 24,
        method: "elicitation/create",
        params: {
          sessionId: sessId,
          mode: "form",
          message: "Pick one",
          requestedSchema: {
            type: "object",
            properties: {
              choice: { type: "string", enum: ["A", "B"] },
            },
          },
        },
      });
      const singlePending = driver.getPendingInteractions(sessId);
      assert.strictEqual(singlePending[0].questions?.[0].question, "Pick one");
      assert.strictEqual(
        (await driver.getSession(sessId))?.status,
        "waiting_question",
      );
      await driver.interruptTurn(sessId);
      assert.strictEqual(driver.getPendingInteractions(sessId).length, 0);
      assert.strictEqual(
        (await driver.getSession(sessId))?.status,
        "running",
        "interruptTurn must clear waiting_question before prompt cancellation settles",
      );
      assert.deepStrictEqual(
        t.sent.find((m) => m.id === 24),
        { jsonrpc: "2.0", id: 24, result: { action: "cancel" } },
      );
      assert.ok(t.sent.some((m) => m.method === "session/cancel"));

      t.resolvePrompt("cancelled");
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual((await driver.getSession(sessId))?.status, "idle");
    } finally {
      driver.dispose();
    }
  });

  test("defers mid-turn Copilot updateSessionConfig, flushes via beforePrompt on reused idle child, aborts on failure, and blocks during pending approval", async () => {
    const sessId = "77777777-7777-4777-8777-777777777779";
    await seedCopilotSession(tmpDir, sessId, workspaceDir);

    let rejectNextSetConfig = false;
    const currentConfig: Record<string, string> = {
      model: "claude-sonnet-4.6",
      reasoning_effort: "high",
      allow_all: "off",
    };
    const makeOpts = () => [
      {
        id: "model",
        category: "model",
        currentValue: currentConfig.model,
        options: [
          { value: "claude-sonnet-4.6", name: "Claude Sonnet 4.6" },
          { value: "gpt-5.4", name: "GPT-5.4" },
        ],
      },
      {
        id: "reasoning_effort",
        category: "thought_level",
        currentValue: currentConfig.reasoning_effort,
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
      {
        id: "allow_all",
        category: "mode",
        currentValue: currentConfig.allow_all,
        options: [
          { value: "off", name: "Manual" },
          { value: "on", name: "Allow All" },
        ],
      },
    ];

    const transports: ScriptedAcpTransport[] = [];
    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      idleTimeoutMs: 60_000,
      createTransport: () => {
        const t = new ScriptedAcpTransport({
          onSend: (msg) => {
            if (msg.method === "session/load") {
              queueMicrotask(() => {
                if (!t.closed) {
                  t.emit({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: { configOptions: makeOpts() },
                  });
                }
              });
              return true;
            }
            if (msg.method === "session/set_config_option") {
              const p = msg.params as { configId: string; value: string };
              if (rejectNextSetConfig) {
                rejectNextSetConfig = false;
                queueMicrotask(() => {
                  if (!t.closed) {
                    t.emit({
                      jsonrpc: "2.0",
                      id: msg.id,
                      error: {
                        code: -32602,
                        message: "Rejected config option",
                      },
                    });
                  }
                });
                return true;
              }
              currentConfig[p.configId] = p.value;
              queueMicrotask(() => {
                if (!t.closed) {
                  t.emit({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: { configOptions: makeOpts() },
                  });
                }
              });
              return true;
            }
            return false;
          },
        });
        transports.push(t);
        return t;
      },
    });

    try {
      await driver.sendMessage(sessId, { text: "Turn 1" });
      assert.strictEqual(transports.length, 1);
      const t = transports[0];
      const sentBefore = t.sent.length;

      // 1. Mid-turn config edits defer cleanly without sending RPCs during Turn 1.
      const deferred = await driver.updateSessionConfig(sessId, {
        model: "gpt-5.4",
        effort: "low",
        permissionMode: "on",
      });
      assert.deepStrictEqual(deferred.config, {
        model: "gpt-5.4",
        effort: "low",
        permissionMode: "on",
      });
      assert.strictEqual(t.sent.length, sentBefore);

      // 2. While awaiting approval, configureSession is false and PATCH rejects with 409.
      t.emit({
        jsonrpc: "2.0",
        id: 41,
        method: "session/request_permission",
        params: {
          sessionId: sessId,
          toolCall: { toolCallId: "tc-mt-1", title: "Run command" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        },
      });
      const waiting = await driver.getSession(sessId);
      assert.strictEqual(waiting?.status, "waiting_approval");
      assert.strictEqual(waiting?.capabilities.configureSession, false);
      await assert.rejects(
        driver.updateSessionConfig(sessId, { effort: "high" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "turn_in_progress",
      );
      await driver.respondInteraction(
        sessId,
        waiting!.pendingInteractions![0].requestId,
        { kind: "approval", decision: "accept" },
      );

      // 3. Finish Turn 1 -> reused idle child flushes deferred config before Turn 2 prompt.
      t.resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 20));
      const sentBeforeTurn2 = t.sent.length;
      await driver.sendMessage(sessId, { text: "Queued Turn 2" });
      assert.strictEqual(transports.length, 1, "must reuse idle Copilot child");
      const turn2Msgs = t.sent.slice(sentBeforeTurn2);
      const modelIdx = turn2Msgs.findIndex(
        (m) =>
          m.method === "session/set_config_option" &&
          (m.params as Record<string, unknown>)?.configId === "model" &&
          (m.params as Record<string, unknown>)?.value === "gpt-5.4",
      );
      const effortIdx = turn2Msgs.findIndex(
        (m) =>
          m.method === "session/set_config_option" &&
          (m.params as Record<string, unknown>)?.configId ===
            "reasoning_effort" &&
          (m.params as Record<string, unknown>)?.value === "low",
      );
      const permIdx = turn2Msgs.findIndex(
        (m) =>
          m.method === "session/set_config_option" &&
          (m.params as Record<string, unknown>)?.configId === "allow_all" &&
          (m.params as Record<string, unknown>)?.value === "on",
      );
      const promptIdx = turn2Msgs.findIndex(
        (m) => m.method === "session/prompt",
      );
      assert.ok(
        modelIdx >= 0 &&
          effortIdx >= 0 &&
          permIdx >= 0 &&
          promptIdx > modelIdx &&
          promptIdx > effortIdx &&
          promptIdx > permIdx,
        "deferred config options must flush before session/prompt",
      );

      // 4. Failure during beforePrompt aborts Turn 3 without sending session/prompt.
      await driver.updateSessionConfig(sessId, { permissionMode: "off" });
      t.resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 20));
      rejectNextSetConfig = true;
      const sentBeforeTurn3 = t.sent.length;
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Must abort" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      const turn3Msgs = t.sent.slice(sentBeforeTurn3);
      assert.strictEqual(
        turn3Msgs.some((m) => m.method === "session/prompt"),
        false,
      );
      assert.strictEqual(
        (await driver.getSession(sessId))?.config?.permissionMode,
        "on",
      );
    } finally {
      driver.dispose();
    }
  });

  test("CopilotDriver preserves unattempted permission downgrade on partial beforePrompt failure, verifies effective ACP confirmation, clears stale effort on model switch, and serializes concurrent sendMessage", async () => {
    const sessId = "22222222-2222-4222-8222-22222222229b";
    await seedCopilotSession(tmpDir, sessId, workspaceDir);

    const currentConfig: Record<string, string> = {
      model: "claude-sonnet-4.6",
      reasoning_effort: "high",
      allow_all: "on",
    };
    let failEffortOnce = false;
    let revertPermOnIdle = false;
    let releaseModelSet: (() => void) | undefined;
    let delayModelSetOnce = false;

    const makeOpts = () => [
      {
        id: "model",
        category: "model",
        currentValue: currentConfig.model,
        options: [
          { value: "claude-sonnet-4.6", name: "Claude Sonnet 4.6" },
          { value: "gpt-5.4", name: "GPT-5.4" },
        ],
      },
      {
        id: "reasoning_effort",
        category: "thought_level",
        currentValue: currentConfig.reasoning_effort,
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
      {
        id: "allow_all",
        category: "mode",
        currentValue: currentConfig.allow_all,
        options: [
          { value: "off", name: "Manual" },
          { value: "on", name: "Allow All" },
        ],
      },
    ];

    const transports: ScriptedAcpTransport[] = [];
    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      idleTimeoutMs: 60_000,
      createTransport: () => {
        const t = new ScriptedAcpTransport({
          onSend: (msg) => {
            if (msg.method === "session/load") {
              queueMicrotask(() => {
                t.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { configOptions: makeOpts() },
                });
              });
              return true;
            }
            if (msg.method === "session/set_config_option") {
              const p = msg.params as { configId: string; value: string };
              if (failEffortOnce && p.configId === "reasoning_effort") {
                failEffortOnce = false;
                queueMicrotask(() => {
                  t.emit({
                    jsonrpc: "2.0",
                    id: msg.id,
                    error: { code: -32602, message: "effort rejected" },
                  });
                });
                return true;
              }
              const commit = () => {
                currentConfig[p.configId] = p.value;
                t.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { configOptions: makeOpts() },
                });
                if (revertPermOnIdle && p.configId === "allow_all") {
                  revertPermOnIdle = false;
                  currentConfig.allow_all = "on";
                  t.emit({
                    jsonrpc: "2.0",
                    method: "session/update",
                    params: {
                      sessionId: sessId,
                      update: {
                        sessionUpdate: "config_option_update",
                        configOptions: makeOpts(),
                      },
                    },
                  });
                }
              };
              if (delayModelSetOnce && p.configId === "model") {
                delayModelSetOnce = false;
                releaseModelSet = commit;
              } else {
                queueMicrotask(commit);
              }
              return true;
            }
            return false;
          },
        });
        transports.push(t);
        return t;
      },
    });

    try {
      await driver.sendMessage(sessId, { text: "Turn 1" });
      const t = transports[0];

      // 1. Mid-turn effort followed by mid-turn model switch clears stale effort (`applySessionSelection`).
      await driver.updateSessionConfig(sessId, { effort: "low" });
      const afterModel = await driver.updateSessionConfig(sessId, {
        model: "gpt-5.4",
      });
      assert.strictEqual(afterModel.config?.model, "gpt-5.4");
      assert.strictEqual(afterModel.config?.effort, undefined);

      // 2. Multi-field beforePrompt where `effort` fails MUST preserve unattempted
      //    `permissionMode: "off"` downgrade so retry applies `"off"` before Turn 2.
      await driver.updateSessionConfig(sessId, {
        effort: "low",
        permissionMode: "off",
      });
      t.resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 20));
      failEffortOnce = true;
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Turn 2 attempt 1" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      assert.strictEqual(
        (await driver.getSession(sessId))?.config?.permissionMode,
        "off",
        "unattempted permissionMode downgrade must remain pending after effort failure",
      );

      // Retry succeeds and sends allow_all="off" before session/prompt!
      const sentBeforeRetry = t.sent.length;
      await driver.sendMessage(sessId, { text: "Turn 2 retry" });
      const retryMsgs = t.sent.slice(sentBeforeRetry);
      const allowAllOffIdx = retryMsgs.findIndex(
        (m) =>
          m.method === "session/set_config_option" &&
          (m.params as Record<string, unknown>)?.configId === "allow_all" &&
          (m.params as Record<string, unknown>)?.value === "off",
      );
      const retryPromptIdx = retryMsgs.findIndex(
        (m) => m.method === "session/prompt",
      );
      assert.ok(allowAllOffIdx >= 0 && retryPromptIdx > allowAllOffIdx);

      // 3. Concurrent sendMessage while beforePrompt is delayed rejects second caller with 409.
      await driver.updateSessionConfig(sessId, { model: "claude-sonnet-4.6" });
      t.resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 20));
      delayModelSetOnce = true;
      const promptsBefore = t.sent.filter(
        (m) => m.method === "session/prompt",
      ).length;
      const sendA = driver.sendMessage(sessId, { text: "Concurrent ACP A" });
      for (let i = 0; i < 40 && !releaseModelSet; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.ok(releaseModelSet);
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Concurrent ACP B" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "turn_in_progress",
      );
      releaseModelSet();
      await sendA;
      assert.strictEqual(
        t.sent.filter((m) => m.method === "session/prompt").length,
        promptsBefore + 1,
      );

      // 4. Trailing `session/update` reverting `allow_all` back to `"on"` fails closed on idle edit.
      t.resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 20));
      revertPermOnIdle = true;
      await assert.rejects(
        driver.updateSessionConfig(sessId, { permissionMode: "off" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      assert.strictEqual(
        (await driver.getSession(sessId))?.config?.permissionMode,
        "on",
      );
    } finally {
      driver.dispose();
    }
  });

  test("CopilotDriver preserves unattempted permission downgrade on cold afterLoad failure, disables stale effort picker after mid-turn model switch, and emits configureSession=true after sendMessage", async () => {
    const sessId = "22222222-2222-4222-8222-22222222229c";
    await seedCopilotSession(tmpDir, sessId, workspaceDir);

    const currentConfig: Record<string, string> = {
      model: "claude-sonnet-4.6",
      reasoning_effort: "high",
      allow_all: "on",
    };
    let failEffortOnce = true;

    const makeOpts = () => [
      {
        id: "model",
        category: "model",
        currentValue: currentConfig.model,
        options: [
          { value: "claude-sonnet-4.6", name: "Claude Sonnet 4.6" },
          { value: "gpt-5.4", name: "GPT-5.4" },
        ],
      },
      {
        id: "reasoning_effort",
        category: "thought_level",
        currentValue: currentConfig.reasoning_effort,
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
      {
        id: "allow_all",
        category: "mode",
        currentValue: currentConfig.allow_all,
        options: [
          { value: "off", name: "Manual" },
          { value: "on", name: "Allow All" },
        ],
      },
    ];

    const deltas: Array<import("../../agents/types").SessionDelta> = [];
    const transports: ScriptedAcpTransport[] = [];
    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      idleTimeoutMs: 60_000,
      createTransport: () => {
        const t = new ScriptedAcpTransport({
          onSend: (msg) => {
            if (msg.method === "session/load") {
              queueMicrotask(() => {
                t.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { configOptions: makeOpts() },
                });
              });
              return true;
            }
            if (msg.method === "session/set_config_option") {
              const p = msg.params as { configId: string; value: string };
              if (failEffortOnce && p.configId === "reasoning_effort") {
                failEffortOnce = false;
                queueMicrotask(() => {
                  t.emit({
                    jsonrpc: "2.0",
                    id: msg.id,
                    error: { code: -32602, message: "effort rejected" },
                  });
                });
                return true;
              }
              queueMicrotask(() => {
                currentConfig[p.configId] = p.value;
                t.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { configOptions: makeOpts() },
                });
              });
              return true;
            }
            return false;
          },
        });
        transports.push(t);
        return t;
      },
    });
    driver.startWatching(
      (delta) => deltas.push(delta),
      () => undefined,
    );

    try {
      // 1. Cold afterLoad where `effort` fails MUST preserve unattempted
      //    `permissionMode: "off"` downgrade for retry.
      await driver.updateSessionConfig(sessId, {
        effort: "low",
        permissionMode: "off",
      });
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Cold attempt 1" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      assert.strictEqual(
        (await driver.getSession(sessId))?.config?.permissionMode,
        "off",
        "cold afterLoad failure must preserve unattempted permissionMode downgrade",
      );

      // 2. Retry applies allow_all="off" and emits configureSession=true after sendMessage.
      deltas.length = 0;
      await driver.sendMessage(sessId, { text: "Cold retry" });
      await new Promise((r) => setTimeout(r, 30));
      const t2 = transports[1];
      assert.ok(
        t2.sent.some(
          (m) =>
            m.method === "session/set_config_option" &&
            (m.params as Record<string, unknown>)?.configId === "allow_all" &&
            (m.params as Record<string, unknown>)?.value === "off",
        ),
        "cold retry must apply preserved allow_all=off before prompt",
      );
      const upserts = deltas.filter(
        (d) => d.type === "session_upsert" && d.session?.nativeId === sessId,
      );
      assert.ok(upserts.length > 0);
      assert.strictEqual(
        upserts.at(-1)?.session?.capabilities.configureSession,
        true,
        "last session_upsert after Copilot sendMessage must have configureSession=true",
      );

      // 3. Mid-turn model switch disables stale effort options until new model loads.
      await driver.updateSessionConfig(sessId, { model: "gpt-5.4" });
      const midTurnOpts = await driver.getConfigOptions(sessId);
      assert.strictEqual(midTurnOpts.current?.model, "gpt-5.4");
      assert.deepStrictEqual(midTurnOpts.efforts, []);
      assert.strictEqual(midTurnOpts.editable.effort, false);
    } finally {
      driver.dispose();
    }
  });

  test("CopilotDriver aborts cold prompt if permissionMode reverts during onPollDisk and cleans up runtime on beforePrompt fork-persistence failure", async () => {
    const sessId = "22222222-2222-4222-8222-22222222229d";
    await seedCopilotSession(tmpDir, sessId, workspaceDir);
    const cwdIdentity = await captureDirectoryIdentity(workspaceDir);
    const wsYamlPath = path.join(
      tmpDir,
      "session-state",
      sessId,
      "workspace.yaml",
    );
    await fs.appendFile(
      wsYamlPath,
      `podium_fork_safe_mode: off\npodium_fork_cwd_dev: ${cwdIdentity.dev ?? 0}\npodium_fork_cwd_ino: ${cwdIdentity.ino ?? 0}\n`,
      "utf8",
    );

    const currentConfig: Record<string, string> = {
      model: "claude-sonnet-4.6",
      reasoning_effort: "high",
      allow_all: "on",
    };
    const makeOpts = () => [
      {
        id: "model",
        category: "model",
        currentValue: currentConfig.model,
        options: [
          { value: "claude-sonnet-4.6", name: "Claude Sonnet 4.6" },
          { value: "gpt-5.4", name: "GPT-5.4" },
        ],
      },
      {
        id: "reasoning_effort",
        category: "thought_level",
        currentValue: currentConfig.reasoning_effort,
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
      {
        id: "allow_all",
        category: "mode",
        currentValue: currentConfig.allow_all,
        options: [
          { value: "off", name: "Manual" },
          { value: "on", name: "Allow All" },
        ],
      },
    ];

    const transports: ScriptedAcpTransport[] = [];
    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      idleTimeoutMs: 60_000,
      createTransport: () => {
        const t = new ScriptedAcpTransport({
          onSend: (msg) => {
            if (msg.method === "session/load") {
              queueMicrotask(() => {
                t.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { configOptions: makeOpts() },
                });
              });
              return true;
            }
            if (msg.method === "session/set_config_option") {
              const p = msg.params as { configId: string; value: string };
              queueMicrotask(() => {
                currentConfig[p.configId] = p.value;
                t.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { configOptions: makeOpts() },
                });
              });
              return true;
            }
            return false;
          },
        });
        transports.push(t);
        return t;
      },
    });

    try {
      // 1. Inject a trailing `session/update` reverting `allow_all` to `"on"`
      //    during `onPollDisk` right after cold `afterLoad` confirmed `"off"`.
      const origPoll = (
        driver as unknown as {
          pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
        }
      ).pollSessionTail.bind(driver);
      let revertDuringPollOnce = true;
      (
        driver as unknown as {
          pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
        }
      ).pollSessionTail = async (id: string, emit: boolean) => {
        const res = await origPoll(id, emit);
        if (revertDuringPollOnce && transports.length > 0) {
          revertDuringPollOnce = false;
          currentConfig.allow_all = "on";
          transports[0].emit({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sessId,
              update: {
                sessionUpdate: "config_option_update",
                configOptions: makeOpts(),
              },
            },
          });
        }
        return res;
      };

      await assert.rejects(
        driver.sendMessage(sessId, { text: "Should abort on poll revert" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      assert.strictEqual(
        transports[0].sent.filter((m) => m.method === "session/prompt").length,
        0,
        "must not dispatch session/prompt when permission reverted during onPollDisk",
      );

      // 2. Warm `beforePrompt` fork-persistence failure must evict the closed
      //    runtime from `managed.hasRuntime` and preserve pending model+perm.
      await driver.sendMessage(sessId, { text: "Turn 1" });
      await driver.updateSessionConfig(sessId, {
        model: "gpt-5.4",
        permissionMode: "on",
      });
      transports[0].resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 20));
      (
        driver as unknown as {
          persistPreTurnForkModeIfNeeded: () => Promise<void>;
        }
      ).persistPreTurnForkModeIfNeeded = async () => {
        throw new AgentControlError("runtime_unavailable", "disk full");
      };
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Turn 2 fork persist fails" }),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "runtime_unavailable",
      );
      const managed = (
        driver as unknown as {
          managed: { hasRuntime: (id: string) => boolean };
        }
      ).managed;
      assert.strictEqual(
        managed.hasRuntime(sessId),
        false,
        "closed runtime from beforePrompt fork-persist error must be evicted",
      );
      const pendingAfter = (
        driver as unknown as {
          pendingConfigOverrides: Map<string, Record<string, string>>;
        }
      ).pendingConfigOverrides.get(sessId);
      assert.strictEqual(
        pendingAfter?.model,
        "gpt-5.4",
        "model must stay pending when closed child is discarded on fork-persist failure",
      );
      assert.strictEqual(pendingAfter?.permissionMode, "on");
    } finally {
      driver.dispose();
    }
  });

  test("CopilotDriver R4 regressions: restores cold permissionMode on child exit during onPollDisk, catches intervening idle PATCH revert before dispatch, and catches revert with non-empty pendingConfigOverrides", async () => {
    const sessId = "copilot-r4-reg-1";
    await seedCopilotSession(tmpDir, sessId, workspaceDir);

    let currentAllowAll = "on";
    let currentModel = "claude-sonnet-4.6";
    let currentEffort = "high";
    const makeOpts = () => [
      {
        id: "model",
        category: "model",
        currentValue: currentModel,
        options: [
          { value: "claude-sonnet-4.6", name: "Claude Sonnet 4.6" },
          { value: "gpt-5.4", name: "GPT-5.4" },
        ],
      },
      {
        id: "reasoning_effort",
        category: "thought_level",
        currentValue: currentEffort,
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
      {
        id: "allow_all",
        category: "mode",
        currentValue: currentAllowAll,
        options: [
          { value: "off", name: "Manual" },
          { value: "on", name: "Allow All" },
        ],
      },
    ];

    const transports: ScriptedAcpTransport[] = [];
    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      idleTimeoutMs: 60_000,
      createTransport: () => {
        // Each fresh cold child starts with broader default `allow_all: "on"`.
        currentAllowAll = "on";
        const t = new ScriptedAcpTransport({
          onSend: (msg) => {
            if (msg.method === "session/load") {
              queueMicrotask(() => {
                t.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { configOptions: makeOpts() },
                });
              });
              return true;
            }
            if (msg.method === "session/set_config_option") {
              const p = msg.params as { configId: string; value: string };
              queueMicrotask(() => {
                if (p.configId === "allow_all") {
                  currentAllowAll = p.value;
                } else if (p.configId === "model") {
                  currentModel = p.value;
                } else if (p.configId === "reasoning_effort") {
                  currentEffort = p.value;
                }
                t.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { configOptions: makeOpts() },
                });
              });
              return true;
            }
            return false;
          },
        });
        transports.push(t);
        return t;
      },
    });

    try {
      // 1. RC-26: Ordinary session with cold `permissionMode: "off"` whose
      //    child crashes during `onPollDisk` must restore `"off"` into
      //    `pendingConfigOverrides` so the retry child replays `"off"`.
      await driver.updateSessionConfig(sessId, { permissionMode: "off" });
      const origPoll = (
        driver as unknown as {
          pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
        }
      ).pollSessionTail.bind(driver);
      let crashDuringPollOnce = true;
      let revertDuringIdlePollOnce = false;
      let revertDuringWarmPollOnce = false;
      (
        driver as unknown as {
          pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
        }
      ).pollSessionTail = async (id: string, emit: boolean) => {
        const res = await origPoll(id, emit);
        const latest = transports.at(-1);
        if (crashDuringPollOnce && latest && !latest.closed) {
          crashDuringPollOnce = false;
          latest.simulateCrash("exited during onPollDisk");
        } else if (revertDuringIdlePollOnce && latest && !latest.closed) {
          revertDuringIdlePollOnce = false;
          currentAllowAll = "on";
          latest.emit({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sessId,
              update: {
                sessionUpdate: "config_option_update",
                configOptions: makeOpts(),
              },
            },
          });
        } else if (revertDuringWarmPollOnce && latest && !latest.closed) {
          // Only inject the revert during `beforePrompt`'s tail poll (once
          // `managed.isTransitioning(id)` is true because `runtime.dispatching`
          // is set), NOT the controller's earlier `onPollDisk` poll.
          const isDispatching = (
            driver as unknown as {
              managed: { isTransitioning: (id: string) => boolean };
            }
          ).managed.isTransitioning(id);
          if (isDispatching) {
            revertDuringWarmPollOnce = false;
            currentAllowAll = "on";
            latest.emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: sessId,
                update: {
                  sessionUpdate: "config_option_update",
                  configOptions: makeOpts(),
                },
              },
            });
          }
        }
        return res;
      };

      await assert.rejects(
        driver.sendMessage(sessId, { text: "Attempt 1 crashes in poll" }),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "runtime_unavailable",
      );
      const pendingAfterCrash = (
        driver as unknown as {
          pendingConfigOverrides: Map<string, Record<string, string>>;
        }
      ).pendingConfigOverrides.get(sessId);
      assert.strictEqual(
        pendingAfterCrash?.permissionMode,
        "off",
        "child exit during cold onPollDisk must restore required permissionMode into pendingConfigOverrides",
      );

      // Retry spawns replacement child and replays `allow_all: "off"` before Turn 1.
      await driver.sendMessage(sessId, { text: "Turn 1 retry" });
      assert.strictEqual(transports.length, 2);
      const retrySetPerm = transports[1].sent.filter(
        (m) =>
          m.method === "session/set_config_option" &&
          (m.params as { configId?: string })?.configId === "allow_all",
      );
      assert.ok(
        retrySetPerm.some(
          (m) => (m.params as { value?: string })?.value === "off",
        ),
        "replacement child must replay allow_all='off'",
      );

      // 2. RC-36 (intervening idle PATCH): mid-turn downgrade `"off"`, Turn 1
      //    finishes, then user changes model while idle. A revert during the
      //    idle PATCH's `pollSessionTail` await must fail closed and keep `"off"` pending.
      await driver.updateSessionConfig(sessId, { permissionMode: "off" });
      transports[1].resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 20));
      revertDuringIdlePollOnce = true;
      await assert.rejects(
        driver.updateSessionConfig(sessId, { model: "gpt-5.4" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      assert.strictEqual(
        (
          driver as unknown as {
            pendingConfigOverrides: Map<string, Record<string, string>>;
          }
        ).pendingConfigOverrides.get(sessId)?.permissionMode,
        "off",
        "reverted permission during idle PATCH await must stay pending",
      );

      // 3. Even if an idle PATCH succeeds cleanly, a subsequent revert before
      //    `beforePrompt` runs must STILL be caught via `pendingColdPermissionChecks`.
      await driver.updateSessionConfig(sessId, { effort: "low" });
      currentAllowAll = "on";
      transports[1].emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sessId,
          update: {
            sessionUpdate: "config_option_update",
            configOptions: makeOpts(),
          },
        },
      });
      await assert.rejects(
        driver.sendMessage(sessId, {
          text: "Must abort after post-PATCH revert",
        }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      assert.strictEqual(
        transports[1].sent.filter((m) => m.method === "session/prompt").length,
        1,
        "must not dispatch second prompt after revert between idle PATCH and sendMessage",
      );

      // 4. RC-36 with non-empty `pendingConfigOverrides`: revert during warm
      //    `beforePrompt` tail poll keeps `permissionMode` pending while consuming model.
      await driver.updateSessionConfig(sessId, {
        model: "claude-sonnet-4.6",
        permissionMode: "off",
      });
      // Re-inject a deferred pending override so `beforePrompt` runs non-empty path.
      (
        driver as unknown as {
          pendingConfigOverrides: Map<string, Record<string, string>>;
        }
      ).pendingConfigOverrides.set(sessId, {
        model: "gpt-5.4",
        permissionMode: "off",
      });
      revertDuringWarmPollOnce = true;
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Warm non-empty revert" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      const pendingAfterWarmRevert = (
        driver as unknown as {
          pendingConfigOverrides: Map<string, Record<string, string>>;
        }
      ).pendingConfigOverrides.get(sessId);
      assert.strictEqual(
        pendingAfterWarmRevert?.permissionMode,
        "off",
        "warm beforePrompt revert with non-empty pending must preserve permissionMode for retry",
      );
      assert.strictEqual(
        pendingAfterWarmRevert?.model,
        undefined,
        "already-applied model should be consumed on warm revert",
      );
    } finally {
      driver.dispose();
    }
  });

  test("CopilotDriver R5 regressions: preserves Manual mode across ordinary idle release (without shadowing external turns), restores Manual on startPrompt write failure, and preserves model+effort+permission when idle child exits during post-RPC poll", async () => {
    const sessId = "copilot-r5-reg-1";
    const sessDir = await seedCopilotSession(tmpDir, sessId, workspaceDir);
    const eventsPath = path.join(sessDir, "events.jsonl");

    let currentAllowAll = "on";
    let currentModel = "claude-sonnet-4.6";
    let currentEffort = "high";
    let failNextPromptWrite = false;
    const makeOpts = () => [
      {
        id: "model",
        category: "model",
        currentValue: currentModel,
        options: [
          { value: "claude-sonnet-4.6", name: "Claude Sonnet 4.6" },
          { value: "gpt-5.4", name: "GPT-5.4" },
        ],
      },
      {
        id: "reasoning_effort",
        category: "thought_level",
        currentValue: currentEffort,
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
      {
        id: "allow_all",
        category: "mode",
        currentValue: currentAllowAll,
        options: [
          { value: "off", name: "Manual" },
          { value: "on", name: "Allow All" },
        ],
      },
    ];

    const transports: ScriptedAcpTransport[] = [];
    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      idleTimeoutMs: 40,
      createTransport: () => {
        currentAllowAll = "on";
        const t = new ScriptedAcpTransport({
          onSend: (msg) => {
            if (msg.method === "session/load") {
              queueMicrotask(() => {
                t.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { configOptions: makeOpts() },
                });
              });
              return true;
            }
            if (msg.method === "session/set_config_option") {
              const p = msg.params as { configId: string; value: string };
              queueMicrotask(() => {
                if (p.configId === "allow_all") {
                  currentAllowAll = p.value;
                } else if (p.configId === "model") {
                  currentModel = p.value;
                } else if (p.configId === "reasoning_effort") {
                  currentEffort = p.value;
                }
                t.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { configOptions: makeOpts() },
                });
              });
              return true;
            }
            if (msg.method === "session/prompt" && failNextPromptWrite) {
              failNextPromptWrite = false;
              t.simulateCrash("broken pipe during prompt write");
              throw new Error("EPIPE during prompt write");
            }
            return false;
          },
        });
        transports.push(t);
        return t;
      },
    });

    const waitForClose = async (t: ScriptedAcpTransport) => {
      for (let i = 0; i < 100 && !t.closed; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(t.closed, "expected idle child to close");
    };

    try {
      // 1. RC-47: Idle PATCH confirming Manual ("off") survives ordinary idle
      //    timeout when transcript revision is unchanged.
      await driver.sendMessage(sessId, { text: "Turn 1" });
      transports[0].resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 10));
      await driver.updateSessionConfig(sessId, { permissionMode: "off" });
      await waitForClose(transports[0]);
      assert.strictEqual(
        (await driver.getSession(sessId))?.config?.permissionMode,
        "off",
        "discovered snapshot after idle release must retain revision-gated Manual mode",
      );
      await driver.sendMessage(sessId, { text: "Turn 2 Continue" });
      assert.strictEqual(transports.length, 2);
      assert.ok(
        transports[1].sent.some(
          (m) =>
            m.method === "session/set_config_option" &&
            (m.params as { configId?: string })?.configId === "allow_all" &&
            (m.params as { value?: string })?.value === "off",
        ),
        "Continue after ordinary idle release must replay allow_all='off'",
      );

      // 1b. External user turn appended after idle release invalidates saved "off".
      transports[1].resolvePrompt("end_turn");
      await waitForClose(transports[1]);
      await new Promise((r) => setTimeout(r, 20));
      await fs.appendFile(
        eventsPath,
        `${JSON.stringify({
          type: "user.message",
          id: "ext-turn-1",
          timestamp: new Date().toISOString(),
          data: { content: "External CLI turn" },
        })}\n`,
        "utf8",
      );
      const afterExternalSnap = await driver.getSession(sessId);
      assert.strictEqual(
        afterExternalSnap?.config?.permissionMode,
        undefined,
        "external user turn must invalidate idle-saved permissionMode",
      );

      // 2. RC-48: `startPrompt` write failure closing the child MUST restore
      //    `"off"` into `pendingConfigOverrides` so retry replays `"off"`.
      await driver.updateSessionConfig(sessId, { permissionMode: "off" });
      failNextPromptWrite = true;
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Turn 3 write fails" }),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "runtime_unavailable",
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(
        (
          driver as unknown as {
            pendingConfigOverrides: Map<string, Record<string, string>>;
          }
        ).pendingConfigOverrides.get(sessId)?.permissionMode,
        "off",
        "startPrompt failure closing child must restore allow_all='off' to pendingConfigOverrides",
      );
      await driver.sendMessage(sessId, { text: "Turn 3 retry" });
      const retryTransport = transports.at(-1)!;
      assert.ok(
        retryTransport.sent.some(
          (m) =>
            m.method === "session/set_config_option" &&
            (m.params as { configId?: string })?.configId === "allow_all" &&
            (m.params as { value?: string })?.value === "off",
        ),
        "retry after startPrompt write failure must replay allow_all='off'",
      );

      // 3. RC-51: Idle child exiting during post-RPC `pollSessionTail` must
      //    retain ALL applied fields (model, effort, permissionMode) pending.
      retryTransport.resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 10));
      const origPoll = (
        driver as unknown as {
          pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
        }
      ).pollSessionTail.bind(driver);
      let crashOnIdlePollOnce = true;
      (
        driver as unknown as {
          pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
        }
      ).pollSessionTail = async (id: string, emit: boolean) => {
        if (crashOnIdlePollOnce && id === sessId) {
          crashOnIdlePollOnce = false;
          retryTransport.simulateCrash("idle child exited during poll");
        }
        return origPoll(id, emit);
      };
      await driver.updateSessionConfig(sessId, {
        model: "gpt-5.4",
        effort: "low",
        permissionMode: "off",
      });
      const pendingAfterIdleExit = (
        driver as unknown as {
          pendingConfigOverrides: Map<string, Record<string, string>>;
        }
      ).pendingConfigOverrides.get(sessId);
      assert.strictEqual(
        pendingAfterIdleExit?.model,
        "gpt-5.4",
        "idle child exit during pollSessionTail must preserve model in pendingConfigOverrides",
      );
      assert.strictEqual(
        pendingAfterIdleExit?.effort,
        "low",
        "idle child exit during pollSessionTail must preserve effort in pendingConfigOverrides",
      );
      assert.strictEqual(
        pendingAfterIdleExit?.permissionMode,
        "off",
        "idle child exit during pollSessionTail must preserve permissionMode in pendingConfigOverrides",
      );
    } finally {
      driver.dispose();
    }
  });

  test("CopilotDriver R6 regressions: preserves Manual across own model_change and shutdown writes, clears elevated pending on external lock, and hides idleConfigs while externally locked", async () => {
    const sessId = "copilot-r6-reg-1";
    const sessDir = await seedCopilotSession(tmpDir, sessId, workspaceDir);
    const eventsPath = path.join(sessDir, "events.jsonl");

    let currentAllowAll = "on";
    let currentModel = "claude-sonnet-4.6";
    let currentEffort = "high";
    let writeModelChangeOnSet = false;
    let writeShutdownOnClose = false;
    let fakeLockAlive = false;
    const makeOpts = () => [
      {
        id: "model",
        category: "model",
        currentValue: currentModel,
        options: [
          { value: "claude-sonnet-4.6", name: "Claude Sonnet 4.6" },
          { value: "gpt-5.4", name: "GPT-5.4" },
        ],
      },
      {
        id: "reasoning_effort",
        category: "thought_level",
        currentValue: currentEffort,
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
      {
        id: "allow_all",
        category: "mode",
        currentValue: currentAllowAll,
        options: [
          { value: "off", name: "Manual" },
          { value: "on", name: "Allow All" },
        ],
      },
    ];

    const transports: ScriptedAcpTransport[] = [];
    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => fakeLockAlive && pid === 9876,
      idleTimeoutMs: 40,
      createTransport: () => {
        currentAllowAll = "on";
        const t = new ScriptedAcpTransport({
          onSend: (msg) => {
            if (msg.method === "session/load") {
              queueMicrotask(() => {
                t.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { configOptions: makeOpts() },
                });
              });
              return true;
            }
            if (msg.method === "session/set_config_option") {
              const p = msg.params as { configId: string; value: string };
              void (async () => {
                if (p.configId === "allow_all") {
                  currentAllowAll = p.value;
                } else if (p.configId === "model") {
                  currentModel = p.value;
                  if (writeModelChangeOnSet) {
                    const nextTime = new Date(Date.now() + 2_000);
                    await fs.appendFile(
                      eventsPath,
                      `${JSON.stringify({
                        type: "session.model_change",
                        id: `mc-${Date.now()}`,
                        timestamp: nextTime.toISOString(),
                        data: { newModel: p.value },
                      })}\n`,
                      "utf8",
                    );
                    await fs.utimes(eventsPath, nextTime, nextTime);
                  }
                } else if (p.configId === "reasoning_effort") {
                  currentEffort = p.value;
                }
                t.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { configOptions: makeOpts() },
                });
              })();
              return true;
            }
            if (msg.method === "session/close") {
              void (async () => {
                if (writeShutdownOnClose) {
                  const nextTime = new Date(Date.now() + 4_000);
                  await fs.appendFile(
                    eventsPath,
                    `${JSON.stringify({
                      type: "session.shutdown",
                      id: `sd-${Date.now()}`,
                      timestamp: nextTime.toISOString(),
                      data: {},
                    })}\n`,
                    "utf8",
                  );
                  await fs.utimes(eventsPath, nextTime, nextTime);
                }
                t.emit({ jsonrpc: "2.0", id: msg.id, result: {} });
              })();
              return true;
            }
            return false;
          },
        });
        transports.push(t);
        return t;
      },
    });

    const waitForIdleRelease = async (t: ScriptedAcpTransport) => {
      for (let i = 0; i < 120; i++) {
        const transitioning = (
          driver as unknown as {
            managed: { isTransitioning: (id: string) => boolean };
          }
        ).managed.isTransitioning(sessId);
        if (t.closed && !transitioning) {
          break;
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(t.closed, "expected idle child to close");
    };

    try {
      // 1. RC-55: Mixed idle PATCH `{ model, permissionMode: "off" }` that
      //    appends `session.model_change` AND idle close appending
      //    `session.shutdown` must both preserve Manual (`"off"`).
      await driver.sendMessage(sessId, { text: "Turn 1" });
      transports[0].resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 10));
      writeModelChangeOnSet = true;
      writeShutdownOnClose = true;
      await driver.updateSessionConfig(sessId, {
        model: "gpt-5.4",
        permissionMode: "off",
      });
      await waitForIdleRelease(transports[0]);
      writeModelChangeOnSet = false;
      writeShutdownOnClose = false;

      assert.strictEqual(
        (await driver.getSession(sessId))?.config?.permissionMode,
        "off",
        "Manual mode must survive own session.model_change and session.shutdown writes across idle release",
      );

      // 2. RC-57: While externally locked, `buildSessionSnapshot` must hide
      //    `idleConfigs`, and attempting to send while locked must clear any
      //    elevated `pendingConfigOverrides: { permissionMode: "on" }`.
      const extLockPath = path.join(sessDir, "inuse.9876.lock");
      await fs.writeFile(extLockPath, "", "utf8");
      fakeLockAlive = true;
      assert.strictEqual(
        (await driver.getSession(sessId))?.config?.permissionMode,
        undefined,
        "buildSessionSnapshot must hide idleConfigs while session is externally locked",
      );

      // Inject an elevated `"on"` pending override (simulating a pre-lock edit)
      // and verify external-lock detection clears it before the next spawn.
      (
        driver as unknown as {
          pendingConfigOverrides: Map<string, Record<string, string>>;
        }
      ).pendingConfigOverrides.set(sessId, { permissionMode: "on" });
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Blocked by external CLI" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
      assert.strictEqual(
        (
          driver as unknown as {
            pendingConfigOverrides: Map<string, Record<string, string>>;
          }
        ).pendingConfigOverrides.get(sessId)?.permissionMode,
        undefined,
        "external lock must invalidate elevated Allow All pending permission override",
      );

      // Releasing the lock lets the next turn start without forcing Allow All
      // via `pendingConfigOverrides`.
      fakeLockAlive = false;
      await fs.unlink(extLockPath);
      await driver.sendMessage(sessId, { text: "Turn 2 after external lock" });
      assert.strictEqual(transports.length, 2);
      assert.strictEqual(
        transports[1].sent.some(
          (m) =>
            m.method === "session/set_config_option" &&
            (m.params as { configId?: string })?.configId === "allow_all" &&
            (m.params as { value?: string })?.value === "on",
        ),
        false,
        "child spawned after external lock must not replay cleared elevated allow_all='on'",
      );
    } finally {
      driver.dispose();
    }
  });

  test("CopilotDriver R7 regressions: preserves Manual when watcher polls session.shutdown mid-exit, publishes configureSession=true after close guard clears, and invalidates elevated state + idle child on busy snapshot", async () => {
    const sessId = "copilot-r7-reg-1";
    const sessDir = await seedCopilotSession(tmpDir, sessId, workspaceDir);
    const eventsPath = path.join(sessDir, "events.jsonl");

    let currentAllowAll = "on";
    let writeShutdownWithDelay = false;
    let releaseCloseRpc: (() => void) | undefined;
    let shutdownWrittenResolve: (() => void) | undefined;
    const shutdownWritten = new Promise<void>((resolve) => {
      shutdownWrittenResolve = resolve;
    });
    let fakeLockAlive = false;
    const makeOpts = () => [
      {
        id: "model",
        category: "model",
        currentValue: "claude-sonnet-4.6",
        options: [{ value: "claude-sonnet-4.6", name: "Claude Sonnet 4.6" }],
      },
      {
        id: "allow_all",
        category: "mode",
        currentValue: currentAllowAll,
        options: [
          { value: "off", name: "Manual" },
          { value: "on", name: "Allow All" },
        ],
      },
    ];

    const transports: ScriptedAcpTransport[] = [];
    const emitted: Array<{
      configureSession?: boolean;
      permissionMode?: string;
      lockState?: string;
    }> = [];
    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => fakeLockAlive && pid === 9877,
      idleTimeoutMs: 40,
      pollIntervalMs: 60_000,
      createTransport: () => {
        currentAllowAll = "on";
        const t = new ScriptedAcpTransport({
          onSend: (msg) => {
            if (msg.method === "session/load") {
              queueMicrotask(() => {
                t.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { configOptions: makeOpts() },
                });
              });
              return true;
            }
            if (msg.method === "session/set_config_option") {
              const p = msg.params as { configId: string; value: string };
              if (p.configId === "allow_all") {
                currentAllowAll = p.value;
              }
              queueMicrotask(() => {
                t.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { configOptions: makeOpts() },
                });
              });
              return true;
            }
            if (msg.method === "session/close") {
              void (async () => {
                if (writeShutdownWithDelay) {
                  const nextTime = new Date(Date.now() + 5_000);
                  await fs.appendFile(
                    eventsPath,
                    `${JSON.stringify({
                      type: "session.shutdown",
                      id: `sd-r7-${Date.now()}`,
                      timestamp: nextTime.toISOString(),
                      data: {},
                    })}\n`,
                    "utf8",
                  );
                  await fs.utimes(eventsPath, nextTime, nextTime);
                  shutdownWrittenResolve?.();
                  await new Promise<void>((resolve) => {
                    releaseCloseRpc = resolve;
                  });
                }
                t.emit({ jsonrpc: "2.0", id: msg.id, result: {} });
              })();
              return true;
            }
            return false;
          },
        });
        transports.push(t);
        return t;
      },
    });

    const waitForIdleRelease = async (t: ScriptedAcpTransport) => {
      for (let i = 0; i < 120; i++) {
        const transitioning = (
          driver as unknown as {
            managed: { isTransitioning: (id: string) => boolean };
          }
        ).managed.isTransitioning(sessId);
        if (t.closed && !transitioning) {
          break;
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(t.closed, "expected idle child to close");
    };

    try {
      driver.startWatching(
        (delta) => {
          if (
            delta.type === "session_upsert" &&
            delta.session?.nativeId === sessId
          ) {
            emitted.push({
              configureSession: delta.session.capabilities.configureSession,
              permissionMode: delta.session.config?.permissionMode,
              lockState: delta.session.lockState,
            });
          }
        },
        () => {},
      );

      // 1. RC-61 + RC-65: Set Manual (`"off"`), let idle timer start closing
      //    and write `session.shutdown`, trigger a mid-exit rescan BEFORE the
      //    child finishes exiting, then let the child exit. Manual must survive
      //    and the final emitted upsert must advertise `configureSession: true`.
      await driver.sendMessage(sessId, { text: "Turn 1" });
      transports[0].resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 10));
      writeShutdownWithDelay = true;
      await driver.updateSessionConfig(sessId, { permissionMode: "off" });
      await shutdownWritten;

      // Trigger watcher rescan while child is mid-exit after writing shutdown.
      await (
        driver as unknown as { triggerRescan: () => Promise<void> }
      ).triggerRescan();

      emitted.length = 0;
      releaseCloseRpc?.();
      await waitForIdleRelease(transports[0]);
      // Allow the post-guard `onSessionChanged` emission to settle.
      await new Promise((r) => setTimeout(r, 30));
      writeShutdownWithDelay = false;

      assert.strictEqual(
        (await driver.getSession(sessId))?.config?.permissionMode,
        "off",
        "Manual mode must survive a watcher rescan polling session.shutdown while child is exiting",
      );
      assert.strictEqual(
        emitted.at(-1)?.configureSession,
        true,
        "final post-close upsert must re-enable configureSession after closing guards clear",
      );

      // 2. RC-62 + RC-70: Busy snapshot hides elevated Allow All ("on") read-only
      //    without mutating driver state, and the next write boundary (`sendMessage`)
      //    retires the idle child and clears pending elevated Allow All.
      const r7Driver2Transports: ScriptedAcpTransport[] = [];
      const driver2 = new CopilotDriver({
        getCopilotHome: () => tmpDir,
        checkCliAvailable: async () => true,
        isPidAlive: (pid) => fakeLockAlive && pid === 9877,
        idleTimeoutMs: 60_000,
        pollIntervalMs: 60_000,
        createTransport: () => {
          currentAllowAll = "on";
          const t = new ScriptedAcpTransport({
            onSend: (msg) => {
              if (msg.method === "session/load") {
                queueMicrotask(() => {
                  t.emit({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: { configOptions: makeOpts() },
                  });
                });
                return true;
              }
              if (msg.method === "session/set_config_option") {
                const p = msg.params as { configId: string; value: string };
                if (p.configId === "allow_all") {
                  currentAllowAll = p.value;
                }
                queueMicrotask(() => {
                  t.emit({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: { configOptions: makeOpts() },
                  });
                });
                return true;
              }
              return false;
            },
          });
          r7Driver2Transports.push(t);
          return t;
        },
      });
      const waitForClose2 = async (t: ScriptedAcpTransport) => {
        for (let i = 0; i < 120; i++) {
          const transitioning = (
            driver2 as unknown as {
              managed: { isTransitioning: (id: string) => boolean };
            }
          ).managed.isTransitioning(sessId);
          if (t.closed && !transitioning) {
            break;
          }
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.ok(t.closed, "expected idle child to close");
      };
      try {
        await driver2.sendMessage(sessId, { text: "Turn 2" });
        r7Driver2Transports[0].resolvePrompt("end_turn");
        await new Promise((r) => setTimeout(r, 10));
        await driver2.updateSessionConfig(sessId, { permissionMode: "on" });
        (
          driver2 as unknown as {
            pendingConfigOverrides: Map<string, Record<string, string>>;
          }
        ).pendingConfigOverrides.set(sessId, { permissionMode: "on" });

        const extLockPath = path.join(sessDir, "inuse.9877.lock");
        await fs.writeFile(extLockPath, "", "utf8");
        fakeLockAlive = true;
        const busySnap = await driver2.getSession(sessId);
        assert.strictEqual(busySnap?.lockState, "busy");
        assert.strictEqual(
          busySnap?.config?.permissionMode,
          undefined,
          "RC-70: busy snapshot must hide elevated Allow All read-only",
        );
        assert.strictEqual(
          r7Driver2Transports[0].closed,
          false,
          "read-only getSession must not close the idle child",
        );

        await assert.rejects(
          driver2.sendMessage(sessId, { text: "Blocked by external CLI" }),
          (err: unknown) =>
            err instanceof AgentControlError && err.code === "session_busy",
        );
        await waitForClose2(r7Driver2Transports[0]);
        assert.strictEqual(
          (
            driver2 as unknown as {
              pendingConfigOverrides: Map<string, Record<string, string>>;
            }
          ).pendingConfigOverrides.get(sessId)?.permissionMode,
          undefined,
          "write-boundary external lock must clear elevated Allow All pending override",
        );

        fakeLockAlive = false;
        await fs.unlink(extLockPath);
        await driver2.sendMessage(sessId, { text: "Turn 3 after unlock" });
        assert.strictEqual(
          r7Driver2Transports.length,
          2,
          "unlock after write-boundary lock retirement must spawn a fresh child",
        );
        assert.strictEqual(
          r7Driver2Transports[1].sent.some(
            (m) =>
              m.method === "session/set_config_option" &&
              (m.params as { configId?: string })?.configId === "allow_all" &&
              (m.params as { value?: string })?.value === "on",
          ),
          false,
          "fresh child after unlock must not replay cleared elevated allow_all='on'",
        );
      } finally {
        driver2.dispose();
      }
    } finally {
      driver.dispose();
    }
  });

  test("CopilotDriver R8 regressions: brief mid-turn external lock preserves Manual downgrade + retires child after turn, and Windows .cmd wrapper load does not self-invalidate pending Allow All", async () => {
    const sessId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb08";
    const sessDir = await seedCopilotSession(tmpDir, sessId, workspaceDir);
    const eventsPath = path.join(sessDir, "events.jsonl");

    // 1. RC-66: Turn 1 running in Allow All ("on") -> mid-turn PATCH Manual ("off")
    //    -> brief external lock observed via `getSession` and cleared BEFORE Turn 1
    //    ends -> Turn 1 completes (even writing a trailing `session.shutdown` as the
    //    old Allow All child retires) -> Turn 2 spawns a fresh child and MUST replay
    //    `allow_all: "off"`.
    let extLockAlive = false;
    const transports: ScriptedAcpTransport[] = [];
    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      idleTimeoutMs: 60_000,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => (pid === 9888 ? extLockAlive : false),
      createTransport: () => {
        const allowAllValues = new Map<string, string>();
        let currentAllowAll = "on";
        const t = new ScriptedAcpTransport({
          pid: 9800 + transports.length,
          onSend: (msg) => {
            if (msg.method === "session/load") {
              t.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  configOptions: [
                    {
                      id: "allow_all",
                      name: "Permissions",
                      currentValue: currentAllowAll,
                      options: [
                        { value: "off", name: "Manual" },
                        { value: "on", name: "Allow All" },
                      ],
                    },
                  ],
                },
              });
              return true;
            }
            if (msg.method === "session/set_config_option") {
              const p = msg.params as { configId?: string; value?: string };
              if (p.configId === "allow_all" && p.value) {
                currentAllowAll = p.value;
                allowAllValues.set("allow_all", p.value);
              }
              t.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  configOptions: [
                    {
                      id: "allow_all",
                      name: "Permissions",
                      currentValue: currentAllowAll,
                      options: [
                        { value: "off", name: "Manual" },
                        { value: "on", name: "Allow All" },
                      ],
                    },
                  ],
                },
              });
              return true;
            }
            return false;
          },
        });
        transports.push(t);
        return t;
      },
    });

    const waitForClose = async (t: ScriptedAcpTransport) => {
      for (let i = 0; i < 120; i++) {
        const transitioning = (
          driver as unknown as {
            managed: { isTransitioning: (id: string) => boolean };
          }
        ).managed.isTransitioning(sessId);
        if (t.closed && !transitioning) {
          break;
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(t.closed, "expected retired child to close");
    };

    try {
      await driver.sendMessage(sessId, { text: "Turn 1 in Allow All" });
      assert.strictEqual(transports.length, 1);

      // Mid-turn downgrade to Manual ("off").
      const downgraded = await driver.updateSessionConfig(sessId, {
        permissionMode: "off",
      });
      assert.strictEqual(downgraded.config?.permissionMode, "off");

      // External lock appears briefly during Turn 1 and is observed by `getSession`.
      const extLockPath = path.join(sessDir, "inuse.9888.lock");
      await fs.writeFile(extLockPath, "", "utf8");
      extLockAlive = true;
      const midTurnBusy = await driver.getSession(sessId);
      assert.strictEqual(midTurnBusy?.lockState, "busy");
      assert.strictEqual(
        midTurnBusy?.config?.permissionMode,
        "off",
        "restrictive Manual downgrade must stay pending while active turn runs",
      );
      assert.strictEqual(
        transports[0].closed,
        false,
        "active turn child must not be killed mid-turn",
      );

      // External lock clears BEFORE Turn 1 finishes; Turn 1 writes assistant output.
      extLockAlive = false;
      await fs.unlink(extLockPath);
      const turn1DoneTime = new Date(Date.now() + 2_000);
      await fs.appendFile(
        eventsPath,
        `${JSON.stringify({
          type: "assistant.message",
          id: "a-r8-1",
          timestamp: turn1DoneTime.toISOString(),
          data: { content: "Turn 1 done" },
        })}\n`,
        "utf8",
      );
      await fs.utimes(eventsPath, turn1DoneTime, turn1DoneTime);

      transports[0].resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 25));

      // Queued Turn 2 flushes deferred Manual (`allow_all: "off"`) on the warm child.
      await driver.sendMessage(sessId, { text: "Turn 2 after downgrade" });
      assert.strictEqual(
        transports[0].sent.some(
          (m) =>
            m.method === "session/set_config_option" &&
            (m.params as { configId?: string })?.configId === "allow_all" &&
            (m.params as { value?: string })?.value === "off",
        ),
        true,
        "Turn 2 must flush restrictive allow_all='off' after brief mid-turn external lock",
      );
      transports[0].resolvePrompt("end_turn");
    } finally {
      driver.dispose();
    }

    // 2. RC-68: Windows `.cmd` wrapper spawns real child PID 4101 which creates
    //    `inuse.4101.lock` during `session/load`. A concurrent `getSession`
    //    during `session/load` must NOT self-invalidate pending Allow All ("on")
    //    before `afterLoad` registers PID 4101 and replays `allow_all: "on"`.
    const winSessId = "cccccccc-cccc-4ccc-8ccc-cccccccccc08";
    const winSessDir = await seedCopilotSession(
      tmpDir,
      winSessId,
      workspaceDir,
    );
    const aliveWinPids = new Set<number>([4100, 4101]);
    let releaseWinLoad: (() => void) | undefined;
    let winLockWrittenResolve: (() => void) | undefined;
    const winLockWritten = new Promise<void>((resolve) => {
      winLockWrittenResolve = resolve;
    });
    const winTransports: ScriptedAcpTransport[] = [];

    const winDriver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      idleTimeoutMs: 60_000,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => aliveWinPids.has(pid),
      createTransport: () => {
        let currentPerm = "off";
        const t = new ScriptedAcpTransport({
          pid: 4100,
          usesWindowsCmdWrapper: true,
          onSend: (msg) => {
            if (msg.method === "session/load") {
              void (async () => {
                await fs.writeFile(
                  path.join(winSessDir, "inuse.4101.lock"),
                  "",
                  "utf8",
                );
                winLockWrittenResolve?.();
                await new Promise<void>((resolve) => {
                  releaseWinLoad = resolve;
                });
                t.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    configOptions: [
                      {
                        id: "allow_all",
                        name: "Permissions",
                        currentValue: currentPerm,
                        options: [
                          { value: "off", name: "Manual" },
                          { value: "on", name: "Allow All" },
                        ],
                      },
                    ],
                  },
                });
              })();
              return true;
            }
            if (msg.method === "session/set_config_option") {
              const p = msg.params as { configId?: string; value?: string };
              if (p.configId === "allow_all" && p.value) {
                currentPerm = p.value;
              }
              t.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  configOptions: [
                    {
                      id: "allow_all",
                      name: "Permissions",
                      currentValue: currentPerm,
                      options: [
                        { value: "off", name: "Manual" },
                        { value: "on", name: "Allow All" },
                      ],
                    },
                  ],
                },
              });
              return true;
            }
            return false;
          },
        });
        winTransports.push(t);
        return t;
      },
    });

    try {
      await winDriver.updateSessionConfig(winSessId, { permissionMode: "on" });
      const sendPromise = winDriver.sendMessage(winSessId, {
        text: "Windows wrapper Allow All turn",
      });
      await winLockWritten;

      // Concurrent snapshot during `session/load` while PID 4101 is not yet registered.
      const duringLoadSnap = await winDriver.getSession(winSessId);
      assert.strictEqual(
        duringLoadSnap?.lockState,
        "available",
        "wrapper startup must not be classified as externally locked while session/load is in flight",
      );

      releaseWinLoad?.();
      await sendPromise;
      assert.strictEqual(
        winTransports[0].sent.some(
          (m) =>
            m.method === "session/set_config_option" &&
            (m.params as { configId?: string })?.configId === "allow_all" &&
            (m.params as { value?: string })?.value === "on",
        ),
        true,
        "pending Allow All must survive concurrent snapshot during Windows .cmd wrapper session/load",
      );
      winTransports[0].resolvePrompt("end_turn");
    } finally {
      winDriver.dispose();
    }
  });

  test("CopilotDriver R9 regressions: post-load external lock aborts prompt, warm beforePrompt lock aborts prompt, delayed retirement still auto-drains SessionQueue, newer post-unlock Allow All survives retirement, and busy snapshot hides fork Allow All", async () => {
    const makeAllowAllOptions = (current: string) => [
      {
        id: "allow_all",
        name: "Permissions",
        currentValue: current,
        options: [
          { value: "off", name: "Manual" },
          { value: "on", name: "Allow All" },
        ],
      },
    ];

    // 1. Cold load external lock appearing during `session/load` must abort
    //    dispatch AFTER `afterLoad` instead of sending `session/prompt`, and
    //    must invalidate pending Allow All (`"on"`).
    const coldLockId = "dddddddd-dddd-4ddd-8ddd-dddddddddd01";
    const coldLockDir = await seedCopilotSession(
      tmpDir,
      coldLockId,
      workspaceDir,
    );
    const coldAlivePids = new Set<number>([6100, 6199]);
    let releaseColdLoad: (() => void) | undefined;
    let coldLoadStartedResolve: (() => void) | undefined;
    const coldLoadStarted = new Promise<void>((r) => {
      coldLoadStartedResolve = r;
    });
    const coldTransports: ScriptedAcpTransport[] = [];
    const coldDriver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      idleTimeoutMs: 60_000,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => coldAlivePids.has(pid),
      createTransport: () => {
        let currentPerm = "off";
        const t = new ScriptedAcpTransport({
          pid: 6100,
          onSend: (msg) => {
            if (msg.method === "session/load") {
              void (async () => {
                coldLoadStartedResolve?.();
                await new Promise<void>((r) => {
                  releaseColdLoad = r;
                });
                t.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { configOptions: makeAllowAllOptions(currentPerm) },
                });
              })();
              return true;
            }
            if (msg.method === "session/set_config_option") {
              const p = msg.params as { configId?: string; value?: string };
              if (p.configId === "allow_all" && p.value) {
                currentPerm = p.value;
              }
              t.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { configOptions: makeAllowAllOptions(currentPerm) },
              });
              return true;
            }
            return false;
          },
        });
        coldTransports.push(t);
        return t;
      },
    });
    try {
      await coldDriver.updateSessionConfig(coldLockId, {
        permissionMode: "on",
      });
      const sendPromise = coldDriver.sendMessage(coldLockId, {
        text: "Should abort when external CLI locks during load",
      });
      await coldLoadStarted;
      await fs.writeFile(path.join(coldLockDir, "inuse.6199.lock"), "", "utf8");
      releaseColdLoad?.();
      await assert.rejects(
        sendPromise,
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
      assert.strictEqual(
        coldTransports[0].sent.some((m) => m.method === "session/prompt"),
        false,
        "must not write session/prompt when an external CLI took ownership during session/load",
      );
      assert.strictEqual(
        (
          coldDriver as unknown as {
            pendingConfigOverrides: Map<string, Record<string, string>>;
          }
        ).pendingConfigOverrides.get(coldLockId)?.permissionMode,
        undefined,
        "external lock during load must invalidate pending Allow All",
      );
    } finally {
      coldDriver.dispose();
    }

    // 2. Warm `beforePrompt` external lock observed while settings flush is in
    //    flight marks `retireAfterTurn`, which must abort BEFORE `startPrompt`
    //    and retire the child cleanly.
    const warmLockId = "dddddddd-dddd-4ddd-8ddd-dddddddddd02";
    const warmLockDir = await seedCopilotSession(
      tmpDir,
      warmLockId,
      workspaceDir,
    );
    let warmExtAlive = false;
    let pauseWarmConfig = false;
    let warmConfigStartedResolve: (() => void) | undefined;
    const warmConfigStarted = new Promise<void>((r) => {
      warmConfigStartedResolve = r;
    });
    let releaseWarmConfig: (() => void) | undefined;
    const warmTransports: ScriptedAcpTransport[] = [];
    const warmDriver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      idleTimeoutMs: 60_000,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => (pid === 6299 ? warmExtAlive : pid === 6200),
      createTransport: () => {
        let currentPerm = "on";
        const t = new ScriptedAcpTransport({
          pid: 6200,
          onSend: (msg) => {
            if (msg.method === "session/load") {
              t.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { configOptions: makeAllowAllOptions(currentPerm) },
              });
              return true;
            }
            if (msg.method === "session/set_config_option") {
              const p = msg.params as { configId?: string; value?: string };
              if (p.configId === "allow_all" && p.value) {
                currentPerm = p.value;
              }
              const reply = () =>
                t.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { configOptions: makeAllowAllOptions(currentPerm) },
                });
              if (pauseWarmConfig) {
                pauseWarmConfig = false;
                void (async () => {
                  warmConfigStartedResolve?.();
                  await new Promise<void>((r) => {
                    releaseWarmConfig = r;
                  });
                  reply();
                })();
                return true;
              }
              reply();
              return true;
            }
            return false;
          },
        });
        warmTransports.push(t);
        return t;
      },
    });
    try {
      await warmDriver.sendMessage(warmLockId, { text: "Warm Turn 1" });
      await warmDriver.updateSessionConfig(warmLockId, {
        permissionMode: "off",
      });
      warmTransports[0].resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(warmTransports[0].closed, false);

      pauseWarmConfig = true;
      const turn2Promise = warmDriver.sendMessage(warmLockId, {
        text: "Warm Turn 2 interrupted during beforePrompt",
      });
      await warmConfigStarted;

      await fs.writeFile(path.join(warmLockDir, "inuse.6299.lock"), "", "utf8");
      warmExtAlive = true;
      const busySnap = await warmDriver.getSession(warmLockId);
      assert.strictEqual(busySnap?.lockState, "busy");

      releaseWarmConfig?.();
      await assert.rejects(
        turn2Promise,
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
      assert.strictEqual(
        warmTransports[0].sent.filter((m) => m.method === "session/prompt")
          .length,
        1,
        "warm beforePrompt observing external lock must abort before writing Turn 2 session/prompt",
      );
      assert.strictEqual(
        warmTransports[0].closed,
        true,
        "warm runtime observing external lock during beforePrompt must be retired",
      );
    } finally {
      warmDriver.dispose();
    }

    // 3. Busy snapshot hides elevated `forkExplicitMode: "on"` on an externally
    //    locked pre-turn fork while preserving the durable workspace.yaml marker.
    const forkBusyId = "dddddddd-dddd-4ddd-8ddd-dddddddddd04";
    const forkBusyDir = await seedCopilotSession(
      tmpDir,
      forkBusyId,
      workspaceDir,
    );
    await fs.writeFile(
      path.join(forkBusyDir, "workspace.yaml"),
      [
        `id: ${forkBusyId}`,
        `cwd: ${workspaceDir}`,
        `name: Fork Busy Test`,
        `podium_forked_from: copilot:${warmLockId}`,
        `podium_fork_safe_mode: off`,
        `podium_fork_explicit_mode: on`,
      ].join("\n") + "\n",
      "utf8",
    );
    await fs.writeFile(path.join(forkBusyDir, "inuse.6499.lock"), "", "utf8");
    const forkBusyDriver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => pid === 6499,
      createTransport: () => new ScriptedAcpTransport({ pid: 6400 }),
    });
    try {
      const snap = await forkBusyDriver.getSession(forkBusyId);
      assert.strictEqual(snap?.lockState, "busy");
      assert.strictEqual(
        snap?.config?.permissionMode,
        undefined,
        "busy snapshot must hide elevated forkExplicitMode while externally locked",
      );
      const yamlAfter = await fs.readFile(
        path.join(forkBusyDir, "workspace.yaml"),
        "utf8",
      );
      assert.ok(
        yamlAfter.includes("podium_fork_explicit_mode: on"),
        "busy snapshot filtering must not mutate durable workspace.yaml metadata",
      );
    } finally {
      forkBusyDriver.dispose();
    }
  });

  test("CopilotDriver R10 regressions (RC-76..RC-79): prepareIdleRelease preserves saved Manual, ambiguous Windows wrapper locks fail closed, cold/warm lock aborts keep model/effort without committing fork markers, and post-turn poll retirement delivers failure to SessionQueue", async () => {
    const makeRichOptions = (model: string, effort: string, perm: string) => [
      {
        id: "model",
        name: "Model",
        category: "model",
        currentValue: model,
        options: [
          { value: "claude-sonnet-4.6", name: "Claude Sonnet 4.6" },
          { value: "gpt-5.4", name: "GPT-5.4" },
        ],
      },
      {
        id: "reasoning_effort",
        name: "Reasoning Effort",
        category: "thought_level",
        currentValue: effort,
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
      {
        id: "allow_all",
        name: "Permissions",
        category: "mode",
        currentValue: perm,
        options: [
          { value: "off", name: "Manual" },
          { value: "on", name: "Allow All" },
        ],
      },
    ];

    // 1. RC-76: Idle child in Allow All ("on") with pending Manual ("off").
    //    External lock appears right before `sendMessage` -> `assertNotExternallyLocked`
    //    saves `"off"` into `idleConfigs`, then `prepareIdleRelease` runs on teardown.
    //    After unlock, next `sendMessage` MUST still replay `allow_all: "off"`.
    const rc76Id = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee01";
    const rc76Dir = await seedCopilotSession(tmpDir, rc76Id, workspaceDir);
    let rc76ExtAlive = false;
    const rc76Transports: ScriptedAcpTransport[] = [];
    const rc76Driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      idleTimeoutMs: 60_000,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => (pid === 7199 ? rc76ExtAlive : pid >= 7100),
      createTransport: () => {
        let currentPerm = "on";
        const t = new ScriptedAcpTransport({
          pid: 7100 + rc76Transports.length,
          onSend: (msg) => {
            if (msg.method === "session/load") {
              t.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  configOptions: makeRichOptions(
                    "claude-sonnet-4.6",
                    "high",
                    currentPerm,
                  ),
                },
              });
              return true;
            }
            if (msg.method === "session/set_config_option") {
              const p = msg.params as { configId?: string; value?: string };
              if (p.configId === "allow_all" && p.value) {
                currentPerm = p.value;
              }
              t.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  configOptions: makeRichOptions(
                    "claude-sonnet-4.6",
                    "high",
                    currentPerm,
                  ),
                },
              });
              return true;
            }
            return false;
          },
        });
        rc76Transports.push(t);
        return t;
      },
    });
    try {
      await rc76Driver.sendMessage(rc76Id, { text: "Turn 1 in Allow All" });
      await rc76Driver.updateSessionConfig(rc76Id, { permissionMode: "off" });
      rc76Transports[0].resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 25));
      assert.strictEqual(rc76Transports[0].closed, false);

      // Introduce the external lock AFTER `buildSessionSnapshot` has already
      // run (on the controller's `assertNotExternallyLocked` probe) so the
      // test exercises the exact `assertNotExternallyLocked` -> `prepareIdleRelease`
      // catch sequence rather than snapshot-driven teardown.
      const rc76Lock = path.join(rc76Dir, "inuse.7199.lock");
      let rc76LockProbes = 0;
      const origInspect = (
        rc76Driver as unknown as {
          inspectExternalLock: (
            id: string,
          ) => Promise<{ busy: boolean; externalPids: number[] }>;
        }
      ).inspectExternalLock.bind(rc76Driver);
      (
        rc76Driver as unknown as {
          inspectExternalLock: (
            id: string,
          ) => Promise<{ busy: boolean; externalPids: number[] }>;
        }
      ).inspectExternalLock = async (id: string) => {
        if (id === rc76Id) {
          rc76LockProbes += 1;
          if (rc76LockProbes === 2) {
            await fs.writeFile(rc76Lock, "", "utf8");
            rc76ExtAlive = true;
          }
        }
        return origInspect(id);
      };
      await assert.rejects(
        rc76Driver.sendMessage(rc76Id, { text: "Blocked by external lock" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
      assert.ok(
        rc76LockProbes >= 2,
        "external lock must be introduced on assertNotExternallyLocked after buildSessionSnapshot",
      );
      await new Promise((r) => setTimeout(r, 25));

      // Unlock and send again: replacement child MUST replay `allow_all: "off"`.
      rc76ExtAlive = false;
      await fs.unlink(rc76Lock);
      await rc76Driver.sendMessage(rc76Id, { text: "Turn 2 after unlock" });
      assert.strictEqual(rc76Transports.length, 2);
      assert.strictEqual(
        rc76Transports[1].sent.some(
          (m) =>
            m.method === "session/set_config_option" &&
            (m.params as { configId?: string })?.configId === "allow_all" &&
            (m.params as { value?: string })?.value === "off",
        ),
        true,
        "prepareIdleRelease after assertNotExternallyLocked must preserve saved Manual ('off') instead of forgetting it with live 'on'",
      );
      rc76Transports[1].resolvePrompt("end_turn");
    } finally {
      rc76Driver.dispose();
    }

    // 2. RC-77: Windows `.cmd` wrapper `session/load` with TWO new live lock
    //    PIDs (wrapper child + external terminal) MUST treat ownership as
    //    ambiguous, fail closed with `session_busy`, and write zero prompts.
    const rc77Id = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee02";
    const rc77Dir = await seedCopilotSession(tmpDir, rc77Id, workspaceDir);
    const rc77Transports: ScriptedAcpTransport[] = [];
    const rc77Driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      platform: "win32",
      idleTimeoutMs: 60_000,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => pid === 7201 || pid === 7299,
      createTransport: () => {
        const t = new ScriptedAcpTransport({
          pid: 7200,
          usesWindowsCmdWrapper: true,
          onSend: (msg) => {
            if (msg.method === "session/load") {
              void (async () => {
                await fs.writeFile(
                  path.join(rc77Dir, "inuse.7201.lock"),
                  "",
                  "utf8",
                );
                await fs.writeFile(
                  path.join(rc77Dir, "inuse.7299.lock"),
                  "",
                  "utf8",
                );
                t.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    configOptions: makeRichOptions(
                      "claude-sonnet-4.6",
                      "high",
                      "off",
                    ),
                  },
                });
              })();
              return true;
            }
            return false;
          },
        });
        rc77Transports.push(t);
        return t;
      },
    });
    try {
      await assert.rejects(
        rc77Driver.sendMessage(rc77Id, {
          text: "Ambiguous Windows wrapper lock",
        }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
      assert.strictEqual(
        rc77Transports[0].sent.some((m) => m.method === "session/prompt"),
        false,
        "ambiguous multiple live lock PIDs on Windows wrapper load must not dispatch session/prompt",
      );
    } finally {
      rc77Driver.dispose();
    }

    // 3. RC-78 (cold + warm):
    //    (a) Cold pre-turn fork with pending `{ model, effort, permissionMode: "on" }`
    //        where an external lock appears during config replay MUST reject with
    //        `session_busy`, MUST NOT write `podium_fork_explicit_mode: on` to
    //        workspace.yaml, and MUST preserve pending `model`/`effort` while
    //        clearing elevated `"on"`.
    const rc78ColdId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee03";
    const rc78ColdDir = await seedCopilotSession(
      tmpDir,
      rc78ColdId,
      workspaceDir,
    );
    const wsId = await captureDirectoryIdentity(workspaceDir);
    const rc78YamlPath = path.join(rc78ColdDir, "workspace.yaml");
    await fs.writeFile(
      rc78YamlPath,
      [
        `id: ${rc78ColdId}`,
        `cwd: ${workspaceDir}`,
        `name: RC78 Cold Fork`,
        `podium_forked_from: copilot:${rc76Id}`,
        `podium_fork_safe_mode: off`,
        `podium_fork_cwd_dev: ${wsId.dev}`,
        `podium_fork_cwd_ino: ${wsId.ino}`,
      ].join("\n") + "\n",
      "utf8",
    );
    let rc78ColdExtAlive = false;
    const rc78ColdTransports: ScriptedAcpTransport[] = [];
    const rc78ColdDriver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      idleTimeoutMs: 60_000,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => (pid === 7399 ? rc78ColdExtAlive : pid === 7300),
      createTransport: () => {
        let model = "claude-sonnet-4.6";
        let effort = "high";
        let perm = "off";
        const t = new ScriptedAcpTransport({
          pid: 7300 + rc78ColdTransports.length,
          onSend: (msg) => {
            if (msg.method === "session/load") {
              t.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { configOptions: makeRichOptions(model, effort, perm) },
              });
              return true;
            }
            if (msg.method === "session/set_config_option") {
              const p = msg.params as { configId?: string; value?: string };
              if (p.configId === "model" && p.value) {
                model = p.value;
              } else if (p.configId === "reasoning_effort" && p.value) {
                effort = p.value;
              } else if (p.configId === "allow_all" && p.value) {
                perm = p.value;
                // Simulate external CLI locking the session mid-config replay.
                void (async () => {
                  await fs.writeFile(
                    path.join(rc78ColdDir, "inuse.7399.lock"),
                    "",
                    "utf8",
                  );
                  rc78ColdExtAlive = true;
                  t.emit({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: {
                      configOptions: makeRichOptions(model, effort, perm),
                    },
                  });
                })();
                return true;
              }
              t.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { configOptions: makeRichOptions(model, effort, perm) },
              });
              return true;
            }
            return false;
          },
        });
        rc78ColdTransports.push(t);
        return t;
      },
    });
    try {
      // Seed pending overrides directly (simulating mid-turn / deferred edits
      // before disk persistence, or cold override before replay).
      (
        rc78ColdDriver as unknown as {
          pendingConfigOverrides: Map<string, Record<string, string>>;
        }
      ).pendingConfigOverrides.set(rc78ColdId, {
        model: "gpt-5.4",
        effort: "low",
        permissionMode: "on",
      });
      await assert.rejects(
        rc78ColdDriver.sendMessage(rc78ColdId, {
          text: "Cold fork aborted by external lock",
        }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
      assert.strictEqual(
        rc78ColdTransports[0].sent.some((m) => m.method === "session/prompt"),
        false,
        "aborted cold load must not dispatch session/prompt",
      );
      const yamlAfterAbort = await fs.readFile(rc78YamlPath, "utf8");
      assert.strictEqual(
        yamlAfterAbort.includes("podium_fork_explicit_mode"),
        false,
        "cold load aborted by external lock must NOT commit podium_fork_explicit_mode to workspace.yaml",
      );
      const remainingCold = (
        rc78ColdDriver as unknown as {
          pendingConfigOverrides: Map<string, Record<string, string>>;
        }
      ).pendingConfigOverrides.get(rc78ColdId);
      assert.strictEqual(remainingCold?.model, "gpt-5.4");
      assert.strictEqual(remainingCold?.effort, "low");
      assert.strictEqual(remainingCold?.permissionMode, undefined);
    } finally {
      rc78ColdDriver.dispose();
    }

    //    (b) Warm `beforePrompt` where an external lock appears during deferred
    //        config RPC WITHOUT any `getSession` snapshot MUST actively probe,
    //        reject with `session_busy`, retire the warm child, write zero
    //        Turn 2 prompts, and preserve pending `model`/`effort`.
    const rc78WarmId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee04";
    const rc78WarmDir = await seedCopilotSession(
      tmpDir,
      rc78WarmId,
      workspaceDir,
    );
    let rc78WarmExtAlive = false;
    const rc78WarmTransports: ScriptedAcpTransport[] = [];
    const rc78WarmDriver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      idleTimeoutMs: 60_000,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => (pid === 7499 ? rc78WarmExtAlive : pid === 7400),
      createTransport: () => {
        let model = "claude-sonnet-4.6";
        let effort = "high";
        let perm = "off";
        const t = new ScriptedAcpTransport({
          pid: 7400,
          onSend: (msg) => {
            if (msg.method === "session/load") {
              t.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { configOptions: makeRichOptions(model, effort, perm) },
              });
              return true;
            }
            if (msg.method === "session/set_config_option") {
              const p = msg.params as { configId?: string; value?: string };
              if (p.configId === "model" && p.value) {
                model = p.value;
                void (async () => {
                  // External CLI acquires lock during `beforePrompt` RPC without
                  // any concurrent `getSession` snapshot.
                  await fs.writeFile(
                    path.join(rc78WarmDir, "inuse.7499.lock"),
                    "",
                    "utf8",
                  );
                  rc78WarmExtAlive = true;
                  t.emit({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: {
                      configOptions: makeRichOptions(model, effort, perm),
                    },
                  });
                })();
                return true;
              }
              if (p.configId === "reasoning_effort" && p.value) {
                effort = p.value;
              } else if (p.configId === "allow_all" && p.value) {
                perm = p.value;
              }
              t.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { configOptions: makeRichOptions(model, effort, perm) },
              });
              return true;
            }
            return false;
          },
        });
        rc78WarmTransports.push(t);
        return t;
      },
    });
    try {
      await rc78WarmDriver.sendMessage(rc78WarmId, { text: "Warm Turn 1" });
      await rc78WarmDriver.updateSessionConfig(rc78WarmId, {
        model: "gpt-5.4",
        effort: "low",
        permissionMode: "on",
      });
      rc78WarmTransports[0].resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 25));

      await assert.rejects(
        rc78WarmDriver.sendMessage(rc78WarmId, {
          text: "Warm Turn 2 without snapshot",
        }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
      assert.strictEqual(
        rc78WarmTransports[0].sent.filter((m) => m.method === "session/prompt")
          .length,
        1,
        "warm beforePrompt active lock probe must abort before writing Turn 2 session/prompt even without getSession",
      );
      assert.strictEqual(rc78WarmTransports[0].closed, true);
      const remainingWarm = (
        rc78WarmDriver as unknown as {
          pendingConfigOverrides: Map<string, Record<string, string>>;
        }
      ).pendingConfigOverrides.get(rc78WarmId);
      assert.strictEqual(remainingWarm?.model, "gpt-5.4");
      assert.strictEqual(remainingWarm?.effort, "low");
      assert.strictEqual(remainingWarm?.permissionMode, undefined);
    } finally {
      rc78WarmDriver.dispose();
    }

    // 4. RC-79: Busy snapshot during post-turn `onPollDisk` on a FAILED turn
    //    must defer teardown to completion (not evict early) and MUST deliver
    //    the `{ outcome: "failed" }` event to `SessionQueueManager` so the
    //    queue pauses with `pauseReason: "turn_failed"`.
    const rc79Id = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee05";
    const rc79Dir = await seedCopilotSession(tmpDir, rc79Id, workspaceDir);
    const rc79SessionKey = `copilot:${rc79Id}`;
    let rc79ExtAlive = false;
    let pollStartedResolve!: () => void;
    const pollStarted = new Promise<void>((resolve) => {
      pollStartedResolve = resolve;
    });
    let releasePoll!: () => void;
    const pollGate = new Promise<void>((resolve) => {
      releasePoll = resolve;
    });
    let pauseNextPoll = false;
    const rc79Transports: ScriptedAcpTransport[] = [];
    const rc79Driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      idleTimeoutMs: 60_000,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => (pid === 7599 ? rc79ExtAlive : pid === 7500),
      createTransport: () => {
        const t = new ScriptedAcpTransport({
          pid: 7500,
          onSend: (msg) => {
            if (msg.method === "session/load") {
              t.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  configOptions: makeRichOptions(
                    "claude-sonnet-4.6",
                    "high",
                    "off",
                  ),
                },
              });
              return true;
            }
            return false;
          },
        });
        rc79Transports.push(t);
        return t;
      },
    });
    const origPoll = (
      rc79Driver as unknown as {
        pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
      }
    ).pollSessionTail.bind(rc79Driver);
    (
      rc79Driver as unknown as {
        pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
      }
    ).pollSessionTail = async (id: string, emit: boolean) => {
      if (id === rc79Id && pauseNextPoll) {
        pauseNextPoll = false;
        pollStartedResolve();
        await pollGate;
      }
      return origPoll(id, emit);
    };
    const rc79QueueDir = await fs.mkdtemp(
      path.join(tmpDir, "copilot-r10-queue-"),
    );
    const rc79Queue = new SessionQueueManager({
      store: new PodiumQueueStore(rc79QueueDir),
      deps: {
        getSession: async (sid) =>
          sid === rc79SessionKey ? rc79Driver.getSession(rc79Id) : undefined,
        getPendingInteractions: (sid) =>
          sid === rc79SessionKey
            ? rc79Driver.getPendingInteractions(rc79Id)
            : [],
        hasActiveManagedTurn: (sid) =>
          sid === rc79SessionKey
            ? rc79Driver.hasActiveManagedTurn(rc79Id)
            : false,
        sendMessage: async (_sid, input) =>
          rc79Driver.sendMessage(rc79Id, input),
        interruptTurnDriver: async () => rc79Driver.interruptTurn(rc79Id),
        emitQueueState: () => {},
      },
    });
    const rc79Outcomes: string[] = [];
    rc79Driver.setOnTurnFinished((ev) => {
      if (ev.nativeId === rc79Id) {
        rc79Outcomes.push(ev.outcome);
        rc79Queue.handleTurnFinished(rc79SessionKey, ev);
      }
    });
    try {
      await rc79Queue.arm(23333);
      await rc79Driver.sendMessage(rc79Id, { text: "Failing Turn 1" });
      await rc79Queue.enqueueMessage(rc79SessionKey, {
        text: "Queued Turn 2 must pause on Turn 1 failure",
      });

      pauseNextPoll = true;
      rc79Transports[0].rejectPrompt(-32000, "model rate limited");
      await pollStarted;

      // External lock observed DURING post-turn `onPollDisk`.
      await fs.writeFile(path.join(rc79Dir, "inuse.7599.lock"), "", "utf8");
      rc79ExtAlive = true;
      const busySnap = await rc79Driver.getSession(rc79Id);
      assert.strictEqual(busySnap?.lockState, "busy");
      assert.strictEqual(
        rc79Transports[0].closed,
        false,
        "busy snapshot during post-turn onPollDisk must not evict mid-completion",
      );

      releasePoll();
      for (let i = 0; i < 60; i++) {
        if (rc79Outcomes.length > 0) {
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.deepStrictEqual(
        rc79Outcomes,
        ["failed"],
        "failed turn must deliver outcome='failed' exactly once",
      );
      const qState = await rc79Queue.getSessionQueue(rc79SessionKey);
      assert.strictEqual(qState.paused, true);
      assert.strictEqual(qState.pauseReason, "turn_failed");
    } finally {
      releasePoll();
      rc79Queue.disarm();
      await rc79Queue.waitForIdleAndRelease();
      rc79Driver.dispose();
    }
  });

  test("CopilotDriver R11 regressions (RC-82..RC-86): New Chat ambiguous Windows wrapper lock fails closed, warm post-disk lock probe aborts and rolls back fork marker, revert during lock probe rolls back fork marker, per-turn finish state does not suppress Turn 2, and Stop + child exit reports 'interrupted'", async () => {
    const makeOpts = (perm: string) => [
      {
        id: "allow_all",
        name: "Permissions",
        category: "mode",
        currentValue: perm,
        options: [
          { value: "off", name: "Manual" },
          { value: "on", name: "Allow All" },
        ],
      },
    ];

    // 1. RC-82: Windows `.cmd` wrapper `createSession` (`session/new`) with TWO
    //    live lock PIDs in the startup window MUST fail closed with `session_busy`
    //    and write zero `session/prompt`.
    const newChatId = "ffffffff-ffff-4fff-8fff-ffffffffff01";
    const newChatDir = path.join(tmpDir, "session-state", newChatId);
    await fs.mkdir(newChatDir, { recursive: true });
    const createTransports: ScriptedAcpTransport[] = [];
    const createDriver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => pid === 8101 || pid === 8199,
      createTransport: () => {
        const t = new ScriptedAcpTransport({
          pid: 8100,
          usesWindowsCmdWrapper: true,
          onSend: (msg) => {
            if (msg.method === "session/new") {
              void (async () => {
                await fs.writeFile(
                  path.join(newChatDir, "inuse.8101.lock"),
                  "",
                  "utf8",
                );
                await fs.writeFile(
                  path.join(newChatDir, "inuse.8199.lock"),
                  "",
                  "utf8",
                );
                t.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    sessionId: newChatId,
                    configOptions: makeOpts("off"),
                  },
                });
              })();
              return true;
            }
            return false;
          },
        });
        createTransports.push(t);
        return t;
      },
    });
    try {
      await assert.rejects(
        createDriver.createSession({
          cwd: workspaceDir,
          text: "Ambiguous New Chat lock",
        }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
      assert.strictEqual(
        createTransports[0].sent.some((m) => m.method === "session/prompt"),
        false,
        "New Chat with ambiguous Windows wrapper lock PIDs must not write session/prompt",
      );
    } finally {
      createDriver.dispose();
    }

    // 2. RC-83 & RC-84: Cold pre-turn fork where a trailing `session/update`
    //    reverts `allow_all` from `"on"` back to `"off"` DURING the pre-commit
    //    ownership probe MUST abort before writing `podium_fork_explicit_mode: on`
    //    (and even if reverted during disk I/O, rolls back `workspace.yaml`).
    const revertId = "ffffffff-ffff-4fff-8fff-ffffffffff02";
    const revertDir = await seedCopilotSession(tmpDir, revertId, workspaceDir);
    const wsId = await captureDirectoryIdentity(workspaceDir);
    const revertYamlPath = path.join(revertDir, "workspace.yaml");
    await fs.writeFile(
      revertYamlPath,
      [
        `id: ${revertId}`,
        `cwd: ${workspaceDir}`,
        `name: RC84 Revert Fork`,
        `podium_forked_from: copilot:${newChatId}`,
        `podium_fork_safe_mode: off`,
        `podium_fork_cwd_dev: ${wsId.dev}`,
        `podium_fork_cwd_ino: ${wsId.ino}`,
      ].join("\n") + "\n",
      "utf8",
    );
    const revertTransports: ScriptedAcpTransport[] = [];
    const revertDriver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => pid === 8200,
      createTransport: () => {
        let perm = "off";
        const t = new ScriptedAcpTransport({
          pid: 8200,
          onSend: (msg) => {
            if (msg.method === "session/load") {
              t.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { configOptions: makeOpts(perm) },
              });
              return true;
            }
            if (msg.method === "session/set_config_option") {
              const p = msg.params as { configId?: string; value?: string };
              if (p.configId === "allow_all" && p.value) {
                perm = p.value;
              }
              t.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { configOptions: makeOpts(perm) },
              });
              return true;
            }
            return false;
          },
        });
        revertTransports.push(t);
        return t;
      },
    });
    let revertInspectCalls = 0;
    const origRevertInspect = (
      revertDriver as unknown as {
        inspectExternalLock: (
          id: string,
        ) => Promise<{ busy: boolean; externalPids: number[] }>;
      }
    ).inspectExternalLock.bind(revertDriver);
    (
      revertDriver as unknown as {
        inspectExternalLock: (
          id: string,
        ) => Promise<{ busy: boolean; externalPids: number[] }>;
      }
    ).inspectExternalLock = async (id: string) => {
      const res = await origRevertInspect(id);
      if (id === revertId) {
        revertInspectCalls += 1;
        // 1: buildSessionSnapshot, 2: controller assertNotExternallyLocked,
        // 3: spawnAndLoadRuntime assertNotExternallyLocked, 4: afterLoad postLoadLock,
        // 5: afterLoad preCommitLock (only for pre-turn forks) -> inject trailing revert!
        if (revertInspectCalls === 5) {
          revertTransports[0].emit({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: revertId,
              update: {
                sessionUpdate: "config_option_update",
                configOptions: makeOpts("off"),
              },
            },
          });
        }
      }
      return res;
    };
    try {
      (
        revertDriver as unknown as {
          pendingConfigOverrides: Map<string, Record<string, string>>;
        }
      ).pendingConfigOverrides.set(revertId, { permissionMode: "on" });
      await assert.rejects(
        revertDriver.sendMessage(revertId, { text: "Reverted during probe" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      const yamlAfterRevert = await fs.readFile(revertYamlPath, "utf8");
      assert.strictEqual(
        yamlAfterRevert.includes("podium_fork_explicit_mode"),
        false,
        "trailing permission revert during lock probe must not persist podium_fork_explicit_mode: on",
      );
      assert.strictEqual(
        revertTransports[0].sent.some((m) => m.method === "session/prompt"),
        false,
      );
    } finally {
      revertDriver.dispose();
    }

    // 3. RC-83: Warm `beforePrompt` where an external lock appears DURING the
    //    final `pollSessionTail` await (after the pre-commit probe) MUST abort
    //    via the post-disk lock probe and write zero Turn 2 `session/prompt`.
    const postDiskId = "ffffffff-ffff-4fff-8fff-ffffffffff03";
    const postDiskDir = await seedCopilotSession(
      tmpDir,
      postDiskId,
      workspaceDir,
    );
    let postDiskExtAlive = false;
    let injectLockOnNextPoll = false;
    const postDiskTransports: ScriptedAcpTransport[] = [];
    const postDiskDriver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      idleTimeoutMs: 60_000,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => (pid === 8399 ? postDiskExtAlive : pid === 8300),
      createTransport: () => {
        let perm = "off";
        const t = new ScriptedAcpTransport({
          pid: 8300,
          onSend: (msg) => {
            if (msg.method === "session/load") {
              t.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { configOptions: makeOpts(perm) },
              });
              return true;
            }
            if (msg.method === "session/set_config_option") {
              const p = msg.params as { configId?: string; value?: string };
              if (p.configId === "allow_all" && p.value) {
                perm = p.value;
              }
              injectLockOnNextPoll = true;
              t.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { configOptions: makeOpts(perm) },
              });
              return true;
            }
            return false;
          },
        });
        postDiskTransports.push(t);
        return t;
      },
    });
    const origPostDiskPoll = (
      postDiskDriver as unknown as {
        pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
      }
    ).pollSessionTail.bind(postDiskDriver);
    (
      postDiskDriver as unknown as {
        pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
      }
    ).pollSessionTail = async (id: string, emit: boolean) => {
      const res = await origPostDiskPoll(id, emit);
      if (id === postDiskId && injectLockOnNextPoll) {
        injectLockOnNextPoll = false;
        await fs.writeFile(
          path.join(postDiskDir, "inuse.8399.lock"),
          "",
          "utf8",
        );
        postDiskExtAlive = true;
      }
      return res;
    };
    try {
      await postDiskDriver.sendMessage(postDiskId, { text: "Turn 1" });
      await postDiskDriver.updateSessionConfig(postDiskId, {
        permissionMode: "on",
      });
      postDiskTransports[0].resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 25));

      await assert.rejects(
        postDiskDriver.sendMessage(postDiskId, {
          text: "Turn 2 blocked after tail poll",
        }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
      assert.strictEqual(
        postDiskTransports[0].sent.filter((m) => m.method === "session/prompt")
          .length,
        1,
        "external lock appearing during warm beforePrompt tail poll must abort before Turn 2 session/prompt",
      );
      assert.strictEqual(postDiskTransports[0].closed, true);
    } finally {
      postDiskDriver.dispose();
    }

    // 4. RC-85 & RC-86:
    //    (a) Even if Turn 2 starts on the SAME warm runtime while Turn 1 is
    //        still awaiting `onSessionChanged`, per-turn `activeTurnFinish`
    //        ensures Turn 1's completion event does NOT suppress Turn 2's
    //        finish event (both fire exactly once).
    //    (b) Clicking Stop (`interruptTurn`) followed by an abrupt child exit
    //        MUST report `outcome: "interrupted"` (NOT `"failed"`) exactly once.
    const finishId = "ffffffff-ffff-4fff-8fff-ffffffffff04";
    await seedCopilotSession(tmpDir, finishId, workspaceDir);
    const finishTransports: ScriptedAcpTransport[] = [];
    const finishEvents: Array<{ outcome: string; reason?: string }> = [];
    let emitGateResolve: (() => void) | undefined;
    let holdNextSessionChanged = false;
    let sessionChangedHeldResolve: (() => void) | undefined;
    const sessionChangedHeld = new Promise<void>((resolve) => {
      sessionChangedHeldResolve = resolve;
    });

    const controller = new AcpManagedSessionController({
      agentId: "copilot",
      displayName: "GitHub Copilot",
      busyLockReason: "busy",
      idleTimeoutMs: 60_000,
      createClient: (_id, _cwd, callbacks) => {
        const t = new ScriptedAcpTransport({
          pid: 8400 + finishTransports.length,
        });
        finishTransports.push(t);
        return new AcpClient({ label: "copilot", transport: t, ...callbacks });
      },
      assertNotExternallyLocked: async () => {},
      onPollDisk: async () => true,
      onSessionChanged: async () => {
        if (holdNextSessionChanged) {
          holdNextSessionChanged = false;
          sessionChangedHeldResolve?.();
          await new Promise<void>((resolve) => {
            emitGateResolve = resolve;
          });
        }
      },
      onRuntimeClosed: async () => {
        // Delay `onRuntimeClosed` by a tick so `promptPromise.catch` runs
        // before `handleUnexpectedClose`'s `notifyClose` settles (reproducing RC-86).
        await new Promise((r) => setTimeout(r, 20));
      },
      onStreamEvent: () => {},
      onTurnFinished: (ev) => {
        finishEvents.push({ outcome: ev.outcome, reason: ev.reason });
      },
    });
    try {
      await controller.sendMessage(finishId, workspaceDir, { text: "Turn 1" });
      holdNextSessionChanged = true;
      finishTransports[0].resolvePrompt("end_turn");
      await sessionChangedHeld;

      // Start Turn 2 while Turn 1 is still awaiting `onSessionChanged`:
      // Turn 1's per-turn finish state must NOT suppress Turn 2's finish event.
      await controller.sendMessage(finishId, workspaceDir, { text: "Turn 2" });
      emitGateResolve?.();
      for (let i = 0; i < 40 && finishEvents.length < 1; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.strictEqual(finishEvents.length, 1);
      assert.strictEqual(finishEvents[0].outcome, "completed");

      // Now finish Turn 2: its completion MUST still fire (not suppressed by Turn 1).
      finishTransports[0].resolvePrompt("end_turn");
      for (let i = 0; i < 40 && finishEvents.length < 2; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.strictEqual(finishEvents.length, 2);
      assert.strictEqual(finishEvents[1].outcome, "completed");

      // Turn 3 starts on the same warm runtime, user clicks Stop, then child
      // crashes before replying to `session/prompt`.
      await controller.sendMessage(finishId, workspaceDir, { text: "Turn 3" });
      await controller.interruptTurn(finishId);
      finishTransports[0].simulateCrash("SIGTERM");
      for (let i = 0; i < 40 && finishEvents.length < 3; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      await new Promise((r) => setTimeout(r, 40));
      assert.strictEqual(
        finishEvents.length,
        3,
        "Stop + child exit must fire onTurnFinished exactly once for Turn 3",
      );
      assert.strictEqual(
        finishEvents[2].outcome,
        "interrupted",
        "Stop followed by abrupt child exit must report 'interrupted', not 'failed'",
      );
    } finally {
      emitGateResolve?.();
      controller.dispose();
    }
  });

  test("CopilotDriver R12 regressions: send-time upgrades never write workspace.yaml, downgrades persist without rollback, idle PATCH revert never writes workspace.yaml, turn-identity/close-race guards, and strict failed->completed turn finish order", async () => {
    const workspaceDir = path.join(tmpDir, "workspace-r12");
    await fs.mkdir(workspaceDir, { recursive: true });
    const wsId = await captureDirectoryIdentity(workspaceDir);

    const makeOpts = (perm: string, model = "gpt-5") => [
      {
        id: "model",
        name: "Model",
        category: "model",
        currentValue: model,
        options: [
          { value: "gpt-5", name: "GPT-5" },
          { value: "claude-sonnet-4", name: "Claude Sonnet 4" },
        ],
      },
      {
        id: "allow_all",
        name: "Allow All",
        category: "mode",
        currentValue: perm,
        options: [
          { value: "off", name: "Manual" },
          { value: "on", name: "Allow All" },
        ],
      },
    ];

    const seedFork = async (
      id: string,
      explicitMode?: string,
    ): Promise<{ dir: string; yamlPath: string }> => {
      const dir = await seedCopilotSession(tmpDir, id, workspaceDir);
      const yamlPath = path.join(dir, "workspace.yaml");
      const lines = [
        `id: ${id}`,
        `cwd: ${workspaceDir}`,
        `name: R12 Fork ${id.slice(-2)}`,
        `podium_forked_from: copilot:parent-r12`,
        `podium_fork_safe_mode: off`,
        ...(explicitMode !== undefined
          ? [`podium_fork_explicit_mode: ${explicitMode}`]
          : []),
        `podium_fork_cwd_dev: ${wsId.dev}`,
        `podium_fork_cwd_ino: ${wsId.ino}`,
      ];
      await fs.writeFile(yamlPath, `${lines.join("\n")}\n`, "utf8");
      return { dir, yamlPath };
    };

    // 1. Send-time upgrade (`undefined` -> `"on"`) on a pre-turn fork NEVER
    //    writes `podium_fork_explicit_mode: on` to `workspace.yaml`, so an
    //    aborted/locked send falls back cleanly to `"off"` without rollback.
    const upId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee01";
    const { dir: upDir, yamlPath: upYamlPath } = await seedFork(upId);
    let upExtAlive = false;
    const upTransports: ScriptedAcpTransport[] = [];
    const upDriver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => (pid === 8599 ? upExtAlive : pid === 8501),
      createTransport: () => {
        let perm = "off";
        const t = new ScriptedAcpTransport({
          pid: 8501,
          onSend: (msg) => {
            if (msg.method === "session/load") {
              t.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { configOptions: makeOpts(perm) },
              });
              return true;
            }
            if (msg.method === "session/set_config_option") {
              const p = msg.params as { configId?: string; value?: string };
              if (p.configId === "allow_all" && p.value) {
                perm = p.value;
              }
              t.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { configOptions: makeOpts(perm) },
              });
              return true;
            }
            return false;
          },
        });
        upTransports.push(t);
        return t;
      },
    });
    const origUpPoll = (
      upDriver as unknown as {
        pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
      }
    ).pollSessionTail.bind(upDriver);
    let upInjectLockOnce = true;
    (
      upDriver as unknown as {
        pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
      }
    ).pollSessionTail = async (id: string, emit: boolean) => {
      const res = await origUpPoll(id, emit);
      if (id === upId && upTransports.length > 0 && upInjectLockOnce) {
        upInjectLockOnce = false;
        await fs.writeFile(path.join(upDir, "inuse.8599.lock"), "", "utf8");
        upExtAlive = true;
      }
      return res;
    };
    try {
      (
        upDriver as unknown as {
          pendingConfigOverrides: Map<string, Record<string, string>>;
        }
      ).pendingConfigOverrides.set(upId, { permissionMode: "on" });
      await assert.rejects(
        upDriver.sendMessage(upId, { text: "Send-time upgrade aborted" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
      const upYamlAfter = await fs.readFile(upYamlPath, "utf8");
      assert.strictEqual(
        upYamlAfter.includes("podium_fork_explicit_mode"),
        false,
        "send-time upgrade must never write podium_fork_explicit_mode to workspace.yaml",
      );
    } finally {
      upDriver.dispose();
    }

    // 2. Downgrade preservation: cold fork downgrade (`"on"` -> `"off"`) where
    //    an external lock appears right after writing `"off"` keeps `"off"` on disk.
    const downId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee02";
    const { dir: downDir, yamlPath: downYamlPath } = await seedFork(
      downId,
      "on",
    );
    let downExtAlive = false;
    const downDriver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => (pid === 8699 ? downExtAlive : pid === 8601),
      createTransport: () => {
        let perm = "on";
        const t = new ScriptedAcpTransport({
          pid: 8601,
          onSend: (msg) => {
            if (msg.method === "session/load") {
              t.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { configOptions: makeOpts(perm) },
              });
              return true;
            }
            if (msg.method === "session/set_config_option") {
              const p = msg.params as { configId?: string; value?: string };
              if (p.configId === "allow_all" && p.value) {
                perm = p.value;
              }
              t.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { configOptions: makeOpts(perm) },
              });
              return true;
            }
            return false;
          },
        });
        return t;
      },
    });
    const origDownPersist = (
      downDriver as unknown as {
        persistCopilotForkExplicitMode: (
          id: string,
          mode: string,
        ) => Promise<void>;
      }
    ).persistCopilotForkExplicitMode.bind(downDriver);
    let downInjectOnce = true;
    (
      downDriver as unknown as {
        persistCopilotForkExplicitMode: (
          id: string,
          mode: string,
        ) => Promise<void>;
      }
    ).persistCopilotForkExplicitMode = async (id: string, mode: string) => {
      await origDownPersist(id, mode);
      if (id === downId && mode === "off" && downInjectOnce) {
        downInjectOnce = false;
        await fs.writeFile(path.join(downDir, "inuse.8699.lock"), "", "utf8");
        downExtAlive = true;
      }
    };
    try {
      (
        downDriver as unknown as {
          pendingConfigOverrides: Map<string, Record<string, string>>;
        }
      ).pendingConfigOverrides.set(downId, { permissionMode: "off" });
      await assert.rejects(
        downDriver.sendMessage(downId, { text: "Downgrade aborted" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
      const downYamlAfter = await fs.readFile(downYamlPath, "utf8");
      assert.strictEqual(
        parseCopilotWorkspaceYaml(downYamlAfter).forkExplicitMode,
        "off",
        "restrictive 'off' downgrade must remain persisted on disk",
      );
    } finally {
      downDriver.dispose();
    }

    // 3. RC-89 (persist-last ordering): Idle model PATCH flushing a deferred
    //    `permissionMode: "on"` on a pre-turn fork where a trailing
    //    `session/update` reverts `allow_all` to `"off"` during `pollSessionTail`
    //    (BEFORE fork persistence) rejects with `unsupported` and NEVER writes
    //    `podium_fork_explicit_mode: on` to `workspace.yaml`.
    const patchId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee04";
    const { yamlPath: patchYamlPath } = await seedFork(patchId);
    const patchTransports: ScriptedAcpTransport[] = [];
    const patchDriver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      idleTimeoutMs: 60_000,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => pid === 8801,
      createTransport: () => {
        let perm = "off";
        let model = "gpt-5";
        const t = new ScriptedAcpTransport({
          pid: 8801,
          onSend: (msg) => {
            if (msg.method === "session/load") {
              t.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { configOptions: makeOpts(perm, model) },
              });
              return true;
            }
            if (msg.method === "session/set_config_option") {
              const p = msg.params as { configId?: string; value?: string };
              if (p.configId === "allow_all" && p.value) {
                perm = p.value;
              }
              if (p.configId === "model" && p.value) {
                model = p.value;
              }
              t.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { configOptions: makeOpts(perm, model) },
              });
              return true;
            }
            return false;
          },
        });
        patchTransports.push(t);
        return t;
      },
    });
    const origPatchPoll = (
      patchDriver as unknown as {
        pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
      }
    ).pollSessionTail.bind(patchDriver);
    let patchRevertArmed = false;
    (
      patchDriver as unknown as {
        pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
      }
    ).pollSessionTail = async (id: string, emit: boolean) => {
      const res = await origPatchPoll(id, emit);
      if (id === patchId && patchRevertArmed) {
        patchRevertArmed = false;
        patchTransports[0].emit({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: patchId,
            update: {
              sessionUpdate: "config_option_update",
              configOptions: makeOpts("off", "claude-sonnet-4"),
            },
          },
        });
      }
      return res;
    };
    try {
      await patchDriver.sendMessage(patchId, { text: "Turn 1 on fork" });
      await patchDriver.updateSessionConfig(patchId, { permissionMode: "on" });
      patchTransports[0].resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 25));

      patchRevertArmed = true;
      await assert.rejects(
        patchDriver.updateSessionConfig(patchId, {
          model: "claude-sonnet-4",
        }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      const patchYamlAfter = await fs.readFile(patchYamlPath, "utf8");
      assert.strictEqual(
        patchYamlAfter.includes("podium_fork_explicit_mode"),
        false,
        "rejected idle model PATCH must never write podium_fork_explicit_mode: on",
      );
    } finally {
      patchDriver.dispose();
    }

    // 4. RC-90 + Codex R13 Important #1:
    //    `onTurnFinished` fires synchronously before `await onSessionChanged`, so
    //    even if Turn 1 fails and stalls inside `onSessionChanged` while Turn 2
    //    starts and completes quickly, `onTurnFinished` fires in strict order
    //    `["failed", "completed"]`, and Turn 1's `finally` never clears Turn 2's
    //    `completingTurn` guard.
    const rc90Id = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee05";
    await seedCopilotSession(tmpDir, rc90Id, workspaceDir);
    const rc90Transports: ScriptedAcpTransport[] = [];
    const rc90Events: Array<{ outcome: string }> = [];
    let holdTurn1SessionChanged = false;
    let turn1SessionChangedHeldResolve: (() => void) | undefined;
    const turn1SessionChangedHeld = new Promise<void>((r) => {
      turn1SessionChangedHeldResolve = r;
    });
    let releaseTurn1SessionChanged: (() => void) | undefined;
    let holdTurn2PollDisk = false;
    let turn2PollDiskHeldResolve: (() => void) | undefined;
    const turn2PollDiskHeld = new Promise<void>((r) => {
      turn2PollDiskHeldResolve = r;
    });
    let releaseTurn2PollDisk: (() => void) | undefined;

    const rc90Controller = new AcpManagedSessionController({
      agentId: "copilot",
      displayName: "GitHub Copilot",
      busyLockReason: "busy",
      idleTimeoutMs: 60_000,
      createClient: (_id, _cwd, callbacks) => {
        const t = new ScriptedAcpTransport({ pid: 8901 });
        rc90Transports.push(t);
        return new AcpClient({ label: "copilot", transport: t, ...callbacks });
      },
      assertNotExternallyLocked: async () => {},
      onPollDisk: async () => {
        if (holdTurn2PollDisk) {
          holdTurn2PollDisk = false;
          turn2PollDiskHeldResolve?.();
          await new Promise<void>((r) => {
            releaseTurn2PollDisk = r;
          });
        }
        return true;
      },
      onSessionChanged: async () => {
        if (holdTurn1SessionChanged) {
          holdTurn1SessionChanged = false;
          turn1SessionChangedHeldResolve?.();
          await new Promise<void>((r) => {
            releaseTurn1SessionChanged = r;
          });
        }
      },
      onStreamEvent: () => {},
      onTurnFinished: (ev) => {
        rc90Events.push({ outcome: ev.outcome });
      },
    });
    try {
      await rc90Controller.sendMessage(rc90Id, workspaceDir, {
        text: "Turn 1",
      });
      holdTurn1SessionChanged = true;
      rc90Transports[0].rejectPrompt(-32000, "turn 1 failed");
      await turn1SessionChangedHeld;

      // Turn 1's `failed` event MUST already have fired BEFORE `onSessionChanged` resolves.
      assert.deepStrictEqual(
        rc90Events.map((e) => e.outcome),
        ["failed"],
        "onTurnFinished must emit failed Turn 1 before awaiting onSessionChanged",
      );

      await rc90Controller.sendMessage(rc90Id, workspaceDir, {
        text: "Turn 2",
      });
      holdTurn2PollDisk = true;
      rc90Transports[0].resolvePrompt("end_turn");
      await turn2PollDiskHeld;

      // Release Turn 1's `onSessionChanged` while Turn 2 is still in `onPollDisk`.
      releaseTurn1SessionChanged?.();
      await new Promise((r) => setTimeout(r, 15));

      // Turn 3 MUST still be rejected with `turn_in_progress` because Turn 2
      // owns `completingTurn`.
      await assert.rejects(
        rc90Controller.sendMessage(rc90Id, workspaceDir, {
          text: "Turn 3 must not bypass Turn 2 completion",
        }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "turn_in_progress",
      );

      releaseTurn2PollDisk?.();
      for (let i = 0; i < 40 && rc90Events.length < 2; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.deepStrictEqual(
        rc90Events.map((e) => e.outcome),
        ["failed", "completed"],
        "turn finish events must remain strictly ordered as [failed, completed]",
      );
    } finally {
      releaseTurn1SessionChanged?.();
      releaseTurn2PollDisk?.();
      rc90Controller.dispose();
    }

    // 5. RC-91: Child exiting immediately after `startPrompt` writes its frame
    //    (BEFORE `attachPromptCompletion` runs) MUST fire `onTurnFinished`
    //    exactly ONCE (never twice via a newly allocated finish record).
    const rc91Id = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee06";
    await seedCopilotSession(tmpDir, rc91Id, workspaceDir);
    const rc91Events: Array<{ outcome: string }> = [];
    const rc91Controller = new AcpManagedSessionController({
      agentId: "copilot",
      displayName: "GitHub Copilot",
      busyLockReason: "busy",
      idleTimeoutMs: 60_000,
      createClient: (_id, _cwd, callbacks) => {
        const t = new ScriptedAcpTransport({
          pid: 8902,
          onSend: (msg) => {
            if (msg.method === "session/prompt") {
              t.simulateCrash("SIGKILL");
              return true;
            }
            return false;
          },
        });
        return new AcpClient({ label: "copilot", transport: t, ...callbacks });
      },
      assertNotExternallyLocked: async () => {},
      onPollDisk: async () => true,
      onSessionChanged: async () => {},
      onRuntimeClosed: async () => {
        await new Promise((r) => setTimeout(r, 15));
      },
      onStreamEvent: () => {},
      onTurnFinished: (ev) => {
        rc91Events.push({ outcome: ev.outcome });
      },
    });
    try {
      await rc91Controller.sendMessage(rc91Id, workspaceDir, {
        text: "Crash right after prompt frame write",
      });
      for (let i = 0; i < 40 && rc91Events.length < 1; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      await new Promise((r) => setTimeout(r, 50));
      assert.strictEqual(
        rc91Events.length,
        1,
        "child close before attachPromptCompletion must deliver onTurnFinished exactly once",
      );
      assert.strictEqual(rc91Events[0]?.outcome, "failed");
    } finally {
      rc91Controller.dispose();
    }
  });

  test("PR review regressions: model+effort switch re-applies same effort after model reset, and ambiguous permission timeout closes idle child", async () => {
    // 1. Model A uses effort="high"; deferred `{ model: "B", effort: "high" }`
    //    must still send `reasoning_effort="high"` after switching to model B
    //    even though model A already reported "high".
    const effortId = "f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f101";
    await seedCopilotSession(tmpDir, effortId, workspaceDir);
    let liveModel = "claude-sonnet-4.6";
    let liveEffort = "high";
    let livePerm = "off";
    const makeOpts = () => [
      {
        id: "model",
        category: "model",
        currentValue: liveModel,
        options: [
          { value: "claude-sonnet-4.6", name: "Claude Sonnet 4.6" },
          { value: "gpt-5.4", name: "GPT-5.4" },
        ],
      },
      {
        id: "reasoning_effort",
        category: "thought_level",
        currentValue: liveEffort,
        options: [
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
      {
        id: "allow_all",
        category: "mode",
        currentValue: livePerm,
        options: [
          { value: "off", name: "Manual" },
          { value: "on", name: "Allow All" },
        ],
      },
    ];
    const effortTransports: ScriptedAcpTransport[] = [];
    const effortDriver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      idleTimeoutMs: 60_000,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      createTransport: () => {
        const t = new ScriptedAcpTransport({
          pid: 9100 + effortTransports.length,
          onSend: (msg, tr) => {
            if (msg.method === "session/load" && typeof msg.id === "number") {
              queueMicrotask(() => {
                tr.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { configOptions: makeOpts() },
                });
              });
              return true;
            }
            if (
              msg.method === "session/set_config_option" &&
              typeof msg.id === "number"
            ) {
              const p = msg.params as { configId: string; value: string };
              if (p.configId === "model") {
                liveModel = p.value;
                // Switching to model B resets effort to medium on the CLI.
                liveEffort = "medium";
              } else if (p.configId === "reasoning_effort") {
                liveEffort = p.value;
              } else if (p.configId === "allow_all") {
                livePerm = p.value;
              }
              queueMicrotask(() => {
                tr.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { configOptions: makeOpts() },
                });
              });
              return true;
            }
            return false;
          },
        });
        effortTransports.push(t);
        return t;
      },
    });
    try {
      await effortDriver.sendMessage(effortId, { text: "Turn 1 on model A" });
      await effortDriver.updateSessionConfig(effortId, {
        model: "gpt-5.4",
        effort: "high",
      });
      effortTransports[0].resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 25));

      await effortDriver.sendMessage(effortId, { text: "Turn 2 on model B" });
      const setCalls = effortTransports[0].sent
        .filter((m) => m.method === "session/set_config_option")
        .map((m) => m.params as { configId: string; value: string });
      assert.deepStrictEqual(
        setCalls.map((c) => `${c.configId}=${c.value}`),
        ["model=gpt-5.4", "reasoning_effort=high"],
        "deferred model+effort switch must still send explicit effort after model change resets it",
      );
      assert.strictEqual(liveEffort, "high");
    } finally {
      effortDriver.dispose();
    }

    // 2. Ambiguous `allow_all` timeout in both deferred `beforePrompt` and idle
    //    PATCH must close the child AND preserve the prior Manual (`"off"`)
    //    restriction so a replacement child whose `session/load` defaults to
    //    `"on"` explicitly replays `allow_all=off` before dispatching.
    const timeoutId = "f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f102";
    await seedCopilotSession(tmpDir, timeoutId, workspaceDir);
    const timeoutTransports: ScriptedAcpTransport[] = [];
    const timeoutDriver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      idleTimeoutMs: 60_000,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      createTransport: () => {
        const spawnIdx = timeoutTransports.length;
        // First child loads in Manual (`off`); replacement children default to
        // permissive `on` so the test proves Manual is explicitly replayed.
        let childPerm = spawnIdx === 0 ? "off" : "on";
        const makePermOpts = () => [
          {
            id: "allow_all",
            category: "mode",
            currentValue: childPerm,
            options: [
              { value: "off", name: "Manual" },
              { value: "on", name: "Allow All" },
            ],
          },
        ];
        const t = new ScriptedAcpTransport({
          pid: 9200 + spawnIdx,
          onSend: (msg, tr) => {
            if (msg.method === "session/load" && typeof msg.id === "number") {
              queueMicrotask(() => {
                tr.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { configOptions: makePermOpts() },
                });
              });
              return true;
            }
            if (
              msg.method === "session/set_config_option" &&
              typeof msg.id === "number"
            ) {
              const p = msg.params as { configId?: string; value?: string };
              if (p.configId === "allow_all" && p.value) {
                childPerm = p.value;
              }
              queueMicrotask(() => {
                tr.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { configOptions: makePermOpts() },
                });
              });
              return true;
            }
            return false;
          },
        });
        timeoutTransports.push(t);
        return t;
      },
    });
    try {
      await timeoutDriver.sendMessage(timeoutId, { text: "Turn 1 Manual" });
      await timeoutDriver.updateSessionConfig(timeoutId, {
        permissionMode: "on",
      });
      timeoutTransports[0].resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 25));

      // Stub `applyCopilotAcpConfigPatch` on the first flush and later on an
      // idle PATCH to simulate a timed-out ACP permission RPC (`timedOut: true`).
      const origApply = (
        timeoutDriver as unknown as {
          applyCopilotAcpConfigPatch: (
            id: string,
            client: AcpClient,
            patch: Record<string, unknown>,
            appliedOut?: Record<string, unknown>,
            failureState?: { failedField?: string },
          ) => Promise<Record<string, unknown>>;
        }
      ).applyCopilotAcpConfigPatch.bind(timeoutDriver);
      let failNextOnUpgrade = true;
      (
        timeoutDriver as unknown as {
          applyCopilotAcpConfigPatch: (
            id: string,
            client: AcpClient,
            patch: Record<string, unknown>,
            appliedOut?: Record<string, unknown>,
            failureState?: { failedField?: string },
          ) => Promise<Record<string, unknown>>;
        }
      ).applyCopilotAcpConfigPatch = async (
        id,
        client,
        patch,
        appliedOut,
        failureState,
      ) => {
        if (failNextOnUpgrade && patch.permissionMode === "on") {
          failNextOnUpgrade = false;
          if (failureState) {
            failureState.failedField = "permissionMode";
          }
          throw new AcpRpcError(
            'ACP request "session/set_config_option" timed out after 30000ms',
            undefined,
            undefined,
            true,
          );
        }
        return origApply(id, client, patch, appliedOut, failureState);
      };

      await assert.rejects(
        timeoutDriver.sendMessage(timeoutId, {
          text: "Turn 2 hits ambiguous permission timeout",
        }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      assert.strictEqual(
        timeoutTransports[0].closed,
        true,
        "timed-out permissionMode RPC in beforePrompt must close the idle child",
      );

      await timeoutDriver.sendMessage(timeoutId, {
        text: "Turn 2 retry on fresh child",
      });
      assert.strictEqual(
        timeoutTransports.length,
        2,
        "retry after timed-out permission RPC must spawn a fresh child",
      );
      const retrySetCalls = timeoutTransports[1].sent
        .filter((m) => m.method === "session/set_config_option")
        .map((m) => m.params as { configId: string; value: string })
        .map((c) => `${c.configId}=${c.value}`);
      assert.deepStrictEqual(
        retrySetCalls,
        ["allow_all=off"],
        "replacement child after deferred permission timeout must replay Manual (off) when session/load defaults to on",
      );

      // Finish Turn 2 (now idle in Manual after `onPromptDispatched` cleared caches),
      // then hit an ambiguous timeout during an idle PATCH to `on`.
      timeoutTransports[1].resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 25));
      failNextOnUpgrade = true;
      await assert.rejects(
        timeoutDriver.updateSessionConfig(timeoutId, {
          permissionMode: "on",
        }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      assert.strictEqual(
        timeoutTransports[1].closed,
        true,
        "timed-out permissionMode RPC in idle PATCH must close the idle child",
      );
      await timeoutDriver.sendMessage(timeoutId, {
        text: "Turn 3 after idle PATCH permission timeout",
      });
      assert.strictEqual(timeoutTransports.length, 3);
      const turn3SetCalls = timeoutTransports[2].sent
        .filter((m) => m.method === "session/set_config_option")
        .map((m) => m.params as { configId: string; value: string })
        .map((c) => `${c.configId}=${c.value}`);
      assert.deepStrictEqual(
        turn3SetCalls,
        ["allow_all=off"],
        "replacement child after idle PATCH permission timeout must also replay Manual (off)",
      );
    } finally {
      timeoutDriver.dispose();
    }
  });

  test("unexpected close holds session closing guard until onRuntimeClosed and Turn 1 finish notify complete, and pre-dispatch close restores cold-replayed model/effort/permissionMode", async () => {
    // 1. Unexpected close during Turn 1 where `client.waitForExit()` resolves
    //    before a slow `onRuntimeClosed`: a concurrent replacement `sendMessage`
    //    must wait until `onRuntimeClosed` AND Turn 1's `onTurnFinished("failed")`
    //    have run so Turn 2 never finishes ahead of Turn 1's failure notification.
    const orderId = "f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f103";
    await seedCopilotSession(tmpDir, orderId, workspaceDir);
    const orderTransports: ScriptedAcpTransport[] = [];
    const orderDriver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      idleTimeoutMs: 60_000,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      createTransport: () => {
        const t = new ScriptedAcpTransport({
          pid: 9250 + orderTransports.length,
        });
        orderTransports.push(t);
        return t;
      },
    });
    try {
      const outcomes: string[] = [];
      orderDriver.setOnTurnFinished((event) => {
        if (event.nativeId === orderId) {
          outcomes.push(event.outcome);
        }
      });

      let closeEnteredResolve!: () => void;
      const closeEntered = new Promise<void>((resolve) => {
        closeEnteredResolve = resolve;
      });
      let releaseClose!: () => void;
      const closeGate = new Promise<void>((resolve) => {
        releaseClose = resolve;
      });
      const origHandlePostClose = (
        orderDriver as unknown as {
          handlePostRuntimeClose: (
            id: string,
            terminalError: string | undefined,
            silent: boolean,
          ) => Promise<void>;
        }
      ).handlePostRuntimeClose.bind(orderDriver);
      let holdFirstClose = true;
      (
        orderDriver as unknown as {
          handlePostRuntimeClose: (
            id: string,
            terminalError: string | undefined,
            silent: boolean,
          ) => Promise<void>;
        }
      ).handlePostRuntimeClose = async (id, terminalError, silent) => {
        if (id === orderId && holdFirstClose) {
          holdFirstClose = false;
          closeEnteredResolve();
          await closeGate;
        }
        return origHandlePostClose(id, terminalError, silent);
      };

      await orderDriver.sendMessage(orderId, { text: "Turn 1 crashes" });
      // Crash child: `waitForExit` resolves immediately while `onRuntimeClosed`
      // is still paused on `closeGate`.
      orderTransports[0].finishClose("child exited with code 1");
      await closeEntered;
      await new Promise((r) => setTimeout(r, 20));

      let turn2Started = false;
      const turn2Promise = orderDriver
        .sendMessage(orderId, { text: "Turn 2 replacement" })
        .then((res) => {
          turn2Started = true;
          return res;
        });
      await new Promise((r) => setTimeout(r, 30));
      assert.strictEqual(
        turn2Started,
        false,
        "Turn 2 sendMessage must stay blocked on session closing guard while onRuntimeClosed is pending",
      );
      assert.deepStrictEqual(
        outcomes,
        [],
        "Turn 1 failure notification must wait for onRuntimeClosed to finish",
      );

      releaseClose();
      await turn2Promise;
      assert.deepStrictEqual(
        outcomes,
        ["failed"],
        "Turn 1 failure notification must fire BEFORE Turn 2 sendMessage resolves",
      );

      orderTransports[1].resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 30));
      assert.deepStrictEqual(
        outcomes,
        ["failed", "completed"],
        "Turn 1 failure and Turn 2 completion must arrive strictly in turn order",
      );
    } finally {
      orderDriver.dispose();
    }

    // 2. Cold replay of `{ model, effort, permissionMode }` where the child
    //    closes during `onPollDisk` (after `afterLoad` consumed the overrides
    //    but before `onPromptDispatched`): the replacement child on retry must
    //    re-apply `model`, `effort`, and `permissionMode`, while a healthy send
    //    does NOT repeat acknowledged RPCs on the same child.
    const replayId = "f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f104";
    await seedCopilotSession(tmpDir, replayId, workspaceDir);
    const replayTransports: ScriptedAcpTransport[] = [];
    const replayDriver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      idleTimeoutMs: 60_000,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      createTransport: () => {
        const t = new ScriptedAcpTransport({
          pid: 9260 + replayTransports.length,
          onSend: (msg, tr) => {
            if (msg.method === "session/load" && typeof msg.id === "number") {
              queueMicrotask(() => {
                // Stateless/partial-echo server: only `allow_all` is echoed
                // (`model`/`reasoning_effort` are acknowledged without echo,
                // so `afterLoad` consumption is required to avoid repeating
                // them in `beforePrompt` on the same child).
                tr.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    configOptions: [
                      {
                        id: "allow_all",
                        category: "mode",
                        currentValue: "off",
                        options: [
                          { value: "off", name: "Manual" },
                          { value: "on", name: "Allow All" },
                        ],
                      },
                    ],
                  },
                });
              });
              return true;
            }
            if (
              msg.method === "session/set_config_option" &&
              typeof msg.id === "number"
            ) {
              const p = msg.params as { configId?: string; value?: string };
              queueMicrotask(() => {
                // Partial echo (only `allow_all` echoed; `model`/`effort`
                // rely on `afterLoad` consumption not to be re-sent on the same
                // child in `beforePrompt`).
                tr.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    configOptions:
                      p.configId === "allow_all"
                        ? [
                            {
                              id: "allow_all",
                              category: "mode",
                              currentValue: p.value ?? "off",
                              options: [
                                { value: "off", name: "Manual" },
                                { value: "on", name: "Allow All" },
                              ],
                            },
                          ]
                        : [],
                  },
                });
              });
              return true;
            }
            return false;
          },
        });
        replayTransports.push(t);
        return t;
      },
    });
    try {
      await replayDriver.updateSessionConfig(replayId, {
        model: "gpt-5.4",
        effort: "high",
        permissionMode: "on",
      });

      const origPoll = (
        replayDriver as unknown as {
          pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
        }
      ).pollSessionTail.bind(replayDriver);
      let crashOnFirstPostLoadPoll = true;
      (
        replayDriver as unknown as {
          pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
        }
      ).pollSessionTail = async (id, emit) => {
        if (
          id === replayId &&
          crashOnFirstPostLoadPoll &&
          replayTransports.length === 1
        ) {
          crashOnFirstPostLoadPoll = false;
          replayTransports[0].finishClose("child exited with code 1");
          await new Promise((r) => setTimeout(r, 15));
        }
        return origPoll(id, emit);
      };

      await assert.rejects(
        replayDriver.sendMessage(replayId, {
          text: "First attempt crashes during onPollDisk",
        }),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "runtime_unavailable",
      );

      // Retry spawns a fresh child and must replay all three fields without
      // duplicating acknowledged RPCs on that child.
      await replayDriver.sendMessage(replayId, {
        text: "Retry after pre-dispatch close",
      });
      assert.strictEqual(replayTransports.length, 2);
      const retrySetCalls = replayTransports[1].sent
        .filter((m) => m.method === "session/set_config_option")
        .map((m) => m.params as { configId: string; value: string })
        .map((c) => `${c.configId}=${c.value}`);
      assert.deepStrictEqual(
        retrySetCalls,
        ["model=gpt-5.4", "reasoning_effort=high", "allow_all=on"],
        "retry after pre-dispatch close must replay model, effort, and permissionMode exactly once",
      );
    } finally {
      replayDriver.dispose();
    }

    // 3. Close during post-turn `onPollDisk` (after `turnInFlight` is already
    //    false on a failed turn): `closingRuntimes` must keep a replacement
    //    `sendMessage` blocked until `attachPromptCompletion` finishes polling
    //    and delivers Turn 1's `failed` notification (without deadlocking), so
    //    Turn 2 never completes before Turn 1's failure arrives.
    const pollCloseId = "f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f105";
    await seedCopilotSession(tmpDir, pollCloseId, workspaceDir);
    const pollCloseTransports: ScriptedAcpTransport[] = [];
    const pollCloseDriver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      idleTimeoutMs: 60_000,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      createTransport: () => {
        const t = new ScriptedAcpTransport({
          pid: 9270 + pollCloseTransports.length,
        });
        pollCloseTransports.push(t);
        return t;
      },
    });
    try {
      const pollCloseOutcomes: string[] = [];
      let sawActiveTurnDuringNotify: boolean | undefined;
      pollCloseDriver.setOnTurnFinished((event) => {
        if (event.nativeId === pollCloseId) {
          if (pollCloseOutcomes.length === 0) {
            sawActiveTurnDuringNotify =
              pollCloseDriver.hasActiveManagedTurn(pollCloseId);
          }
          pollCloseOutcomes.push(event.outcome);
        }
      });

      let postTurnPollEntered!: () => void;
      const pollEnteredPromise = new Promise<void>((resolve) => {
        postTurnPollEntered = resolve;
      });
      let releasePostTurnPoll!: () => void;
      const postTurnPollGate = new Promise<void>((resolve) => {
        releasePostTurnPoll = resolve;
      });
      const origPollCloseTail = (
        pollCloseDriver as unknown as {
          pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
        }
      ).pollSessionTail.bind(pollCloseDriver);
      let holdPostTurnPoll = false;
      (
        pollCloseDriver as unknown as {
          pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
        }
      ).pollSessionTail = async (id, emit) => {
        if (id === pollCloseId && holdPostTurnPoll) {
          holdPostTurnPoll = false;
          postTurnPollEntered();
          await postTurnPollGate;
        }
        return origPollCloseTail(id, emit);
      };

      await pollCloseDriver.sendMessage(pollCloseId, {
        text: "Turn 1 fails then closes during post-turn poll",
      });
      holdPostTurnPoll = true;
      pollCloseTransports[0].rejectPrompt(-32000, "model quota exceeded");
      await pollEnteredPromise;

      // Child exits while Turn 1 is already out of `turnInFlight` and paused
      // inside post-turn `onPollDisk`.
      pollCloseTransports[0].finishClose("child exited during post-turn poll");
      await new Promise((r) => setTimeout(r, 25));

      let replacementStarted = false;
      const replacementPromise = pollCloseDriver
        .sendMessage(pollCloseId, { text: "Turn 2 replacement" })
        .then((res) => {
          replacementStarted = true;
          return res;
        });
      await new Promise((r) => setTimeout(r, 30));
      assert.strictEqual(
        replacementStarted,
        false,
        "Turn 2 sendMessage must stay blocked while Turn 1 completion handler has not yet emitted onTurnFinished",
      );
      assert.deepStrictEqual(pollCloseOutcomes, []);

      releasePostTurnPoll();
      await replacementPromise;
      assert.strictEqual(
        sawActiveTurnDuringNotify,
        false,
        "hasActiveManagedTurn must already be false when Turn 1 onTurnFinished runs",
      );
      assert.deepStrictEqual(
        pollCloseOutcomes,
        ["failed"],
        "Turn 1 failed notification must be delivered before Turn 2 sendMessage resolves",
      );

      pollCloseTransports[1].resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 30));
      assert.deepStrictEqual(
        pollCloseOutcomes,
        ["failed", "completed"],
        "Turn 1 failure and Turn 2 completion must arrive strictly in order",
      );
    } finally {
      pollCloseDriver.dispose();
    }
  });
});
