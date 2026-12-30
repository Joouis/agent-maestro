import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import { AcpClient, type AcpTransport } from "../../agents/drivers/acpClient";
import { AcpManagedSessionController } from "../../agents/drivers/acpManagedController";
import {
  CopilotDriver,
  parseCopilotWorkspaceYaml,
  updateCopilotWorkspaceYamlTitle,
} from "../../agents/drivers/copilotDriver";
import { TurnJournal } from "../../agents/turnJournal";
import {
  AgentControlError,
  type SessionStreamEvent,
  type UnifiedEvent,
} from "../../agents/types";

class ScriptedAcpTransport implements AcpTransport {
  readonly pid?: number;
  readonly usesWindowsCmdWrapper?: boolean;
  readonly sent: Array<Record<string, unknown>> = [];
  closed = false;

  private lineHandler?: (line: string) => void;
  private closeHandler?: (reason?: string) => void;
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
    } = {},
  ) {
    this.pid = options.pid;
    this.usesWindowsCmdWrapper = options.usesWindowsCmdWrapper;
    this.onSend = options.onSend;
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
      const cold = await driver.updateSessionConfig(sessId, {
        model: "gpt-5.4",
        permissionMode: "on",
      });
      assert.deepStrictEqual(cold.config, {
        model: "gpt-5.4",
        effort: "high",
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

      // Mid-turn config change rejected with 409 turn_in_progress.
      await assert.rejects(
        driver.updateSessionConfig(sessId, { effort: "low" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "turn_in_progress",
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
});
