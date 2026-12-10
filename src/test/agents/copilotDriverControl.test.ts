import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import type { AcpTransport } from "../../agents/drivers/acpClient";
import { CopilotDriver } from "../../agents/drivers/copilotDriver";
import { AgentControlError, type SessionStreamEvent } from "../../agents/types";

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
});
