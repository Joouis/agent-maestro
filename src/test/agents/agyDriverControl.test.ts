import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import type { AcpTransport } from "../../agents/drivers/acpClient";
import { AgyDriver } from "../../agents/drivers/agyDriver";
import { AgentControlError, type SessionStreamEvent } from "../../agents/types";

class ScriptedAgyTransport implements AcpTransport {
  readonly pid?: number;
  readonly sent: Array<Record<string, unknown>> = [];
  closed = false;
  pendingPromptId?: number;

  private lineHandler?: (line: string) => void;
  private closeHandler?: (reason?: string) => void;

  constructor(pid = 7200) {
    this.pid = pid;
  }

  send(line: string): void {
    if (this.closed) {
      throw new Error("transport closed");
    }
    const msg = JSON.parse(line) as Record<string, unknown>;
    this.sent.push(msg);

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
    this.emit({ jsonrpc: "2.0", id, result: { stopReason } });
  }

  simulateCrash(reason = "child exited"): void {
    this.closed = true;
    this.closeHandler?.(reason);
  }
}

async function seedAgyManagedSession(
  agyHome: string,
  sessionId: string,
): Promise<void> {
  const logsDir = path.join(
    agyHome,
    "brain",
    sessionId,
    ".system_generated",
    "logs",
  );
  await fs.mkdir(logsDir, { recursive: true });
  await fs.writeFile(
    path.join(logsDir, "transcript.jsonl"),
    `${JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      status: "DONE",
      created_at: "2026-12-10T07:00:00.000Z",
      content: "<USER_REQUEST>\nInitial agy prompt\n</USER_REQUEST>",
    })}\n`,
    "utf8",
  );
  const convDir = path.join(agyHome, "conversations");
  await fs.mkdir(convDir, { recursive: true });
  await fs.writeFile(path.join(convDir, `${sessionId}.db`), "db", "utf8");
  const presDir = path.join(agyHome, "presence");
  await fs.mkdir(presDir, { recursive: true });
  await fs.writeFile(path.join(presDir, `${sessionId}.lock`), "", "utf8");
}

suite("AgyDriver Managed ACP Control Test Suite", () => {
  let tmpDir: string;
  let workspaceDir: string;

  setup(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-agy-ctrl-"));
    workspaceDir = path.join(tmpDir, "workspace");
    await fs.mkdir(workspaceDir, { recursive: true });
  });

  teardown(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test("handles non-blocking sendMessage, string-ID permissions (allow_once/reject_once without accept_session), unified interruptTurn, external presence lock on cold & idle reuse, idle release, and crash expiry", async () => {
    const sessId = "33333333-3333-4333-8333-333333333333";
    await seedAgyManagedSession(tmpDir, sessId);

    let presenceLocked = true;
    const transports: ScriptedAgyTransport[] = [];
    const streamEvents: SessionStreamEvent[] = [];

    const driver = new AgyDriver({
      getAgyHome: () => tmpDir,
      idleTimeoutMs: 60,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => presenceLocked,
      fetchAcpSessionList: async () => [
        { sessionId: sessId, cwd: workspaceDir, title: "Managed Agy" },
      ],
      createTransport: () => {
        const t = new ScriptedAgyTransport();
        transports.push(t);
        return t;
      },
    });
    driver.startWatching(
      () => {},
      (_id, ev) => streamEvents.push(ev),
    );

    try {
      // Cold send blocked when external presence lock is held.
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Blocked" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
      assert.strictEqual(transports.length, 0);

      // Release presence lock -> sendMessage returns started immediately.
      presenceLocked = false;
      const sendRes = await driver.sendMessage(sessId, { text: "Run command" });
      assert.strictEqual(sendRes.action, "started");
      assert.strictEqual(transports.length, 1);

      const t = transports[0];
      // Inbound agy permission request uses STRING rpcId and only allow_once/reject_once.
      t.emit({
        jsonrpc: "2.0",
        id: "2",
        method: "session/request_permission",
        params: {
          sessionId: sessId,
          toolCall: {
            toolCallId: "tc-agy-1",
            name: "run_command",
            title: "Run echo hi",
            kind: "execute",
            args: { CommandLine: "echo hi" },
          },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
      });

      const pending = driver.getPendingInteractions(sessId);
      assert.strictEqual(pending.length, 1);
      assert.deepStrictEqual(pending[0].actions, [
        "accept",
        "decline",
        "cancel",
      ]);
      assert.strictEqual(pending[0].sessionScopeSummary, undefined);

      await driver.respondInteraction(sessId, pending[0].requestId, {
        kind: "approval",
        decision: "accept",
      });
      assert.ok(
        t.sent.some(
          (m) =>
            m.id === "2" &&
            (
              (m.result as Record<string, unknown>)?.outcome as Record<
                string,
                unknown
              >
            )?.optionId === "allow",
        ),
      );

      // Interrupt running turn.
      await driver.interruptTurn(sessId);
      assert.ok(t.sent.some((m) => m.method === "session/cancel"));

      t.resolvePrompt("cancelled");
      await new Promise((r) => setTimeout(r, 20));

      // Re-acquire external presence lock while child is idle -> next send fails 409 and closes child.
      presenceLocked = true;
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Blocked while idle" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
      assert.strictEqual(t.closed, true);

      // Unlock, start a new turn, open permission, then crash -> pending expires.
      presenceLocked = false;
      await driver.sendMessage(sessId, { text: "Crash turn" });
      const t2 = transports[1];
      t2.emit({
        jsonrpc: "2.0",
        id: "9",
        method: "session/request_permission",
        params: {
          sessionId: sessId,
          toolCall: { toolCallId: "tc-agy-2", kind: "execute", title: "Run" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
      });
      assert.strictEqual(driver.getPendingInteractions(sessId).length, 1);
      t2.simulateCrash("killed");
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(driver.getPendingInteractions(sessId).length, 0);
      assert.ok(
        streamEvents.some(
          (e) =>
            e.kind === "interaction_resolved" &&
            e.resolution.outcome === "expired",
        ),
      );

      // Start one more turn and verify idle release after 60ms.
      await driver.sendMessage(sessId, { text: "Idle release" });
      const t3 = transports[2];
      t3.resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 110));
      assert.strictEqual(t3.closed, true);
    } finally {
      driver.dispose();
    }
  });
});
