import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import { AcpRpcError } from "../../agents/drivers/acpClient";
import {
  AgyDriver,
  classifyAgyToolKind,
  normalizeAgyTranscriptLine,
  parseAgySystemMessageNotice,
} from "../../agents/drivers/agyDriver";
import {
  CopilotDriver,
  isCopilotSubagentRecord,
  normalizeCopilotEventLine,
  parseCopilotWorkspaceYaml,
} from "../../agents/drivers/copilotDriver";
import { captureDirectoryIdentity } from "../../agents/drivers/cwdValidation";
import { TurnJournal } from "../../agents/turnJournal";
import {
  AgentControlError,
  type SessionDelta,
  type UnifiedEvent,
} from "../../agents/types";
import {
  ScriptedAcpTransport,
  agyConfigOptions,
  seedAgyManagedSession,
  seedCopilotSession,
  sleep,
} from "./acpTestFixtures";
import {
  ANTIGRAVITY_BACKGROUND_TASK_FIXTURES,
  COPILOT_BACKGROUND_TASK_FIXTURES,
} from "./backgroundTasks.fixtures";

function jsonl(...records: unknown[]): string {
  return `${records.map((r) => JSON.stringify(r)).join("\n")}\n`;
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2_000,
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

suite("Copilot & Antigravity Phase 0b Background Tasks & Subagents", () => {
  let tmpDir: string;
  let workspaceDir: string;

  setup(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-phase0b-cop-agy-"));
    workspaceDir = path.join(tmpDir, "workspace");
    await fs.mkdir(workspaceDir, { recursive: true });
  });

  teardown(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  // ---------------------------------------------------------------------------
  // GitHub Copilot
  // ---------------------------------------------------------------------------

  test("Copilot isolates subagent records from parent transcript, counts, turns, and permissions", () => {
    const state = {
      seq: 0,
      turnRunning: false,
      pendingPermissionIds: new Set<string>(),
      sawError: false,
      userTurnCount: 0,
      legacyUserTurnCount: 0,
    };

    const records: unknown[] = [
      {
        type: "session.start",
        id: "s0",
        timestamp: "2026-12-31T11:13:30.000Z",
        data: {
          sessionId: COPILOT_BACKGROUND_TASK_FIXTURES.sessionId,
          context: { cwd: "/workspace/demo" },
        },
      },
      {
        type: "user.message",
        id: "u1",
        timestamp: "2026-12-31T11:13:31.000Z",
        data: { content: "Root user prompt", interactionId: "int-1" },
      },
      {
        type: "assistant.turn_start",
        id: "t1-start",
        timestamp: "2026-12-31T11:13:31.500Z",
        data: { turnId: "0", interactionId: "int-1" },
      },
      {
        type: "assistant.message",
        id: "a1",
        timestamp: "2026-12-31T11:13:32.000Z",
        data: {
          messageId: "m-root",
          content: "Launching background subagent.",
          toolRequests: [],
          turnId: "0",
          interactionId: "int-1",
        },
      },
      {
        type: "assistant.turn_end",
        id: "t1-end",
        timestamp: "2026-12-31T11:13:32.500Z",
        data: { turnId: "0", interactionId: "int-1" },
      },
      // Replay real Phase 0a disk records including subagent user.message,
      // assistant.turn_{start,end}, assistant.message, tool.execution_{start,complete},
      // and root system.notification events.
      ...COPILOT_BACKGROUND_TASK_FIXTURES.diskEventsRecords,
      // Also replay Session 2 subagent permission.requested record.
      ...COPILOT_BACKGROUND_TASK_FIXTURES.subagentPermissionDiskRecords,
    ];

    const emitted: UnifiedEvent[] = [];
    for (const rec of records) {
      const r = rec as Record<string, unknown>;
      if (r.agentId) {
        assert.strictEqual(isCopilotSubagentRecord(r), true);
      }
      emitted.push(...normalizeCopilotEventLine(JSON.stringify(rec), state));
    }

    // Only root user message + root assistant message + turn status + 2 root system.notification notices
    const userMessages = emitted.filter((e) => e.type === "user_message");
    assert.strictEqual(userMessages.length, 1);
    assert.strictEqual(userMessages[0].text, "Root user prompt");

    const assistantMessages = emitted.filter(
      (e) => e.type === "assistant_text",
    );
    assert.strictEqual(assistantMessages.length, 1);
    assert.strictEqual(
      assistantMessages[0].text,
      "Launching background subagent.",
    );

    const toolCalls = emitted.filter((e) => e.type === "tool_call");
    assert.strictEqual(toolCalls.length, 0);

    const notices = emitted.filter((e) => e.type === "agent_notice");
    assert.strictEqual(notices.length, 2);
    assert.strictEqual(notices[0].origin, "background_task");
    assert.strictEqual(notices[0].taskId, "shell-0");
    assert.strictEqual(notices[0].status, "completed");
    assert.strictEqual(notices[0].opensTurn, undefined);
    assert.strictEqual(notices[1].origin, "subagent");
    assert.strictEqual(
      notices[1].taskId,
      `sub-${COPILOT_BACKGROUND_TASK_FIXTURES.agentId}`,
    );
    assert.strictEqual(notices[1].status, "completed");
    assert.strictEqual(notices[1].opensTurn, undefined);

    // State invariants: child turn/permission/user records must not corrupt parent state.
    assert.strictEqual(state.turnRunning, false);
    assert.strictEqual(state.pendingPermissionIds.size, 0);
    assert.strictEqual(state.userTurnCount, 1);
    // Legacy pre-v2 counter still includes the subagent user.message (1 root + 1 subagent = 2).
    assert.strictEqual(state.legacyUserTurnCount, 2);
  });

  test("Copilot read_bash/list_bash/stop_bash/write_bash never misattribute quoted shell exit codes and async bash sets backgrounded: true", () => {
    const state = {
      seq: 0,
      turnRunning: false,
      pendingPermissionIds: new Set<string>(),
      sawError: false,
    };

    const records = [
      {
        type: "tool.execution_start",
        id: "e1",
        timestamp: "2026-12-31T11:13:32.000Z",
        data: {
          toolCallId: "call-async-bash",
          toolName: "bash",
          arguments: {
            command: "sleep 30",
            description: "Run slow script",
            mode: "async",
          },
        },
      },
      {
        type: "tool.execution_complete",
        id: "e2",
        timestamp: "2026-12-31T11:13:32.100Z",
        data: {
          toolCallId: "call-async-bash",
          success: true,
          result: {
            content: "Started async shell (shellId: 0)",
          },
        },
      },
      {
        type: "tool.execution_start",
        id: "e3",
        timestamp: "2026-12-31T11:13:35.000Z",
        data: {
          toolCallId: "call-read-bash",
          toolName: "read_bash",
          arguments: { shellId: "0" },
        },
      },
      {
        type: "tool.execution_complete",
        id: "e4",
        timestamp: "2026-12-31T11:13:35.100Z",
        data: {
          toolCallId: "call-read-bash",
          success: true,
          result: {
            content: "output line\n<shellId: 0 completed with exit code 1>\n",
          },
          shellExecution: { exitCode: 1 },
        },
      },
      {
        type: "tool.execution_start",
        id: "e5",
        timestamp: "2026-12-31T11:13:36.000Z",
        data: {
          toolCallId: "call-stop-bash",
          toolName: "stop_bash",
          arguments: { shellId: "0" },
        },
      },
      {
        type: "tool.execution_start",
        id: "e6",
        timestamp: "2026-12-31T11:13:37.000Z",
        data: {
          toolCallId: "call-list-bash",
          toolName: "list_bash",
          arguments: {},
        },
      },
      {
        type: "tool.execution_start",
        id: "e7",
        timestamp: "2026-12-31T11:13:38.000Z",
        data: {
          toolCallId: "call-write-bash",
          toolName: "write_bash",
          arguments: { shellId: "0", input: "yes\n" },
        },
      },
      {
        type: "tool.execution_start",
        id: "e8",
        timestamp: "2026-12-31T11:13:39.000Z",
        data: {
          toolCallId: "call-sync-bash",
          toolName: "bash",
          arguments: { command: "exit 2" },
        },
      },
      {
        type: "tool.execution_complete",
        id: "e9",
        timestamp: "2026-12-31T11:13:39.100Z",
        data: {
          toolCallId: "call-sync-bash",
          success: true,
          result: {
            content: "<shellId: 1 completed with exit code 2>",
          },
        },
      },
    ];

    const events: UnifiedEvent[] = [];
    for (const rec of records) {
      events.push(...normalizeCopilotEventLine(JSON.stringify(rec), state));
    }

    const asyncResult = events.find(
      (e) => e.type === "tool_result" && e.callId === "call-async-bash",
    );
    assert.ok(asyncResult && asyncResult.type === "tool_result");
    assert.strictEqual(asyncResult.backgrounded, true);
    assert.strictEqual(asyncResult.isError, false);

    const readCall = events.find(
      (e) => e.type === "tool_call" && e.callId === "call-read-bash",
    );
    assert.ok(readCall && readCall.type === "tool_call");
    assert.strictEqual(readCall.summary, "shell 0");
    assert.strictEqual(readCall.kind, "other");

    const readResult = events.find(
      (e) => e.type === "tool_result" && e.callId === "call-read-bash",
    );
    assert.ok(readResult && readResult.type === "tool_result");
    assert.strictEqual(readResult.isError, false);
    assert.strictEqual(readResult.exitCode, undefined);

    const stopCall = events.find(
      (e) => e.type === "tool_call" && e.callId === "call-stop-bash",
    );
    assert.ok(stopCall && stopCall.type === "tool_call");
    assert.strictEqual(stopCall.summary, "shell 0");

    const listCall = events.find(
      (e) => e.type === "tool_call" && e.callId === "call-list-bash",
    );
    assert.ok(listCall && listCall.type === "tool_call");
    assert.strictEqual(listCall.summary, undefined);

    const writeCall = events.find(
      (e) => e.type === "tool_call" && e.callId === "call-write-bash",
    );
    assert.ok(writeCall && writeCall.type === "tool_call");
    assert.strictEqual(writeCall.summary, "shell 0");

    // Genuine failing bash call still extracts exitCode and sets isError: true.
    const syncResult = events.find(
      (e) => e.type === "tool_result" && e.callId === "call-sync-bash",
    );
    assert.ok(syncResult && syncResult.type === "tool_result");
    assert.strictEqual(syncResult.exitCode, 2);
    assert.strictEqual(syncResult.isError, true);
  });

  test("Copilot managed turn completion succeeds via TurnJournal when an untagged passive system.notification lands mid-batch", () => {
    const journal = new TurnJournal(() => {});
    const state = {
      seq: 0,
      turnRunning: false,
      pendingPermissionIds: new Set<string>(),
      sawError: false,
    };
    const events: UnifiedEvent[] = [];
    const feed = (rec: unknown) => {
      events.push(
        ...normalizeCopilotEventLine(JSON.stringify(rec), state, journal),
      );
    };

    journal.begin(events, "Check status", { verified: true });
    feed({
      type: "user.message",
      id: "u1",
      timestamp: "2026-12-31T11:13:47.000Z",
      data: {
        messageId: "m-u1",
        interactionId: "int-status",
        content: "Check status",
      },
    });
    feed({
      type: "assistant.turn_start",
      id: "ts1",
      timestamp: "2026-12-31T11:13:47.100Z",
      data: { turnId: "0", interactionId: "int-status" },
    });
    // Untagged passive system.notification arrives right inside the human turn batch.
    feed(COPILOT_BACKGROUND_TASK_FIXTURES.diskEventsRecords[0]);
    feed({
      type: "assistant.message",
      id: "am1",
      timestamp: "2026-12-31T11:13:49.000Z",
      data: {
        messageId: "m-a1",
        interactionId: "int-status",
        turnId: "0",
        content: "Everything finished cleanly.",
        toolRequests: [],
        phase: "final_answer",
      },
    });
    journal.message("m-a1");
    feed({
      type: "assistant.turn_end",
      id: "te1",
      timestamp: "2026-12-31T11:13:49.100Z",
      data: { turnId: "0", interactionId: "int-status" },
    });

    journal.finish("completed");
    journal.reconcile("copilot", events, false);

    const outcomes = journal.snapshot();
    assert.strictEqual(outcomes.length, 1);
    assert.strictEqual(outcomes[0].completion.outcome, "completed");
    assert.strictEqual(outcomes[0].opener.id, "m-u1");
    assert.ok(events.some((e) => e.type === "agent_notice" && !e.turnId));
  });

  test("Copilot versioned fork userTurnCount preserves legacy pre-v2 forks and writes v2 metadata on new forks", async () => {
    const legacyForkId = "22222222-1111-4111-8111-111111111111";
    const legacyDir = path.join(tmpDir, "session-state", legacyForkId);
    await fs.mkdir(legacyDir, { recursive: true });
    const cwdId = await captureDirectoryIdentity(workspaceDir);

    // Pre-v2 fork workspace.yaml (no `podium_fork_base_user_turns_version`):
    // base turns was recorded as 2 (1 parent user.message + 1 inherited subagent user.message).
    await fs.writeFile(
      path.join(legacyDir, "workspace.yaml"),
      [
        `id: ${legacyForkId}`,
        `cwd: ${workspaceDir}`,
        "name: Legacy Fork",
        "forked_from: copilot:00000000-0000-4000-8000-000000000001",
        "podium_fork_safe_mode: off",
        "podium_fork_base_user_turns: 2",
        `podium_fork_cwd_dev: ${cwdId.dev}`,
        `podium_fork_cwd_ino: ${cwdId.ino}`,
      ].join("\n") + "\n",
      "utf8",
    );
    const legacyEventsPath = path.join(legacyDir, "events.jsonl");
    await fs.writeFile(
      legacyEventsPath,
      jsonl(
        {
          type: "session.start",
          id: "s0",
          timestamp: "2026-12-31T11:00:00.000Z",
          data: { context: { cwd: workspaceDir }, selectedModel: "gpt-5.4" },
        },
        {
          type: "user.message",
          id: "u1",
          timestamp: "2026-12-31T11:00:01.000Z",
          data: { content: "Parent prompt" },
        },
        {
          type: "assistant.turn_start",
          id: "ts1",
          timestamp: "2026-12-31T11:00:02.000Z",
          data: { turnId: "0" },
        },
        {
          type: "assistant.turn_end",
          id: "te1",
          timestamp: "2026-12-31T11:00:03.000Z",
          data: { turnId: "0" },
        },
        // Inherited subagent user.message + open child turn that must NOT count as busy parent turn
        ...COPILOT_BACKGROUND_TASK_FIXTURES.diskEventsRecords.slice(1, 5),
      ),
      "utf8",
    );

    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
    });
    try {
      // Legacy pre-v2 fork still evaluates as pre-turn (`permissionMode: "off"`)
      // because `legacyUserTurnCount === 2 <= 2`.
      const preTurn = await driver.getSession(legacyForkId);
      assert.strictEqual(preTurn?.config?.permissionMode, "off");

      // After one new root user prompt, `legacyUserTurnCount === 3 > 2`, exiting pre-turn safe mode.
      await fs.appendFile(
        legacyEventsPath,
        jsonl({
          type: "user.message",
          id: "u2",
          timestamp: "2026-12-31T11:01:00.000Z",
          data: { content: "First post-fork prompt" },
        }),
      );
      const postTurn = await driver.getSession(legacyForkId);
      assert.strictEqual(postTurn?.config?.permissionMode, undefined);

      // Forking the session writes v2 metadata with root-only `podium_fork_base_user_turns: 2`
      // (excluding the inherited subagent user.message) and keeps events intact without
      // truncating on the dangling subagent turn.
      const forked = await driver.forkSession(legacyForkId, {
        canonicalCwd: workspaceDir,
        cwdIdentity: cwdId,
      });
      const forkedYamlRaw = await fs.readFile(
        path.join(tmpDir, "session-state", forked.nativeId, "workspace.yaml"),
        "utf8",
      );
      const forkedMeta = parseCopilotWorkspaceYaml(forkedYamlRaw);
      assert.strictEqual(forkedMeta.forkBaseUserTurnsVersion, 2);
      assert.strictEqual(forkedMeta.forkBaseUserTurns, 2);

      // Pre-turn check on v2 fork uses root-only `userTurnCount` (2 <= 2).
      const forkedSnap = await driver.getSession(forked.nativeId);
      assert.strictEqual(forkedSnap?.config?.permissionMode, "off");

      // Appending another subagent `user.message` does NOT exit pre-turn safe mode on v2 fork!
      const forkedEventsPath = path.join(
        tmpDir,
        "session-state",
        forked.nativeId,
        "events.jsonl",
      );
      await fs.appendFile(
        forkedEventsPath,
        jsonl({
          type: "user.message",
          agentId: "child-999",
          id: "sub-u2",
          timestamp: "2026-12-31T11:02:00.000Z",
          data: {
            content: "Child internal prompt",
            source: `agent-${forked.nativeId}`,
          },
        }),
      );
      const stillPreTurn = await driver.getSession(forked.nativeId);
      assert.strictEqual(stillPreTurn?.config?.permissionMode, "off");
    } finally {
      driver.dispose();
    }
  });

  test("Copilot tracks live background subagents & async shells, ignores historical lines across stopWatching(), keeps idle release un-deferred, and enforces Delete-with-warning", async () => {
    const id = COPILOT_BACKGROUND_TASK_FIXTURES.sessionId;
    const dir = await seedCopilotSession(tmpDir, id, workspaceDir);
    const eventsPath = path.join(dir, "events.jsonl");
    // Seed a historical pre-runtime async shell + subagent.started without completion;
    // these MUST NOT be imported into the live runtime's tracker even after `stopWatching()`.
    await fs.appendFile(
      eventsPath,
      jsonl(
        {
          type: "tool.execution_start",
          id: "hist-start",
          timestamp: "2026-12-31T10:00:00.000Z",
          data: {
            toolCallId: "call-hist-shell",
            toolName: "bash",
            arguments: { command: "sleep 999", mode: "async" },
          },
        },
        {
          type: "tool.execution_complete",
          id: "hist-done",
          timestamp: "2026-12-31T10:00:01.000Z",
          data: {
            toolCallId: "call-hist-shell",
            success: true,
            result: { content: "Started (shellId: 99)" },
          },
        },
        {
          type: "subagent.started",
          agentId: "hist-agent-old",
          id: "hist-sub",
          timestamp: "2026-12-31T10:00:02.000Z",
          data: {
            toolCallId: "call-hist-sub",
            agentName: "explore",
            executionMode: "background",
          },
        },
      ),
    );

    const transport = new ScriptedAcpTransport({ pid: 5510 });
    const deltas: SessionDelta[] = [];
    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      idleTimeoutMs: 5_000,
      createTransport: () => transport,
    });
    driver.startWatching(
      (delta) => deltas.push(delta),
      () => {},
    );

    try {
      await driver.sendMessage(id, { text: "Start background work" });
      // Historical lines were NOT imported into the live runtime tracker (only
      // reported as transcript-evidence `unknown` counts, never runtime active).
      const before = await driver.getSession(id);
      assert.deepStrictEqual(before?.activity, {
        backgroundRunning: 0,
        subagentsRunning: 0,
        unknown: 2,
        evidence: "transcript",
      });

      // Foreground turn running -> Delete still fails with 409 turn_in_progress.
      await assert.rejects(
        () => driver.deleteSession(id),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "turn_in_progress",
      );

      // End the foreground turn while launching live background work (vendor notification + disk async shell).
      transport.resolvePrompt("end_turn");
      await waitFor(() => !driver.hasActiveManagedTurn(id));

      // Simulate browser disconnect clearing `activeTails` (`stopWatching()`), then append live async shell.
      driver.stopWatching();
      await fs.appendFile(
        eventsPath,
        jsonl(
          {
            type: "tool.execution_start",
            id: "live-shell-start",
            timestamp: "2026-12-31T11:13:32.000Z",
            data: {
              toolCallId: "call-live-shell",
              toolName: "bash",
              arguments: {
                command: "sleep 60",
                description: "Live shell",
                mode: "async",
              },
            },
          },
          {
            type: "tool.execution_complete",
            id: "live-shell-done",
            timestamp: "2026-12-31T11:13:32.100Z",
            data: {
              toolCallId: "call-live-shell",
              success: true,
              result: { content: "Started (shellId: 0)" },
            },
          },
        ),
      );
      // Emit vendor `subagent.started` without `agentId`, then reconcile on disk with `agentId`.
      transport.emit({
        jsonrpc: "2.0",
        ...COPILOT_BACKGROUND_TASK_FIXTURES.acpVendorNotifications[5],
      });
      await fs.appendFile(
        eventsPath,
        jsonl(COPILOT_BACKGROUND_TASK_FIXTURES.diskEventsRecords[1]),
      );

      const snap = await driver.getSession(id);
      assert.strictEqual(snap?.capabilities.deleteSession, true);
      assert.deepStrictEqual(snap?.activity, {
        backgroundRunning: 1,
        subagentsRunning: 1,
        unknown: 2,
        evidence: "runtime",
      });

      // Unconfirmed delete fails closed with 409 background_tasks_running.
      await assert.rejects(
        () => driver.deleteSession(id),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "background_tasks_running" &&
          /1 background command and 1 subagent/.test(err.message),
      );
      // Runtime was NOT closed on unconfirmed rejection.
      assert.strictEqual(transport.closed, false);

      // Reconcile vendor `subagent.completed` + disk `shell_completed` -> runtime counts clear
      // (leaving only the 2 historical pre-runtime transcript `unknown` tasks).
      transport.emit({
        jsonrpc: "2.0",
        ...COPILOT_BACKGROUND_TASK_FIXTURES.acpVendorNotifications[6],
      });
      await fs.appendFile(
        eventsPath,
        jsonl(COPILOT_BACKGROUND_TASK_FIXTURES.diskEventsRecords[0]),
      );
      const cleared = await driver.getSession(id);
      assert.deepStrictEqual(cleared?.activity, {
        backgroundRunning: 0,
        subagentsRunning: 0,
        unknown: 2,
        evidence: "transcript",
      });

      // Start another live subagent and verify confirmed delete (`confirmBackgroundStop: true`)
      // tears down the runtime and removes `events.jsonl`.
      transport.emit({
        jsonrpc: "2.0",
        method: "github.com/copilot/sessionEvent",
        params: {
          sessionId: id,
          type: "subagent.started",
          data: {
            toolCallId: "call-confirm-del",
            agentDisplayName: "cleanup-sub",
            executionMode: "background",
          },
        },
      });
      const beforeConfirmedDel = await driver.getSession(id);
      assert.strictEqual(beforeConfirmedDel?.activity?.subagentsRunning, 1);

      await driver.deleteSession(id, { confirmBackgroundStop: true });
      assert.strictEqual(transport.closed, true);
      await assert.rejects(() => fs.stat(eventsPath));
    } finally {
      driver.dispose();
    }
  });

  test("Copilot idle-release deferral remains disabled by default even when background tracker has an active task (Phase 0a Exp 1)", async () => {
    const id = "22222222-3333-4444-8555-888888888888";
    await seedCopilotSession(tmpDir, id, workspaceDir);
    const transport = new ScriptedAcpTransport({ pid: 5511 });
    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      idleTimeoutMs: 40,
      createTransport: () => transport,
    });
    try {
      await driver.sendMessage(id, { text: "Run task" });
      transport.emit({
        jsonrpc: "2.0",
        method: "github.com/copilot/sessionEvent",
        params: {
          sessionId: id,
          type: "subagent.started",
          data: {
            toolCallId: "call-no-defer",
            agentDisplayName: "bg-sub",
            executionMode: "background",
          },
        },
      });
      transport.resolvePrompt("end_turn");
      await waitFor(() => transport.closed, 1_000);
      const after = await driver.getSession(id);
      assert.strictEqual(after?.activity, undefined);
    } finally {
      driver.dispose();
    }
  });

  // ---------------------------------------------------------------------------
  // Antigravity CLI
  // ---------------------------------------------------------------------------

  test("Antigravity classifies companion tools as 'other' with accurate verbs and parses SYSTEM_MESSAGE notices neutrally", () => {
    assert.strictEqual(classifyAgyToolKind("manage_task"), "other");
    assert.strictEqual(classifyAgyToolKind("schedule"), "other");
    assert.strictEqual(classifyAgyToolKind("manage_subagents"), "other");
    assert.strictEqual(classifyAgyToolKind("send_message"), "other");
    assert.strictEqual(classifyAgyToolKind("define_subagent"), "other");
    assert.strictEqual(classifyAgyToolKind("invoke_subagent"), "subagent");
    assert.strictEqual(classifyAgyToolKind("run_workflow"), "subagent");

    // Ordinary system prompts / internal briefs still return undefined.
    assert.strictEqual(parseAgySystemMessageNotice("system prompt"), undefined);
    assert.strictEqual(
      parseAgySystemMessageNotice("Internal subagent brief"),
      undefined,
    );

    // Server-restart stop-all notice parses as stopAllShellTasks.
    const restartNotice = parseAgySystemMessageNotice(
      "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-31T11:20:00Z sender=system priority=MESSAGE_PRIORITY_HIGH content=Server restarted and stopped all running tasks.\n</SYSTEM_MESSAGE>",
    );
    assert.ok(restartNotice);
    assert.strictEqual(restartNotice.stopAllShellTasks, true);
    assert.strictEqual(restartNotice.status, "cancelled");

    const state = {
      seq: 0,
      pendingToolCallIds: [] as Array<{
        callId: string;
        name: string;
        nativeId?: string;
        question?: boolean;
      }>,
    };

    const companionStep = {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-31T11:13:37Z",
      tool_calls: [
        {
          name: "manage_task",
          args: { Action: '"status"', TaskId: '"task-2"' },
        },
        {
          name: "manage_task",
          args: { Action: '"list"' },
        },
        {
          name: "manage_task",
          args: { Action: '"kill"', TaskId: '"task-2"' },
        },
        {
          name: "schedule",
          args: { Prompt: '"Check deploy status"' },
        },
        {
          name: "manage_subagents",
          args: { Action: '"list"' },
        },
        {
          name: "send_message",
          args: { Recipient: '"child-1"', Message: '"hi"' },
        },
        {
          name: "define_subagent",
          args: { Name: '"verifier"' },
        },
      ],
    };

    const toolEvents = normalizeAgyTranscriptLine(
      JSON.stringify(companionStep),
      state,
    );
    const summaries = toolEvents
      .filter((e) => e.type === "tool_call")
      .map((e) => ({ name: e.name, kind: e.kind, summary: e.summary }));
    assert.deepStrictEqual(summaries, [
      { name: "manage_task", kind: "other", summary: "status task-2" },
      { name: "manage_task", kind: "other", summary: "list" },
      { name: "manage_task", kind: "other", summary: "stop task-2" },
      {
        name: "schedule",
        kind: "other",
        summary: "Check deploy status",
      },
      { name: "manage_subagents", kind: "other", summary: "list" },
      {
        name: "send_message",
        kind: "other",
        summary: "child-1",
      },
      {
        name: "define_subagent",
        kind: "other",
        summary: "verifier",
      },
    ]);

    // Replay real Phase 0a Antigravity transcript records (task-2 completion + subagent reply)
    // after a completed final answer and confirm passive neutrality.
    const finalState: Parameters<typeof normalizeAgyTranscriptLine>[1] = {
      seq: 0,
      pendingToolCallIds: [],
      hasPrompt: true,
      finalStep: 4,
      contentStep: 4,
      lastStepKind: "planner_final",
    };
    const taskNoticeEvents = normalizeAgyTranscriptLine(
      JSON.stringify(ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.transcriptRecords[1]),
      finalState,
    );
    assert.strictEqual(taskNoticeEvents.length, 1);
    const taskNotice = taskNoticeEvents[0];
    assert.strictEqual(taskNotice.type, "agent_notice");
    assert.strictEqual(taskNotice.origin, "background_task");
    assert.strictEqual(taskNotice.taskId, "shell-task-2");
    assert.strictEqual(taskNotice.status, "completed");
    assert.strictEqual(taskNotice.opensTurn, undefined);

    const subNoticeEvents = normalizeAgyTranscriptLine(
      JSON.stringify(ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.transcriptRecords[3]),
      finalState,
    );
    assert.strictEqual(subNoticeEvents.length, 1);
    const subNotice = subNoticeEvents[0];
    assert.strictEqual(subNotice.type, "agent_notice");
    assert.strictEqual(subNotice.origin, "subagent");
    assert.strictEqual(
      subNotice.taskId,
      `sub-${ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.childConversationId}`,
    );
    assert.strictEqual(subNotice.status, "completed");
    assert.strictEqual(subNotice.text, "AGY_SUB_OK");
    assert.strictEqual(subNotice.opensTurn, undefined);

    // Passive notices must NOT mutate turn completion or lastStepKind.
    assert.strictEqual(finalState.finalStep, 4);
    assert.strictEqual(finalState.contentStep, 4);
    assert.strictEqual(finalState.lastStepKind, "planner_final");
    assert.strictEqual(finalState.maxStepIndex, 13);
  });

  test("Antigravity defers idle release across stopWatching() for background tasks/subagents, resets 60s timer on completion, honors log-growth & 30-min ceiling, and respects external-owner-wins", async () => {
    const id = ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.parentConversationId;
    await seedAgyManagedSession(tmpDir, id);
    const transcriptPath = path.join(
      tmpDir,
      "brain",
      id,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    // Historical pre-runtime RUNNING task at step_index 1 MUST NOT trigger deferral.
    await fs.appendFile(
      transcriptPath,
      jsonl({
        step_index: 1,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-31T10:00:00Z",
        content: `Tool is running as a background task with task id: ${id}/task-1\nTask Description: old historical task`,
      }),
    );

    let nowMs = 1_000_000;
    let externallyLocked = false;
    let logSize = 100;
    let logMtimeMs = 1_000_000;
    const transport = new ScriptedAcpTransport({ pid: 7210 });
    const driver = new AgyDriver({
      getAgyHome: () => tmpDir,
      getHomeDir: () => tmpDir,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => externallyLocked,
      fetchAcpSessionList: async () => [
        { sessionId: id, cwd: workspaceDir, title: "Agy BG Test" },
      ],
      createTransport: () => transport,
      idleTimeoutMs: 45,
      backgroundIdleMaxMs: 500,
      now: () => nowMs,
      probeTaskLogActivity: async () => ({
        size: logSize,
        mtimeMs: logMtimeMs,
      }),
    });

    try {
      await driver.sendMessage(id, { text: "Run background command" });
      // Historical step_index 1 was not imported into the live runtime tracker
      // (remains transcript-evidence `unknown: 1`, never runtime-confirmed).
      const before = await driver.getSession(id);
      assert.deepStrictEqual(before?.activity, {
        backgroundRunning: 0,
        subagentsRunning: 0,
        unknown: 1,
        evidence: "transcript",
      });

      // Append live background shell (step 2) + subagent (step 11) and finish foreground turn.
      await fs.appendFile(
        transcriptPath,
        jsonl(
          ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.transcriptRecords[0],
          ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.transcriptRecords[2],
        ),
      );
      transport.resolvePrompt("end_turn");
      await waitFor(() => !driver.hasActiveManagedTurn(id));

      // Simulate browser disconnect (`stopWatching()` clears `activeTails`).
      driver.stopWatching();

      // Advance time slightly (< ceiling) and wait past idleTimeoutMs: runtime MUST stay open!
      nowMs += 200;
      await sleep(110);
      assert.strictEqual(transport.closed, false);

      // Grow task log -> extends inactivity window beyond initial 500ms ceiling.
      logSize = 250;
      logMtimeMs = nowMs;
      nowMs += 400; // total elapsed 600ms > 500ms, but log grew at tick!
      await sleep(75);
      assert.strictEqual(transport.closed, false);

      // Complete both background tasks on disk -> `becameEmpty` resets the idle timer
      // for a fresh interval (runtime must NOT close immediately on the completion tick),
      // then the next idle tick releases cleanly.
      const completedAt = Date.now();
      await fs.appendFile(
        transcriptPath,
        jsonl(
          ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.transcriptRecords[1],
          ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.transcriptRecords[3],
        ),
      );
      await waitFor(async () => {
        const act = (await driver.getSession(id))?.activity;
        return (
          act?.backgroundRunning === 0 &&
          act?.subagentsRunning === 0 &&
          act?.evidence === "transcript"
        );
      }, 1_000);
      // Immediately after completion is observed, the runtime should remain open
      // for a fresh idle interval before closing.
      assert.strictEqual(transport.closed, false);
      await waitFor(() => transport.closed, 1_500);
      assert.ok(Date.now() - completedAt >= 40);
      assert.deepStrictEqual((await driver.getSession(id))?.activity, {
        backgroundRunning: 0,
        subagentsRunning: 0,
        unknown: 1,
        evidence: "transcript",
      });
    } finally {
      driver.dispose();
    }

    // Second runtime: verify hard 30-minute inactivity ceiling releases a silent hung task,
    // and third runtime: verify external-owner-wins tears down immediately on deferral tick.
    const transport2 = new ScriptedAcpTransport({ pid: 7211 });
    nowMs = 2_000_000;
    logSize = 50;
    logMtimeMs = 2_000_000;
    const driver2 = new AgyDriver({
      getAgyHome: () => tmpDir,
      getHomeDir: () => tmpDir,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => externallyLocked,
      fetchAcpSessionList: async () => [
        { sessionId: id, cwd: workspaceDir, title: "Agy BG Test" },
      ],
      createTransport: () => transport2,
      idleTimeoutMs: 40,
      backgroundIdleMaxMs: 300,
      now: () => nowMs,
      probeTaskLogActivity: async () => ({
        size: logSize,
        mtimeMs: logMtimeMs,
      }),
    });
    try {
      await driver2.sendMessage(id, { text: "Run silent hung task" });
      await fs.appendFile(
        transcriptPath,
        jsonl({
          step_index: 20,
          source: "MODEL",
          type: "GENERIC",
          status: "RUNNING",
          created_at: "2026-12-31T11:30:00Z",
          content: `Tool is running as a background task with task id: ${id}/task-20\nTask Description: hung daemon`,
        }),
      );
      transport2.resolvePrompt("end_turn");
      await waitFor(() => !driver2.hasActiveManagedTurn(id));
      await sleep(75);
      assert.strictEqual(transport2.closed, false);

      // Advance clock past hard ceiling with zero log/transcript growth -> must release!
      nowMs += 400;
      await waitFor(() => transport2.closed, 1_500);
    } finally {
      driver2.dispose();
    }

    // External-owner-wins on deferral tick.
    const transport3 = new ScriptedAcpTransport({ pid: 7212 });
    nowMs = 3_000_000;
    const driver3 = new AgyDriver({
      getAgyHome: () => tmpDir,
      getHomeDir: () => tmpDir,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => externallyLocked,
      fetchAcpSessionList: async () => [
        { sessionId: id, cwd: workspaceDir, title: "Agy BG Test" },
      ],
      createTransport: () => transport3,
      idleTimeoutMs: 40,
      backgroundIdleMaxMs: 10_000,
      now: () => nowMs,
    });
    try {
      await driver3.sendMessage(id, {
        text: "Run task before external take-over",
      });
      await fs.appendFile(
        transcriptPath,
        jsonl({
          step_index: 30,
          source: "MODEL",
          type: "GENERIC",
          status: "RUNNING",
          created_at: "2026-12-31T11:40:00Z",
          content: `Tool is running as a background task with task id: ${id}/task-30\nTask Description: takeover task`,
        }),
      );
      transport3.resolvePrompt("end_turn");
      await waitFor(() => !driver3.hasActiveManagedTurn(id));
      await sleep(75);
      assert.strictEqual(transport3.closed, false);

      // External TUI takes ownership -> next deferral tick MUST tear down immediately.
      externallyLocked = true;
      await waitFor(() => transport3.closed, 1_500);
    } finally {
      driver3.dispose();
    }
  });

  test("Antigravity guards bypassPermissions restart with 409 session_busy and enforces Delete-with-warning", async () => {
    // Use default home layout (`<home>/.gemini/antigravity-cli`) so deleteSession is enabled.
    const fakeHome = path.join(tmpDir, "fake-home");
    const agyHome = path.join(fakeHome, ".gemini", "antigravity-cli");
    const id = ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.parentConversationId;
    await seedAgyManagedSession(agyHome, id);
    const convDir = path.join(agyHome, "conversations");
    await fs.mkdir(convDir, { recursive: true });
    await fs.writeFile(path.join(convDir, `${id}.db`), "db", "utf8");
    const transcriptPath = path.join(
      agyHome,
      "brain",
      id,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );

    const cfgState = {
      model: "gemini-4-neon",
      thought_level: "high",
      mode: "default",
    };
    const transport = new ScriptedAcpTransport({
      pid: 7220,
      config: {
        state: cfgState,
        build: (s) => agyConfigOptions(s),
      },
    });
    let deleteInvocations = 0;
    const driver = new AgyDriver({
      getHomeDir: () => fakeHome,
      getAgyHome: () => agyHome,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
      probePresenceLockForDelete: async () => "unlocked",
      runDeleteCommand: async (nativeId) => {
        deleteInvocations += 1;
        await fs.rm(path.join(convDir, `${nativeId}.db`), { force: true });
        return { code: 0, timedOut: false, stderr: "" };
      },
      fetchAcpSessionList: async () => [
        { sessionId: id, cwd: workspaceDir, title: "Agy Delete Guard" },
      ],
      createTransport: () => transport,
      idleTimeoutMs: 5_000,
    });

    try {
      await driver.sendMessage(id, { text: "Start bg shell" });

      // Foreground turn active -> Delete still returns 409 turn_in_progress.
      await assert.rejects(
        () => driver.deleteSession(id),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "turn_in_progress",
      );

      await fs.appendFile(
        transcriptPath,
        jsonl(ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.transcriptRecords[0]),
      );
      transport.resolvePrompt("end_turn");
      await waitFor(() => !driver.hasActiveManagedTurn(id));

      const snap = await driver.getSession(id);
      assert.strictEqual(snap?.capabilities.deleteSession, true);
      assert.deepStrictEqual(snap?.activity, {
        backgroundRunning: 1,
        subagentsRunning: 0,
        unknown: 0,
        evidence: "runtime",
      });

      // Toggling `bypassPermissions` requires closing the idle runtime; must reject
      // with `409 session_busy` instead of silently killing the running background task.
      await assert.rejects(
        () =>
          driver.updateSessionConfig(id, {
            permissionMode: "bypassPermissions",
          }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
      assert.strictEqual(transport.closed, false);

      // Unconfirmed Delete fails closed with `409 background_tasks_running`.
      await assert.rejects(
        () => driver.deleteSession(id),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "background_tasks_running" &&
          /1 background command/.test(err.message),
      );
      assert.strictEqual(transport.closed, false);
      assert.strictEqual(deleteInvocations, 0);

      // Confirmed Delete (`confirmBackgroundStop: true`) closes runtime and deletes session.
      await driver.deleteSession(id, { confirmBackgroundStop: true });
      assert.strictEqual(transport.closed, true);
      assert.strictEqual(deleteInvocations, 1);
      await assert.rejects(() => fs.stat(path.join(agyHome, "brain", id)));
    } finally {
      driver.dispose();
    }
  });

  test("Antigravity parseAgySystemMessageNotice treats explicit exit code as authoritative and requires UUID for subagent senders", () => {
    const okWithErrorStdout = parseAgySystemMessageNotice(
      `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-31T12:00:00Z sender=parent-1/task-7 priority=MESSAGE_PRIORITY_HIGH content=Command exited with code 0.\nOutput:\n0 errors found; server stopped cleanly; 0 failed\n</SYSTEM_MESSAGE>`,
    );
    assert.ok(okWithErrorStdout);
    assert.strictEqual(okWithErrorStdout.origin, "background_task");
    assert.strictEqual(okWithErrorStdout.taskId, "shell-task-7");
    assert.strictEqual(okWithErrorStdout.status, "completed");

    const failedExitCode = parseAgySystemMessageNotice(
      `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-31T12:00:01Z sender=parent-1/task-8 priority=MESSAGE_PRIORITY_HIGH content=Command exited with code 2.\nOutput:\nall good\n</SYSTEM_MESSAGE>`,
    );
    assert.ok(failedExitCode);
    assert.strictEqual(failedExitCode.status, "failed");

    const cancelledNoExitCode = parseAgySystemMessageNotice(
      `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-31T12:00:02Z sender=parent-1/task-9 priority=MESSAGE_PRIORITY_HIGH content=Task was stopped by user.\n</SYSTEM_MESSAGE>`,
    );
    assert.ok(cancelledNoExitCode);
    assert.strictEqual(cancelledNoExitCode.status, "cancelled");

    // Non-UUID system senders (`scheduler`, `cron`, `timer`, `parent`, `user`) must NOT be misclassified as subagents.
    for (const nonSubagentSender of [
      "scheduler",
      "cron-1",
      "timer",
      "parent",
      "user",
    ]) {
      const ignored = parseAgySystemMessageNotice(
        `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-31T12:00:03Z sender=${nonSubagentSender} priority=MESSAGE_PRIORITY_HIGH content=Reminder fired\n</SYSTEM_MESSAGE>`,
      );
      assert.strictEqual(
        ignored,
        undefined,
        `sender=${nonSubagentSender} must not be classified as a subagent`,
      );
    }

    // Valid UUID sender IS classified as a subagent notice.
    const subNotice = parseAgySystemMessageNotice(
      `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-31T12:00:04Z sender=${ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.childConversationId} priority=MESSAGE_PRIORITY_HIGH content=SUB_DONE\n</SYSTEM_MESSAGE>`,
    );
    assert.ok(subNotice);
    assert.strictEqual(subNotice.origin, "subagent");
    assert.strictEqual(
      subNotice.taskId,
      `sub-${ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.childConversationId}`,
    );
  });

  test("Antigravity guards mid-turn deferred bypassPermissions restart inside sendMessage with 409 session_busy", async () => {
    const id = "aaaaaaaa-1111-4222-8333-444444444444";
    await seedAgyManagedSession(tmpDir, id);
    const transcriptPath = path.join(
      tmpDir,
      "brain",
      id,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const cfgState = {
      model: "gemini-4-neon",
      thought_level: "high",
      mode: "default",
    };
    const transport = new ScriptedAcpTransport({
      pid: 7230,
      config: {
        state: cfgState,
        build: (s) => agyConfigOptions(s),
      },
    });
    const driver = new AgyDriver({
      getAgyHome: () => tmpDir,
      getHomeDir: () => tmpDir,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
      fetchAcpSessionList: async () => [
        { sessionId: id, cwd: workspaceDir, title: "Mid-turn bypass test" },
      ],
      createTransport: () => transport,
      idleTimeoutMs: 5_000,
    });

    try {
      await driver.sendMessage(id, { text: "Turn 1" });
      // Toggle bypassPermissions mid-turn -> deferred into pendingConfigOverrides.
      await driver.updateSessionConfig(id, {
        permissionMode: "bypassPermissions",
      });
      await fs.appendFile(
        transcriptPath,
        jsonl({
          step_index: 2,
          source: "MODEL",
          type: "GENERIC",
          status: "RUNNING",
          created_at: "2026-12-31T12:00:00Z",
          content: `Tool is running as a background task with task id: ${id}/task-2\nTask Description: active daemon`,
        }),
      );
      transport.resolvePrompt("end_turn");
      await waitFor(() => !driver.hasActiveManagedTurn(id));

      // Sending follow-up message would restart idle runtime for bypassPermissions ->
      // MUST fail with 409 session_busy and keep runtime + background task alive.
      await assert.rejects(
        () => driver.sendMessage(id, { text: "Follow-up" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
      assert.strictEqual(transport.closed, false);
    } finally {
      driver.dispose();
    }
  });

  test("Antigravity preserves Plan mode in idleConfigs across background completion and keeps tracker intact when sendMessage races evaluateIdleRelease", async () => {
    const id = "bbbbbbbb-1111-4222-8333-444444444444";
    await seedAgyManagedSession(tmpDir, id);
    const transcriptPath = path.join(
      tmpDir,
      "brain",
      id,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const cfgState = {
      model: "gemini-4-neon",
      thought_level: "high",
      mode: "plan",
    };
    let resolveLockProbe: ((locked: boolean) => void) | undefined;
    let blockNextLockProbe = false;
    const transport = new ScriptedAcpTransport({
      pid: 7240,
      config: {
        state: cfgState,
        build: (s) => agyConfigOptions(s),
      },
    });
    const driver = new AgyDriver({
      getAgyHome: () => tmpDir,
      getHomeDir: () => tmpDir,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => {
        if (blockNextLockProbe) {
          blockNextLockProbe = false;
          return new Promise<boolean>((resolve) => {
            resolveLockProbe = resolve;
          });
        }
        return false;
      },
      fetchAcpSessionList: async () => [
        { sessionId: id, cwd: workspaceDir, title: "Race & Plan test" },
      ],
      createTransport: () => transport,
      idleTimeoutMs: 60,
    });

    try {
      await driver.sendMessage(id, { text: "Turn 1 in Plan mode" });
      await fs.appendFile(
        transcriptPath,
        jsonl({
          step_index: 2,
          source: "MODEL",
          type: "GENERIC",
          status: "RUNNING",
          created_at: "2026-12-31T12:00:00Z",
          content: `Tool is running as a background task with task id: ${id}/task-2\nTask Description: slow task`,
        }),
      );
      blockNextLockProbe = true;
      transport.resolvePrompt("end_turn");
      await waitFor(() => !driver.hasActiveManagedTurn(id));

      // Wait until evaluateIdleRelease is paused inside isPresenceLocked.
      await waitFor(() => resolveLockProbe !== undefined, 1_000);
      // Concurrent sendMessage starts a new turn while evaluateIdleRelease is blocked.
      await driver.sendMessage(id, { text: "Turn 2 racing idle eval" });
      // Resolve the stale lock probe as `true` (simulating our own child's presence lock).
      resolveLockProbe!(true);
      await sleep(30);

      // Runtime MUST remain open and background tracker MUST NOT have been wiped!
      assert.strictEqual(transport.closed, false);
      const midSnap = await driver.getSession(id);
      assert.strictEqual(midSnap?.activity?.backgroundRunning, 1);

      // Finish Turn 2, then complete task-2 on disk (updating transcript mtime).
      transport.resolvePrompt("end_turn");
      await waitFor(() => !driver.hasActiveManagedTurn(id));
      await sleep(20);
      await fs.appendFile(
        transcriptPath,
        jsonl({
          step_index: 5,
          source: "SYSTEM",
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: "2026-12-31T12:00:10Z",
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-31T12:00:10Z sender=${id}/task-2 priority=MESSAGE_PRIORITY_HIGH content=Command exited with code 0.\n</SYSTEM_MESSAGE>`,
        }),
      );
      await waitFor(() => transport.closed, 1_500);

      // Plan mode MUST survive idle release despite the background completion bumping transcript mtime.
      const afterRelease = await driver.getSession(id);
      assert.strictEqual(afterRelease?.config?.permissionMode, "plan");
    } finally {
      driver.dispose();
    }
  });

  test("Antigravity interruptTurn clears killed shell tasks and send_message re-tracks resumed subagent", async () => {
    const id = "cccccccc-1111-4222-8333-444444444444";
    const childId = ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.childConversationId;
    await seedAgyManagedSession(tmpDir, id);
    const transcriptPath = path.join(
      tmpDir,
      "brain",
      id,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const transport = new ScriptedAcpTransport({ pid: 7250 });
    const driver = new AgyDriver({
      getAgyHome: () => tmpDir,
      getHomeDir: () => tmpDir,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
      fetchAcpSessionList: async () => [
        { sessionId: id, cwd: workspaceDir, title: "Cancel & resume test" },
      ],
      createTransport: () => transport,
      idleTimeoutMs: 5_000,
    });

    try {
      await driver.sendMessage(id, { text: "Spawn shell and subagent" });
      await fs.appendFile(
        transcriptPath,
        jsonl(
          {
            step_index: 2,
            source: "MODEL",
            type: "GENERIC",
            status: "RUNNING",
            created_at: "2026-12-31T12:00:00Z",
            content: `Tool is running as a background task with task id: ${id}/task-2\nTask Description: daemon`,
          },
          {
            step_index: 3,
            source: "MODEL",
            type: "GENERIC",
            status: "DONE",
            created_at: "2026-12-31T12:00:01Z",
            // Include nested JSON object to verify balanced-brace subagent parser.
            content: `Created the following subagent: {"meta":{"role":"research"},"conversationId":"${childId}"}`,
          },
        ),
      );
      const activeSnap = await driver.getSession(id);
      assert.strictEqual(activeSnap?.activity?.backgroundRunning, 1);
      assert.strictEqual(activeSnap?.activity?.subagentsRunning, 1);

      // Stop the foreground turn (`session/cancel`): shell task is cleared, subagent stays tracked.
      await driver.interruptTurn(id);
      transport.resolvePrompt("cancelled");
      await waitFor(() => !driver.hasActiveManagedTurn(id));
      const afterCancel = await driver.getSession(id);
      assert.strictEqual(afterCancel?.activity?.backgroundRunning, 0);
      assert.strictEqual(afterCancel?.activity?.subagentsRunning, 1);

      // Subagent replies (asking for guidance) -> temporarily clears subagent count.
      await fs.appendFile(
        transcriptPath,
        jsonl({
          step_index: 4,
          source: "SYSTEM",
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: "2026-12-31T12:00:05Z",
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-31T12:00:05Z sender=${childId} priority=MESSAGE_PRIORITY_HIGH content=Need guidance?\n</SYSTEM_MESSAGE>`,
        }),
      );
      const afterAsk = await driver.getSession(id);
      assert.strictEqual(afterAsk?.activity, undefined);

      // Parent replies via `send_message` -> subagent is re-tracked as running.
      await fs.appendFile(
        transcriptPath,
        jsonl({
          step_index: 5,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-31T12:00:06Z",
          tool_calls: [
            {
              name: "send_message",
              args: { Recipient: `"${childId}"`, Message: `"Proceed"` },
            },
          ],
        }),
      );
      const afterResume = await driver.getSession(id);
      assert.strictEqual(afterResume?.activity?.subagentsRunning, 1);
    } finally {
      driver.dispose();
    }
  });

  test("Copilot reconciles vendor subagent.started -> vendor agent_idle -> disk subagent.started without leaving orphaned sub-call key, strips trailing punctuation from shellId, and fails closed on events.jsonl truncation", async () => {
    const id = "dddddddd-1111-4222-8333-444444444444";
    const agentId = COPILOT_BACKGROUND_TASK_FIXTURES.agentId;
    await seedCopilotSession(tmpDir, id, workspaceDir);
    const eventsPath = path.join(tmpDir, "session-state", id, "events.jsonl");

    const transport = new ScriptedAcpTransport({ pid: 5520 });
    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      idleTimeoutMs: 5_000,
      createTransport: () => transport,
    });

    try {
      await driver.sendMessage(id, { text: "Run subagent and async shell" });
      // 1. Vendor subagent.started arrives first without agentId -> tracks `sub-call-c1`.
      transport.emit({
        jsonrpc: "2.0",
        method: "github.com/copilot/sessionEvent",
        params: {
          sessionId: id,
          type: "subagent.started",
          data: {
            toolCallId: "c1",
            agentDisplayName: "racy-sub",
            executionMode: "background",
          },
        },
      });
      assert.strictEqual(
        (await driver.getSession(id))?.activity?.subagentsRunning,
        1,
      );

      // 2. Vendor system.notification(agent_idle) arrives with ONLY agentId BEFORE disk subagent.started is polled.
      transport.emit({
        jsonrpc: "2.0",
        method: "github.com/copilot/sessionEvent",
        params: {
          sessionId: id,
          type: "system.notification",
          data: {
            content: "agent idle",
            kind: { type: "agent_idle", agentId },
          },
        },
      });

      // 3. Disk subagent.started arrives with BOTH toolCallId and agentId -> MUST clear orphaned `sub-call-c1`!
      // Also append async shell whose output has trailing punctuation (`shellId: 0.`) and verify completion clears `shell-0`.
      await fs.appendFile(
        eventsPath,
        jsonl(
          {
            type: "subagent.started",
            id: "d-sub-1",
            timestamp: "2026-12-31T12:00:01Z",
            agentId,
            data: { toolCallId: "c1", agentName: "racy-sub" },
          },
          {
            type: "tool.execution_start",
            id: "d-sh-1",
            timestamp: "2026-12-31T12:00:02Z",
            data: {
              toolCallId: "call-sh-punct",
              toolName: "bash",
              arguments: { command: "sleep 10", mode: "async" },
            },
          },
          {
            type: "tool.execution_complete",
            id: "d-sh-2",
            timestamp: "2026-12-31T12:00:02.1Z",
            data: {
              toolCallId: "call-sh-punct",
              success: true,
              result: { content: "Started async shell with shellId: 0." },
            },
          },
        ),
      );
      transport.resolvePrompt("end_turn");
      await waitFor(() => !driver.hasActiveManagedTurn(id));

      const snapAfter = await driver.getSession(id);
      assert.deepStrictEqual(snapAfter?.activity, {
        backgroundRunning: 1,
        subagentsRunning: 0,
        unknown: 0,
        evidence: "runtime",
      });

      // Confirm shell-0 completes cleanly via `shellId: "0"` (not stuck on `0.`).
      transport.emit({
        jsonrpc: "2.0",
        method: "github.com/copilot/sessionEvent",
        params: {
          sessionId: id,
          type: "system.notification",
          data: {
            content: "done",
            kind: { type: "shell_completed", shellId: "0" },
          },
        },
      });
      assert.strictEqual((await driver.getSession(id))?.activity, undefined);

      // Truncate/rewrite events.jsonl mid-runtime across stopWatching() -> unconfirmed delete fails closed with 409 background_tasks_running (confirmable in UI).
      driver.stopWatching();
      await fs.writeFile(
        eventsPath,
        jsonl({
          type: "session.start",
          id: "s-new",
          timestamp: "2026-12-31T12:05:00Z",
          data: { sessionId: id, context: { cwd: workspaceDir } },
        }),
        "utf8",
      );
      await assert.rejects(
        () => driver.deleteSession(id),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "background_tasks_running",
      );
      assert.strictEqual(transport.closed, false);

      // Confirmed delete still succeeds.
      await driver.deleteSession(id, { confirmBackgroundStop: true });
      assert.strictEqual(transport.closed, true);
    } finally {
      driver.dispose();
    }
  });

  test("Antigravity and Copilot fail-closed permission RPC timeouts still close diverged runtimes even with active background tasks", async () => {
    // 1. Antigravity: idle PATCH `plan` -> `accept-edits` times out while a background task is active.
    const agyId = "eeeeeeee-1111-4222-8333-444444444444";
    await seedAgyManagedSession(tmpDir, agyId);
    const agyTranscriptPath = path.join(
      tmpDir,
      "brain",
      agyId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const agyCfgState = {
      model: "gemini-4-neon",
      thought_level: "high",
      mode: "plan",
    };
    const agyTransport = new ScriptedAcpTransport({
      pid: 7260,
      config: {
        state: agyCfgState,
        build: (s) => agyConfigOptions(s),
      },
    });
    const agyDriver = new AgyDriver({
      getAgyHome: () => tmpDir,
      getHomeDir: () => tmpDir,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
      fetchAcpSessionList: async () => [
        {
          sessionId: agyId,
          cwd: workspaceDir,
          title: "Agy Timeout Close Test",
        },
      ],
      createTransport: () => agyTransport,
      idleTimeoutMs: 5_000,
    });
    try {
      await agyDriver.sendMessage(agyId, { text: "Run task" });
      await fs.appendFile(
        agyTranscriptPath,
        jsonl({
          step_index: 2,
          source: "MODEL",
          type: "GENERIC",
          status: "RUNNING",
          created_at: "2026-12-31T12:00:00Z",
          content: `Tool is running as a background task with task id: ${agyId}/task-2\nTask Description: active task`,
        }),
      );
      agyTransport.resolvePrompt("end_turn");
      await waitFor(() => !agyDriver.hasActiveManagedTurn(agyId));
      assert.strictEqual(
        (await agyDriver.getSession(agyId))?.activity?.backgroundRunning,
        1,
      );

      // Simulate an ambiguous `permissionMode` RPC timeout.
      (
        agyDriver as unknown as {
          applyAgyAcpConfigPatch: (
            id: string,
            client: unknown,
            patch: Record<string, unknown>,
            appliedOut?: Record<string, unknown>,
            failureState?: { failedField?: string },
          ) => Promise<void>;
        }
      ).applyAgyAcpConfigPatch = async (
        _id,
        _client,
        _patch,
        _appliedOut,
        failureState,
      ) => {
        if (failureState) {
          failureState.failedField = "permissionMode";
        }
        throw new AcpRpcError(
          'ACP request "session/set_config_option" timed out',
          undefined,
          undefined,
          true,
        );
      };

      await assert.rejects(
        () =>
          agyDriver.updateSessionConfig(agyId, {
            permissionMode: "accept-edits",
          }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      // Fail-closed security abort MUST close the diverged child even with active background work.
      assert.strictEqual(agyTransport.closed, true);
    } finally {
      agyDriver.dispose();
    }

    // 2. Copilot: idle PATCH `off` -> `on` times out while a background subagent is active.
    const copId = "ffffffff-1111-4222-8333-444444444444";
    await seedCopilotSession(tmpDir, copId, workspaceDir);
    const copTransport = new ScriptedAcpTransport({ pid: 5530 });
    const copDriver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      idleTimeoutMs: 5_000,
      createTransport: () => copTransport,
    });
    try {
      await copDriver.sendMessage(copId, { text: "Run bg subagent" });
      copTransport.emit({
        jsonrpc: "2.0",
        method: "github.com/copilot/sessionEvent",
        params: {
          sessionId: copId,
          type: "subagent.started",
          data: {
            toolCallId: "call-timeout-sub",
            agentDisplayName: "sub-timeout",
            executionMode: "background",
          },
        },
      });
      copTransport.resolvePrompt("end_turn");
      await waitFor(() => !copDriver.hasActiveManagedTurn(copId));
      assert.strictEqual(
        (await copDriver.getSession(copId))?.activity?.subagentsRunning,
        1,
      );

      (
        copDriver as unknown as {
          applyCopilotAcpConfigPatch: (
            id: string,
            client: unknown,
            patch: Record<string, unknown>,
            appliedOut?: Record<string, unknown>,
            failureState?: { failedField?: string },
          ) => Promise<Record<string, unknown>>;
        }
      ).applyCopilotAcpConfigPatch = async (
        _id,
        _client,
        _patch,
        _appliedOut,
        failureState,
      ) => {
        if (failureState) {
          failureState.failedField = "permissionMode";
        }
        throw new AcpRpcError(
          'ACP request "session/set_config_option" timed out',
          undefined,
          undefined,
          true,
        );
      };

      await assert.rejects(
        () => copDriver.updateSessionConfig(copId, { permissionMode: "on" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      assert.strictEqual(copTransport.closed, true);
    } finally {
      copDriver.dispose();
    }
  });

  test("Antigravity probeAgyTaskLogActivity rejects ancestor symlinks and tracks child subagent transcript growth; poll failures preserve viewed ask_question deferral", async () => {
    const id = "abababab-1111-4222-8333-444444444444";
    const childId = "cdcdcdcd-1111-4222-8333-444444444444";
    await seedAgyManagedSession(tmpDir, id);
    const transcriptPath = path.join(
      tmpDir,
      "brain",
      id,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const childLogsDir = path.join(
      tmpDir,
      "brain",
      childId,
      ".system_generated",
      "logs",
    );
    await fs.mkdir(childLogsDir, { recursive: true });
    const childTranscriptPath = path.join(
      childLogsDir,
      "transcript_full.jsonl",
    );
    await fs.writeFile(childTranscriptPath, '{"step_index":0}\n', "utf8");

    let nowMs = 5_000_000;
    const transport = new ScriptedAcpTransport({ pid: 7270 });
    const driver = new AgyDriver({
      getAgyHome: () => tmpDir,
      getHomeDir: () => tmpDir,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
      fetchAcpSessionList: async () => [
        { sessionId: id, cwd: workspaceDir, title: "Child growth & symlink" },
      ],
      createTransport: () => transport,
      idleTimeoutMs: 40,
      backgroundIdleMaxMs: 300,
      now: () => nowMs,
    });

    try {
      await driver.sendMessage(id, { text: "Spawn long subagent" });
      await fs.appendFile(
        transcriptPath,
        jsonl({
          step_index: 2,
          source: "MODEL",
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-31T12:00:00Z",
          content: `Created the following subagent: {"conversationId":"${childId}"}`,
        }),
      );
      transport.resolvePrompt("end_turn");
      await waitFor(() => !driver.hasActiveManagedTurn(id));

      // First tick records baseline child transcript size/mtime.
      nowMs += 100;
      await sleep(75);
      assert.strictEqual(transport.closed, false);

      // Growing child transcript (even when transcript_full.jsonl stays empty
      // and only compact transcript.jsonl grows) resets the inactivity ceiling
      // even past initial 300ms.
      const childCompactPath = path.join(childLogsDir, "transcript.jsonl");
      await fs.writeFile(
        childCompactPath,
        '{"step_index":1,"content":"working in compact log"}\n',
        "utf8",
      );
      nowMs += 250; // total 350ms > 300ms ceiling, saved by compact child transcript growth!
      await sleep(75);
      assert.strictEqual(transport.closed, false);

      // Verify ancestor symlink outside agyHome is rejected by probeAgyTaskLogActivity.
      const outsideRoot = await fs.mkdtemp(
        path.join(os.tmpdir(), "am-phase0b-agy-escape-"),
      );
      try {
        await fs.mkdir(path.join(outsideRoot, "tasks"), { recursive: true });
        await fs.writeFile(
          path.join(outsideRoot, "tasks", "task-99.log"),
          "secret",
          "utf8",
        );
        const symlinkSessionId = "efefefef-1111-4222-8333-444444444444";
        await fs.mkdir(path.join(tmpDir, "brain", symlinkSessionId), {
          recursive: true,
        });
        await fs.symlink(
          outsideRoot,
          path.join(tmpDir, "brain", symlinkSessionId, ".system_generated"),
          "dir",
        );
        const probed = await (
          driver as unknown as {
            probeAgyTaskLogActivity: (
              nativeId: string,
              logPath: string,
            ) => Promise<{ size: number; mtimeMs: number } | undefined>;
          }
        ).probeAgyTaskLogActivity(symlinkSessionId, "task-99.log");
        assert.strictEqual(probed, undefined);
      } finally {
        await fs.rm(outsideRoot, { recursive: true, force: true });
      }
    } finally {
      driver.dispose();
    }

    // Separate runtime: verify poll-failure exhaustion still defers when a viewer
    // is reading an unanswered ask_question, and releases when not viewing a question.
    const qId = "13131313-1111-4222-8333-444444444444";
    await seedAgyManagedSession(tmpDir, qId);
    const qTranscriptPath = path.join(
      tmpDir,
      "brain",
      qId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const qTransport = new ScriptedAcpTransport({ pid: 7271 });
    const qDriver = new AgyDriver({
      getAgyHome: () => tmpDir,
      getHomeDir: () => tmpDir,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
      fetchAcpSessionList: async () => [
        { sessionId: qId, cwd: workspaceDir, title: "Question vs poll fail" },
      ],
      createTransport: () => qTransport,
      idleTimeoutMs: 35,
    });
    try {
      await qDriver.sendMessage(qId, { text: "Ask user" });
      await fs.appendFile(
        qTranscriptPath,
        jsonl({
          step_index: 2,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-31T12:00:00Z",
          tool_calls: [
            {
              name: "ask_question",
              args: {
                questions: JSON.stringify([
                  { question: "Proceed?", options: ["Yes", "No"] },
                ]),
              },
            },
          ],
        }),
      );
      qDriver.watchSession(qId);
      qTransport.resolvePrompt("end_turn");
      await waitFor(() => !qDriver.hasActiveManagedTurn(qId));
      assert.strictEqual(qDriver.hasPendingQuestion(qId), true);

      // Force pollSessionTail to fail repeatedly (> MAX_CONSECUTIVE_IDLE_POLL_FAILURES).
      (
        qDriver as unknown as {
          pollSessionTail: (
            nativeId: string,
            emitEvents: boolean,
          ) => Promise<boolean>;
        }
      ).pollSessionTail = async () => false;

      // Must remain open while viewer is reading ask_question even after >3 poll failures.
      await sleep(180);
      assert.strictEqual(qTransport.closed, false);

      // Once viewer navigates away, exhausted poll failures release the runtime.
      qDriver.unwatchSession(qId);
      await waitFor(() => qTransport.closed, 1_500);
    } finally {
      qDriver.dispose();
    }
  });

  test("Antigravity interruptTurn clears shell tasks even when RUNNING record was not polled before Stop", async () => {
    const id = "14141414-1111-4222-8333-444444444444";
    const childId = "15151515-1111-4222-8333-444444444444";
    await seedAgyManagedSession(tmpDir, id);
    const transcriptPath = path.join(
      tmpDir,
      "brain",
      id,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const transport = new ScriptedAcpTransport({ pid: 7280 });
    const driver = new AgyDriver({
      getAgyHome: () => tmpDir,
      getHomeDir: () => tmpDir,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
      fetchAcpSessionList: async () => [
        { sessionId: id, cwd: workspaceDir, title: "Unpolled cancel shell" },
      ],
      createTransport: () => transport,
      idleTimeoutMs: 5_000,
    });
    try {
      await driver.sendMessage(id, { text: "Start shell and subagent" });
      // Write RUNNING shell and subagent records WITHOUT calling getSession() before Stop.
      await fs.appendFile(
        transcriptPath,
        jsonl(
          {
            step_index: 2,
            source: "MODEL",
            type: "GENERIC",
            status: "RUNNING",
            created_at: "2026-12-31T12:00:00Z",
            content: `Tool is running as a background task with task id: ${id}/task-2\nTask Description: unpolled daemon`,
          },
          {
            step_index: 3,
            source: "MODEL",
            type: "GENERIC",
            status: "DONE",
            created_at: "2026-12-31T12:00:01Z",
            content: `Created the following subagent: {"conversationId":"${childId}"}`,
          },
        ),
      );
      await driver.interruptTurn(id);
      transport.resolvePrompt("cancelled");
      await waitFor(() => !driver.hasActiveManagedTurn(id));

      // Post-turn poll saw both records, then onAfterTurnPoll cleared the killed
      // shell while preserving the subagent.
      const snap = await driver.getSession(id);
      assert.strictEqual(snap?.activity?.backgroundRunning, 0);
      assert.strictEqual(snap?.activity?.subagentsRunning, 1);
    } finally {
      driver.dispose();
    }
  });

  test("Antigravity and Copilot recover from an initially unverified baseline poll and track subsequent live tasks", async () => {
    // 1. Antigravity: first baseline poll fails during session/load; pre-turn poll recovers cleanly.
    const agyId = "16161616-1111-4222-8333-444444444444";
    await seedAgyManagedSession(tmpDir, agyId);
    const agyTranscriptPath = path.join(
      tmpDir,
      "brain",
      agyId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    // Append a pre-runtime historical RUNNING task at step 2 that must NOT be imported.
    await fs.appendFile(
      agyTranscriptPath,
      jsonl({
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-31T11:00:00Z",
        content: `Tool is running as a background task with task id: ${agyId}/task-2\nTask Description: historical stale task`,
      }),
    );

    const agyTransport = new ScriptedAcpTransport({ pid: 7281 });
    const agyDriver = new AgyDriver({
      getAgyHome: () => tmpDir,
      getHomeDir: () => tmpDir,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
      fetchAcpSessionList: async () => [
        { sessionId: agyId, cwd: workspaceDir, title: "Agy baseline recover" },
      ],
      createTransport: () => agyTransport,
      idleTimeoutMs: 5_000,
    });
    const origAgyPoll = (
      agyDriver as unknown as {
        pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
      }
    ).pollSessionTail.bind(agyDriver);
    let agyPollCalls = 0;
    (
      agyDriver as unknown as {
        pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
      }
    ).pollSessionTail = async (nativeId, emit) => {
      agyPollCalls += 1;
      if (agyPollCalls === 1) {
        return false; // Fail initBackgroundRuntimeTracker baseline poll.
      }
      return origAgyPoll(nativeId, emit);
    };

    try {
      await agyDriver.sendMessage(agyId, { text: "Launch live task" });
      // Pre-turn poll recovered floor=2 without importing historical step 2 as runtime work.
      assert.deepStrictEqual((await agyDriver.getSession(agyId))?.activity, {
        backgroundRunning: 0,
        subagentsRunning: 0,
        unknown: 1,
        evidence: "transcript",
      });

      // New live task at step 3 IS tracked!
      await fs.appendFile(
        agyTranscriptPath,
        jsonl({
          step_index: 3,
          source: "MODEL",
          type: "GENERIC",
          status: "RUNNING",
          created_at: "2026-12-31T12:00:00Z",
          content: `Tool is running as a background task with task id: ${agyId}/task-3\nTask Description: live task`,
        }),
      );
      agyTransport.resolvePrompt("end_turn");
      await waitFor(() => !agyDriver.hasActiveManagedTurn(agyId));
      assert.strictEqual(
        (await agyDriver.getSession(agyId))?.activity?.backgroundRunning,
        1,
      );
    } finally {
      agyDriver.dispose();
    }

    // 2. Copilot: first baseline poll fails during session/load; pre-turn poll recovers cleanly without importing historical subagent.
    const copId = "17171717-1111-4222-8333-444444444444";
    await seedCopilotSession(tmpDir, copId, workspaceDir);
    const copEventsPath = path.join(
      tmpDir,
      "session-state",
      copId,
      "events.jsonl",
    );
    await fs.appendFile(
      copEventsPath,
      jsonl({
        type: "subagent.started",
        id: "hist-sub-1",
        timestamp: "2026-12-31T11:00:00Z",
        agentId: "hist-agent",
        data: { toolCallId: "hist-call", agentName: "stale-hist" },
      }),
    );

    const copTransport = new ScriptedAcpTransport({ pid: 5540 });
    const copDriver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      idleTimeoutMs: 5_000,
      createTransport: () => copTransport,
    });
    const origCopPoll = (
      copDriver as unknown as {
        pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
      }
    ).pollSessionTail.bind(copDriver);
    let copPollCalls = 0;
    (
      copDriver as unknown as {
        pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
      }
    ).pollSessionTail = async (nativeId, emit) => {
      copPollCalls += 1;
      if (copPollCalls === 1) {
        return false; // Fail initBackgroundRuntimeTracker baseline poll.
      }
      return origCopPoll(nativeId, emit);
    };

    try {
      await copDriver.sendMessage(copId, { text: "Launch live subagent" });
      assert.deepStrictEqual((await copDriver.getSession(copId))?.activity, {
        backgroundRunning: 0,
        subagentsRunning: 0,
        unknown: 1,
        evidence: "transcript",
      });

      await fs.appendFile(
        copEventsPath,
        jsonl({
          type: "subagent.started",
          id: "live-sub-1",
          timestamp: "2026-12-31T12:00:00Z",
          agentId: "live-agent",
          data: { toolCallId: "live-call", agentName: "live-worker" },
        }),
      );
      copTransport.resolvePrompt("end_turn");
      await waitFor(() => !copDriver.hasActiveManagedTurn(copId));
      assert.strictEqual(
        (await copDriver.getSession(copId))?.activity?.subagentsRunning,
        1,
      );
    } finally {
      copDriver.dispose();
    }
  });

  test("Antigravity autonomous post-notice follow-up defers idle release, guards Delete/bypass restart, settles direct text reply preserving Plan mode, and enforces inactivity ceiling", async () => {
    const fakeHome = path.join(tmpDir, "followup-home");
    const agyHome = path.join(fakeHome, ".gemini", "antigravity-cli");
    const id = "18181818-1111-4222-8333-444444444444";
    await seedAgyManagedSession(agyHome, id);
    const convDir = path.join(agyHome, "conversations");
    await fs.mkdir(convDir, { recursive: true });
    await fs.writeFile(path.join(convDir, `${id}.db`), "db", "utf8");
    const transcriptPath = path.join(
      agyHome,
      "brain",
      id,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const cfgState = {
      model: "gemini-4-neon",
      thought_level: "high",
      mode: "default",
    };
    const transport = new ScriptedAcpTransport({
      pid: 7282,
      config: {
        state: cfgState,
        build: (s) => agyConfigOptions(s),
      },
    });
    let nowMs = 8_000_000;
    const driver = new AgyDriver({
      getAgyHome: () => agyHome,
      getHomeDir: () => fakeHome,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
      probePresenceLockForDelete: async () => "unlocked",
      runDeleteCommand: async () => ({ code: 0, timedOut: false, stderr: "" }),
      fetchAcpSessionList: async () => [
        { sessionId: id, cwd: workspaceDir, title: "Follow-up test" },
      ],
      createTransport: () => transport,
      idleTimeoutMs: 50,
      backgroundIdleMaxMs: 500,
      now: () => nowMs,
    });

    try {
      // Turn 1 launches a background shell and switches to Plan mode after turn ends.
      await driver.sendMessage(id, { text: "Run task" });
      await fs.appendFile(
        transcriptPath,
        jsonl({
          step_index: 2,
          source: "MODEL",
          type: "GENERIC",
          status: "RUNNING",
          created_at: "2026-12-31T12:00:00Z",
          content: `Tool is running as a background task with task id: ${id}/task-2\nTask Description: build`,
        }),
      );
      transport.resolvePrompt("end_turn");
      await waitFor(() => !driver.hasActiveManagedTurn(id));
      await driver.updateSessionConfig(id, { permissionMode: "plan" });

      // Task completes via SYSTEM_MESSAGE (polled in pass 1).
      await fs.appendFile(
        transcriptPath,
        jsonl({
          step_index: 3,
          source: "SYSTEM",
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: "2026-12-31T12:00:05Z",
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-31T12:00:05Z sender=${id}/task-2 priority=MESSAGE_PRIORITY_HIGH content=Task id "${id}/task-2" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
        }),
      );
      assert.strictEqual((await driver.getSession(id))?.activity, undefined);

      // Autonomous tool-using follow-up starts while runtime is idle.
      await fs.appendFile(
        transcriptPath,
        jsonl({
          step_index: 4,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-31T12:00:06Z",
          tool_calls: [{ name: "read_file", args: { Path: "/tmp/out.txt" } }],
        }),
      );
      await driver.getSession(id);

      // Follow-up stays protected across >1 idle interval AND guards Delete & bypass restart.
      nowMs += 100;
      await sleep(120);
      assert.strictEqual(transport.closed, false);

      await assert.rejects(
        () => driver.deleteSession(id),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "background_tasks_running" &&
          /follow-up/i.test(err.message),
      );
      await assert.rejects(
        () =>
          driver.updateSessionConfig(id, {
            permissionMode: "bypassPermissions",
          }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );

      // Follow-up settles with final PLANNER_RESPONSE -> refreshes idle revision and preserves Plan mode.
      await sleep(15);
      await fs.appendFile(
        transcriptPath,
        jsonl({
          step_index: 5,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-31T12:00:08Z",
          content: "Build succeeded and report verified.",
        }),
      );
      await driver.getSession(id);
      await waitFor(() => transport.closed, 1_500);
      const afterRelease = await driver.getSession(id);
      assert.strictEqual(afterRelease?.config?.permissionMode, "plan");
    } finally {
      driver.dispose();
    }

    // Separate runtime: direct text-only reply (no tool calls) in a later poll
    // after completion notice also refreshes idle revision and preserves Plan mode.
    const id2 = "19191919-1111-4222-8333-444444444444";
    await seedAgyManagedSession(tmpDir, id2);
    const transcriptPath2 = path.join(
      tmpDir,
      "brain",
      id2,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const cfgState2 = {
      model: "gemini-4-neon",
      thought_level: "high",
      mode: "default",
    };
    const transport2 = new ScriptedAcpTransport({
      pid: 7283,
      config: {
        state: cfgState2,
        build: (s) => agyConfigOptions(s),
      },
    });
    const driver2 = new AgyDriver({
      getAgyHome: () => tmpDir,
      getHomeDir: () => tmpDir,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
      fetchAcpSessionList: async () => [
        { sessionId: id2, cwd: workspaceDir, title: "Direct text reply" },
      ],
      createTransport: () => transport2,
      idleTimeoutMs: 70,
    });
    try {
      await driver2.sendMessage(id2, { text: "Run task" });
      await fs.appendFile(
        transcriptPath2,
        jsonl({
          step_index: 2,
          source: "MODEL",
          type: "GENERIC",
          status: "RUNNING",
          created_at: "2026-12-31T12:00:00Z",
          content: `Tool is running as a background task with task id: ${id2}/task-2\nTask Description: check`,
        }),
      );
      transport2.resolvePrompt("end_turn");
      await waitFor(() => !driver2.hasActiveManagedTurn(id2));
      await driver2.updateSessionConfig(id2, { permissionMode: "plan" });

      // Poll 1: completion notice.
      await fs.appendFile(
        transcriptPath2,
        jsonl({
          step_index: 3,
          source: "SYSTEM",
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: "2026-12-31T12:00:05Z",
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-31T12:00:05Z sender=${id2}/task-2 priority=MESSAGE_PRIORITY_HIGH content=Task id "${id2}/task-2" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
        }),
      );
      await driver2.getSession(id2);

      // Poll 2 (separate poll, later mtime): text-only final reply (no tool calls).
      await sleep(20);
      await fs.appendFile(
        transcriptPath2,
        jsonl({
          step_index: 4,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-31T12:00:07Z",
          content: "All checks passed.",
        }),
      );
      await driver2.getSession(id2);
      await waitFor(() => transport2.closed, 1_500);
      assert.strictEqual(
        (await driver2.getSession(id2))?.config?.permissionMode,
        "plan",
      );
    } finally {
      driver2.dispose();
    }

    // Separate runtime: stalled post-notice follow-up releases once inactivity ceiling elapses.
    const id3 = "20202020-1111-4222-8333-444444444444";
    await seedAgyManagedSession(tmpDir, id3);
    const transcriptPath3 = path.join(
      tmpDir,
      "brain",
      id3,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const transport3 = new ScriptedAcpTransport({ pid: 7284 });
    let nowMs3 = 9_000_000;
    const driver3 = new AgyDriver({
      getAgyHome: () => tmpDir,
      getHomeDir: () => tmpDir,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
      fetchAcpSessionList: async () => [
        { sessionId: id3, cwd: workspaceDir, title: "Follow-up ceiling" },
      ],
      createTransport: () => transport3,
      idleTimeoutMs: 35,
      backgroundIdleMaxMs: 200,
      now: () => nowMs3,
    });
    try {
      await driver3.sendMessage(id3, { text: "Run task" });
      await fs.appendFile(
        transcriptPath3,
        jsonl({
          step_index: 2,
          source: "MODEL",
          type: "GENERIC",
          status: "RUNNING",
          created_at: "2026-12-31T12:00:00Z",
          content: `Tool is running as a background task with task id: ${id3}/task-2\nTask Description: slow`,
        }),
      );
      transport3.resolvePrompt("end_turn");
      await waitFor(() => !driver3.hasActiveManagedTurn(id3));
      await fs.appendFile(
        transcriptPath3,
        jsonl(
          {
            step_index: 3,
            source: "SYSTEM",
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            created_at: "2026-12-31T12:00:05Z",
            content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-31T12:00:05Z sender=${id3}/task-2 priority=MESSAGE_PRIORITY_HIGH content=Task id "${id3}/task-2" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
          },
          {
            step_index: 4,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-12-31T12:00:06Z",
            tool_calls: [{ name: "read_file", args: { Path: "/tmp/x" } }],
          },
        ),
      );
      await driver3.getSession(id3);
      nowMs3 += 250; // Exceeds 200ms ceiling.
      await waitFor(() => transport3.closed, 1_500);
    } finally {
      driver3.dispose();
    }
  });

  test("Delayed idle lock probe from before an intervening turn does not retire the newly idle runtime", async () => {
    const id = "21212121-1111-4222-8333-444444444444";
    await seedAgyManagedSession(tmpDir, id);

    let blockNextLockProbe = false;
    let resolveStaleProbe: ((locked: boolean) => void) | undefined;
    const transport = new ScriptedAcpTransport({ pid: 7285 });
    const driver = new AgyDriver({
      getAgyHome: () => tmpDir,
      getHomeDir: () => tmpDir,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => {
        if (blockNextLockProbe) {
          blockNextLockProbe = false;
          return new Promise<boolean>((resolve) => {
            resolveStaleProbe = resolve;
          });
        }
        return false;
      },
      fetchAcpSessionList: async () => [
        { sessionId: id, cwd: workspaceDir, title: "Stale lock probe" },
      ],
      createTransport: () => transport,
      idleTimeoutMs: 40,
    });
    try {
      await driver.sendMessage(id, { text: "Turn 1" });
      blockNextLockProbe = true;
      transport.resolvePrompt("end_turn");
      await waitFor(() => !driver.hasActiveManagedTurn(id));

      // Wait until the idle timer starts its async presence-lock probe.
      await waitFor(() => resolveStaleProbe !== undefined);

      // An intervening Turn 2 starts and completes while the old probe is still in flight.
      await driver.sendMessage(id, { text: "Turn 2" });
      transport.resolvePrompt("end_turn");
      await waitFor(() => !driver.hasActiveManagedTurn(id));

      // Now the stale probe resolves `true` (e.g. it saw our own lock during Turn 2).
      // Because `turnSeq` advanced, it MUST NOT retire the runtime immediately.
      resolveStaleProbe!(true);
      await sleep(20);
      assert.strictEqual(transport.closed, false);
    } finally {
      driver.dispose();
    }
  });

  test("Answering an idle-time subagent permission request restores idle status and re-arms idle release", async () => {
    const id = "22222222-1111-4222-8333-444444444444";
    await seedCopilotSession(tmpDir, id, workspaceDir);
    const transport = new ScriptedAcpTransport({ pid: 5541 });
    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      idleTimeoutMs: 50,
      createTransport: () => transport,
    });
    try {
      await driver.sendMessage(id, { text: "Spawn background subagent" });
      transport.resolvePrompt("end_turn");
      await waitFor(() => !driver.hasActiveManagedTurn(id));

      // While parent turn is idle, a background subagent requests permission on the ACP stream.
      transport.emit({
        jsonrpc: "2.0",
        id: "sub-perm-1",
        method: "session/request_permission",
        params: {
          sessionId: id,
          toolCall: {
            toolCallId: "sub-tc-1",
            title: "Run child command",
            kind: "execute",
            rawInput: { command: "echo hi" },
          },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject-once", name: "Reject", kind: "reject_once" },
          ],
        },
      });
      await waitFor(async () => {
        const snap = await driver.getSession(id);
        return (
          snap?.status === "waiting_approval" &&
          (snap.pendingInteractions?.length ?? 0) === 1
        );
      });

      // Let the original idle timer fire while the interaction is pending (it exits without re-arming).
      await sleep(90);
      assert.strictEqual(transport.closed, false);

      // Approve the idle-time subagent permission request.
      const pendingReqId = (await driver.getSession(id))!
        .pendingInteractions![0].requestId;
      await driver.respondInteraction(id, pendingReqId, {
        kind: "approval",
        decision: "accept",
      });

      // Status must return to `idle` (not stuck at `waiting_approval`), and idle
      // release timer must re-arm and cleanly retire the runtime once idle.
      const afterApprove = await driver.getSession(id);
      assert.strictEqual(afterApprove?.status, "idle");
      assert.strictEqual(afterApprove?.pendingInteractions, undefined);
      await waitFor(() => transport.closed, 1_500);
    } finally {
      driver.dispose();
    }
  });

  test("Antigravity and Copilot keep baselineUnverified fail-closed when both session/load and pre-dispatch polls fail", async () => {
    // 1. Antigravity: both initBackgroundRuntimeTracker and pre-dispatch poll fail;
    // post-turn verified poll MUST NOT clear baselineUnverified or release before ceiling.
    const fakeHome = path.join(tmpDir, "unverified-home");
    const agyHome = path.join(fakeHome, ".gemini", "antigravity-cli");
    const agyId = "23232323-1111-4222-8333-444444444444";
    await seedAgyManagedSession(agyHome, agyId);
    const convDir = path.join(agyHome, "conversations");
    await fs.mkdir(convDir, { recursive: true });
    await fs.writeFile(path.join(convDir, `${agyId}.db`), "db", "utf8");
    const agyTranscriptPath = path.join(
      agyHome,
      "brain",
      agyId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const agyTransport = new ScriptedAcpTransport({ pid: 7290 });
    let nowMs = 10_000_000;
    const agyDriver = new AgyDriver({
      getAgyHome: () => agyHome,
      getHomeDir: () => fakeHome,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
      probePresenceLockForDelete: async () => "unlocked",
      runDeleteCommand: async () => ({ code: 0, timedOut: false, stderr: "" }),
      fetchAcpSessionList: async () => [
        { sessionId: agyId, cwd: workspaceDir, title: "Agy double-fail" },
      ],
      createTransport: () => agyTransport,
      idleTimeoutMs: 40,
      backgroundIdleMaxMs: 300,
      now: () => nowMs,
    });
    const origAgyPoll = (
      agyDriver as unknown as {
        pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
      }
    ).pollSessionTail.bind(agyDriver);
    let agyPollCount = 0;
    (
      agyDriver as unknown as {
        pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
      }
    ).pollSessionTail = async (nativeId, emit) => {
      agyPollCount += 1;
      if (agyPollCount <= 2) {
        // Fail both session/load baseline poll and pre-dispatch poll.
        return false;
      }
      return origAgyPoll(nativeId, emit);
    };
    try {
      await agyDriver.sendMessage(agyId, { text: "Turn 1 launches task" });
      // Advance clock past the 300ms ceiling during Turn 1 to verify activity
      // refreshes on turn completion rather than measuring from session/load.
      nowMs += 400;
      await fs.appendFile(
        agyTranscriptPath,
        jsonl({
          step_index: 2,
          source: "MODEL",
          type: "GENERIC",
          status: "RUNNING",
          created_at: "2026-12-31T12:00:00Z",
          content: `Tool is running as a background task with task id: ${agyId}/task-2\nTask Description: hidden task`,
        }),
      );
      agyTransport.resolvePrompt("end_turn");
      await waitFor(() => !agyDriver.hasActiveManagedTurn(agyId));

      // Post-turn poll verified, yet baselineUnverified MUST remain true (turnSeq >= 1).
      // Idle release defers while within inactivity ceiling (anchored to turn end),
      // and Delete & bypass fail closed.
      nowMs += 80;
      await sleep(90);
      assert.strictEqual(agyTransport.closed, false);

      await assert.rejects(
        () => agyDriver.deleteSession(agyId),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "background_tasks_running",
      );
      await assert.rejects(
        () =>
          agyDriver.updateSessionConfig(agyId, {
            permissionMode: "bypassPermissions",
          }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );

      // Once inactivity ceiling expires, idle release cleanly retires the runtime.
      nowMs += 400;
      await waitFor(() => agyTransport.closed, 1_500);
    } finally {
      agyDriver.dispose();
    }

    // 2. Copilot: both session/load and pre-dispatch polls fail -> Delete stays fail-closed after Turn 1.
    const copId = "24242424-1111-4222-8333-444444444444";
    await seedCopilotSession(tmpDir, copId, workspaceDir);
    const copTransport = new ScriptedAcpTransport({ pid: 5542 });
    const copDriver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      idleTimeoutMs: 5_000,
      createTransport: () => copTransport,
    });
    const origCopPoll = (
      copDriver as unknown as {
        pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
      }
    ).pollSessionTail.bind(copDriver);
    let copPollCount = 0;
    (
      copDriver as unknown as {
        pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
      }
    ).pollSessionTail = async (nativeId, emit) => {
      copPollCount += 1;
      if (copPollCount <= 2) {
        return false;
      }
      return origCopPoll(nativeId, emit);
    };
    try {
      await copDriver.sendMessage(copId, { text: "Turn 1 launches task" });
      copTransport.resolvePrompt("end_turn");
      await waitFor(() => !copDriver.hasActiveManagedTurn(copId));

      await assert.rejects(
        () => copDriver.deleteSession(copId),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "background_tasks_running",
      );
      assert.strictEqual(copTransport.closed, false);

      await copDriver.deleteSession(copId, { confirmBackgroundStop: true });
      assert.strictEqual(copTransport.closed, true);
    } finally {
      copDriver.dispose();
    }
  });

  test("Antigravity retains shell cancel reconciliation across a failed post-cancel poll and tracks post-notice follow-up during an idle-time approval", async () => {
    // 1. Failed post-cancel poll defers shell reconciliation until the next verified idle poll.
    const id = "25252525-1111-4222-8333-444444444444";
    await seedAgyManagedSession(tmpDir, id);
    const transcriptPath = path.join(
      tmpDir,
      "brain",
      id,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const transport = new ScriptedAcpTransport({ pid: 7291 });
    const driver = new AgyDriver({
      getAgyHome: () => tmpDir,
      getHomeDir: () => tmpDir,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
      fetchAcpSessionList: async () => [
        { sessionId: id, cwd: workspaceDir, title: "Failed cancel poll" },
      ],
      createTransport: () => transport,
      idleTimeoutMs: 5_000,
    });
    const origPoll = (
      driver as unknown as {
        pollSessionTail: (nativeId: string, emit: boolean) => Promise<boolean>;
      }
    ).pollSessionTail.bind(driver);
    let failNextPoll = false;
    (
      driver as unknown as {
        pollSessionTail: (nativeId: string, emit: boolean) => Promise<boolean>;
      }
    ).pollSessionTail = async (nativeId, emit) => {
      if (failNextPoll) {
        failNextPoll = false;
        return false;
      }
      return origPoll(nativeId, emit);
    };

    try {
      await driver.sendMessage(id, { text: "Start shell" });
      await fs.appendFile(
        transcriptPath,
        jsonl({
          step_index: 2,
          source: "MODEL",
          type: "GENERIC",
          status: "RUNNING",
          created_at: "2026-12-31T12:00:00Z",
          content: `Tool is running as a background task with task id: ${id}/task-2\nTask Description: delayed cancel daemon`,
        }),
      );
      failNextPoll = true;
      await driver.interruptTurn(id);
      transport.resolvePrompt("cancelled");
      await waitFor(() => !driver.hasActiveManagedTurn(id));

      // Next verified poll reads step 2 AND reconciles the killed shell away immediately.
      const snap = await driver.getSession(id);
      assert.strictEqual(snap?.activity, undefined);
    } finally {
      driver.dispose();
    }

    // 2. Idle-time subagent approval must NOT suppress post-notice follow-up tracking
    // when a completion notice + follow-up tool call arrive while the approval is open.
    const id2 = "26262626-1111-4222-8333-444444444444";
    await seedAgyManagedSession(tmpDir, id2);
    const transcriptPath2 = path.join(
      tmpDir,
      "brain",
      id2,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const transport2 = new ScriptedAcpTransport({ pid: 7292 });
    let nowMs2 = 11_000_000;
    const driver2 = new AgyDriver({
      getAgyHome: () => tmpDir,
      getHomeDir: () => tmpDir,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
      fetchAcpSessionList: async () => [
        { sessionId: id2, cwd: workspaceDir, title: "Idle approval follow-up" },
      ],
      createTransport: () => transport2,
      idleTimeoutMs: 45,
      backgroundIdleMaxMs: 500,
      now: () => nowMs2,
    });
    try {
      await driver2.sendMessage(id2, { text: "Start task" });
      await fs.appendFile(
        transcriptPath2,
        jsonl({
          step_index: 2,
          source: "MODEL",
          type: "GENERIC",
          status: "RUNNING",
          created_at: "2026-12-31T12:00:00Z",
          content: `Tool is running as a background task with task id: ${id2}/task-2\nTask Description: task`,
        }),
      );
      transport2.resolvePrompt("end_turn");
      await waitFor(() => !driver2.hasActiveManagedTurn(id2));

      // Idle-time subagent permission request arrives.
      transport2.emit({
        jsonrpc: "2.0",
        id: "agy-sub-perm-1",
        method: "session/request_permission",
        params: {
          sessionId: id2,
          toolCall: {
            toolCallId: "sub:tc-1",
            title: "Run child tool",
            kind: "execute",
            rawInput: { command: "ls" },
          },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject-once", name: "Reject", kind: "reject_once" },
          ],
        },
      });
      await waitFor(
        async () =>
          ((await driver2.getSession(id2))?.pendingInteractions?.length ??
            0) === 1,
      );

      // While approval is open, task-2 completes and starts a tool-using follow-up.
      await fs.appendFile(
        transcriptPath2,
        jsonl(
          {
            step_index: 3,
            source: "SYSTEM",
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            created_at: "2026-12-31T12:00:05Z",
            content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-31T12:00:05Z sender=${id2}/task-2 priority=MESSAGE_PRIORITY_HIGH content=Command exited with code 0.\n</SYSTEM_MESSAGE>`,
          },
          {
            step_index: 4,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-12-31T12:00:06Z",
            tool_calls: [{ name: "read_file", args: { Path: "/tmp/a" } }],
          },
        ),
      );
      await driver2.getSession(id2);

      // Resolve the approval -> runtime returns to idle, yet MUST still defer
      // idle release because the post-notice follow-up was recorded!
      const reqId = (await driver2.getSession(id2))!.pendingInteractions![0]
        .requestId;
      await driver2.respondInteraction(id2, reqId, {
        kind: "approval",
        decision: "accept",
      });
      nowMs2 += 100;
      await sleep(110);
      assert.strictEqual(transport2.closed, false);

      // Settling the follow-up lets the runtime release cleanly.
      await fs.appendFile(
        transcriptPath2,
        jsonl({
          step_index: 5,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-31T12:00:08Z",
          content: "Done.",
        }),
      );
      await driver2.getSession(id2);
      await waitFor(() => transport2.closed, 1_500);
    } finally {
      driver2.dispose();
    }
  });

  test("Antigravity idle-time cancel (interruptTurn and cancel reply) clears shells, preserves subagents, and preserves Plan mode across completion during idle approval", async () => {
    const id = "27272727-1111-4222-8333-444444444444";
    const childId = "28282828-1111-4222-8333-444444444444";
    await seedAgyManagedSession(tmpDir, id);
    const transcriptPath = path.join(
      tmpDir,
      "brain",
      id,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const cfgState = {
      model: "gemini-4-neon",
      thought_level: "high",
      mode: "default",
    };
    const transport = new ScriptedAcpTransport({
      pid: 7295,
      config: {
        state: cfgState,
        build: (s) => agyConfigOptions(s),
      },
    });
    const driver = new AgyDriver({
      getAgyHome: () => tmpDir,
      getHomeDir: () => tmpDir,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
      fetchAcpSessionList: async () => [
        { sessionId: id, cwd: workspaceDir, title: "Idle cancel & Plan" },
      ],
      createTransport: () => transport,
      idleTimeoutMs: 60,
    });
    try {
      // Turn 1 launches both a shell task and a subagent.
      await driver.sendMessage(id, { text: "Spawn shell and subagent" });
      await fs.appendFile(
        transcriptPath,
        jsonl(
          {
            step_index: 2,
            source: "MODEL",
            type: "GENERIC",
            status: "RUNNING",
            created_at: "2026-12-31T12:00:00Z",
            content: `Tool is running as a background task with task id: ${id}/task-2\nTask Description: shell-1`,
          },
          {
            step_index: 3,
            source: "MODEL",
            type: "GENERIC",
            status: "DONE",
            created_at: "2026-12-31T12:00:01Z",
            content: `Created the following subagent: {"conversationId":"${childId}"}`,
          },
        ),
      );
      transport.resolvePrompt("end_turn");
      await waitFor(() => !driver.hasActiveManagedTurn(id));
      await driver.updateSessionConfig(id, { permissionMode: "plan" });

      // 1. Idle-time foreground approval cancelled via `interruptTurn`: shell clears, subagent stays tracked.
      transport.emit({
        jsonrpc: "2.0",
        id: "idle-perm-1",
        method: "session/request_permission",
        params: {
          sessionId: id,
          toolCall: {
            toolCallId: "fg-c1",
            title: "Parent cmd",
            kind: "execute",
          },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          ],
        },
      });
      await waitFor(
        async () =>
          ((await driver.getSession(id))?.pendingInteractions?.length ?? 0) ===
          1,
      );
      await driver.interruptTurn(id);
      const afterInterrupt = await driver.getSession(id);
      assert.strictEqual(afterInterrupt?.status, "idle");
      assert.strictEqual(afterInterrupt?.activity?.backgroundRunning, 0);
      assert.strictEqual(afterInterrupt?.activity?.subagentsRunning, 1);

      // 2. Launch a second shell, then cancel an idle-time approval via `cancel` reply.
      await driver.sendMessage(id, { text: "Spawn shell 2" });
      await fs.appendFile(
        transcriptPath,
        jsonl({
          step_index: 4,
          source: "MODEL",
          type: "GENERIC",
          status: "RUNNING",
          created_at: "2026-12-31T12:00:02Z",
          content: `Tool is running as a background task with task id: ${id}/task-4\nTask Description: shell-2`,
        }),
      );
      transport.resolvePrompt("end_turn");
      await waitFor(() => !driver.hasActiveManagedTurn(id));
      assert.strictEqual(
        (await driver.getSession(id))?.activity?.backgroundRunning,
        1,
      );

      transport.emit({
        jsonrpc: "2.0",
        id: "idle-perm-2",
        method: "session/request_permission",
        params: {
          sessionId: id,
          toolCall: {
            toolCallId: "fg-c2",
            title: "Parent cmd 2",
            kind: "execute",
          },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          ],
        },
      });
      await waitFor(
        async () =>
          ((await driver.getSession(id))?.pendingInteractions?.length ?? 0) ===
          1,
      );
      const req2 = (await driver.getSession(id))!.pendingInteractions![0]
        .requestId;
      await driver.respondInteraction(id, req2, {
        kind: "approval",
        decision: "cancel",
      });
      const afterCancelReply = await driver.getSession(id);
      assert.strictEqual(afterCancelReply?.status, "idle");
      assert.strictEqual(afterCancelReply?.activity?.backgroundRunning, 0);
      assert.strictEqual(afterCancelReply?.activity?.subagentsRunning, 1);

      // 3. Complete the subagent WHILE an idle approval is pending -> resolving
      // the approval must honor the deferred revision refresh and preserve Plan mode!
      transport.emit({
        jsonrpc: "2.0",
        id: "idle-perm-3",
        method: "session/request_permission",
        params: {
          sessionId: id,
          toolCall: {
            toolCallId: "sub:c3",
            title: "Child cmd 3",
            kind: "execute",
          },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          ],
        },
      });
      await waitFor(
        async () =>
          ((await driver.getSession(id))?.pendingInteractions?.length ?? 0) ===
          1,
      );
      await sleep(20);
      await fs.appendFile(
        transcriptPath,
        jsonl({
          step_index: 5,
          source: "SYSTEM",
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: "2026-12-31T12:00:09Z",
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-31T12:00:09Z sender=${childId} priority=MESSAGE_PRIORITY_HIGH content=Subagent complete.\n</SYSTEM_MESSAGE>`,
        }),
      );
      await driver.getSession(id);
      const req3 = (await driver.getSession(id))!.pendingInteractions![0]
        .requestId;
      await driver.respondInteraction(id, req3, {
        kind: "approval",
        decision: "accept",
      });
      await waitFor(() => transport.closed, 1_500);
      assert.strictEqual(
        (await driver.getSession(id))?.config?.permissionMode,
        "plan",
      );
    } finally {
      driver.dispose();
    }
  });

  test("Antigravity keeps tracked background work deferred past 3 poll failures until inactivity ceiling; Copilot tracks resumed subagent with same agentId and handles rejected delete polls", async () => {
    // 1. Antigravity: >3 consecutive poll failures must STILL defer while a tracked
    //    background command is active within the inactivity ceiling (probing its log).
    const agyId = "29292929-1111-4222-8333-444444444444";
    await seedAgyManagedSession(tmpDir, agyId);
    const agyTranscriptPath = path.join(
      tmpDir,
      "brain",
      agyId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    let nowMs = 12_000_000;
    const agyTransport = new ScriptedAcpTransport({ pid: 7296 });
    const agyDriver = new AgyDriver({
      getAgyHome: () => tmpDir,
      getHomeDir: () => tmpDir,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
      fetchAcpSessionList: async () => [
        {
          sessionId: agyId,
          cwd: workspaceDir,
          title: "Poll exhaustion + tracked work",
        },
      ],
      createTransport: () => agyTransport,
      idleTimeoutMs: 30,
      backgroundIdleMaxMs: 300,
      now: () => nowMs,
    });
    try {
      await agyDriver.sendMessage(agyId, { text: "Run tracked command" });
      await fs.appendFile(
        agyTranscriptPath,
        jsonl({
          step_index: 2,
          source: "MODEL",
          type: "GENERIC",
          status: "RUNNING",
          created_at: "2026-12-31T12:00:00Z",
          content: `Tool is running as a background task with task id: ${agyId}/task-2\nTask Description: active daemon`,
        }),
      );
      agyTransport.resolvePrompt("end_turn");
      await waitFor(() => !agyDriver.hasActiveManagedTurn(agyId));
      assert.strictEqual(
        (await agyDriver.getSession(agyId))?.activity?.backgroundRunning,
        1,
      );

      // Force pollSessionTail to fail (> 3 consecutive ticks).
      (
        agyDriver as unknown as {
          pollSessionTail: (
            nativeId: string,
            emit: boolean,
          ) => Promise<boolean>;
        }
      ).pollSessionTail = async () => false;

      nowMs += 100;
      await sleep(160);
      assert.strictEqual(agyTransport.closed, false);

      // Exceed inactivity ceiling -> now releases cleanly.
      nowMs += 400;
      await waitFor(() => agyTransport.closed, 1_500);
    } finally {
      agyDriver.dispose();
    }

    // 2. Copilot: resumable subagent re-invoked with the SAME agentId and a NEW toolCallId
    //    is tracked normally, AND a rejected pollSessionTail during deleteSession fails closed
    //    with confirmable `background_tasks_running` while confirmed delete still succeeds.
    const copId = "30303030-1111-4222-8333-444444444444";
    const reusableAgentId = "resumable-agent-01";
    await seedCopilotSession(tmpDir, copId, workspaceDir);
    const copEventsPath = path.join(
      tmpDir,
      "session-state",
      copId,
      "events.jsonl",
    );
    const copTransport = new ScriptedAcpTransport({ pid: 5545 });
    const copDriver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      idleTimeoutMs: 5_000,
      createTransport: () => copTransport,
    });
    try {
      await copDriver.sendMessage(copId, {
        text: "Invoke resumable subagent twice",
      });
      // Invocation 1 starts and completes (with same agentId).
      await fs.appendFile(
        copEventsPath,
        jsonl(
          {
            type: "subagent.started",
            id: "inv1-start",
            timestamp: "2026-12-31T12:00:01Z",
            agentId: reusableAgentId,
            data: { toolCallId: "call-inv-1", agentName: "worker" },
          },
          {
            type: "subagent.completed",
            id: "inv1-end",
            timestamp: "2026-12-31T12:00:02Z",
            agentId: reusableAgentId,
            data: { toolCallId: "call-inv-1" },
          },
        ),
      );
      await copDriver.getSession(copId);
      assert.strictEqual(
        (await copDriver.getSession(copId))?.activity,
        undefined,
      );

      // Invocation 2 resumes the SAME agentId with a NEW toolCallId -> MUST be tracked!
      await fs.appendFile(
        copEventsPath,
        jsonl({
          type: "subagent.started",
          id: "inv2-start",
          timestamp: "2026-12-31T12:00:03Z",
          agentId: reusableAgentId,
          data: { toolCallId: "call-inv-2", agentName: "worker" },
        }),
      );
      copTransport.resolvePrompt("end_turn");
      await waitFor(() => !copDriver.hasActiveManagedTurn(copId));
      assert.strictEqual(
        (await copDriver.getSession(copId))?.activity?.subagentsRunning,
        1,
      );

      // Reject pollSessionTail during deleteSession -> unconfirmed delete returns
      // confirmable `background_tasks_running`, and confirmed delete succeeds.
      (
        copDriver as unknown as {
          pollSessionTail: (
            nativeId: string,
            emit: boolean,
          ) => Promise<boolean>;
        }
      ).pollSessionTail = async () => {
        throw new Error("EIO: simulated unread transcript read failure");
      };
      await assert.rejects(
        () => copDriver.deleteSession(copId),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "background_tasks_running",
      );
      assert.strictEqual(copTransport.closed, false);

      await copDriver.deleteSession(copId, { confirmBackgroundStop: true });
      assert.strictEqual(copTransport.closed, true);
    } finally {
      copDriver.dispose();
    }
  });

  test("Antigravity preserves unreadable-vs-absent transcript state on delete and permission restart; Copilot deduplicates pre-disk call+agent completions before resumption", async () => {
    // 1. Antigravity: when transcript copies become unreadable (`EACCES`), delete
    //    without confirmation must return `background_tasks_running`, bypass-mode
    //    restart must fail closed with `session_busy`, and confirmed delete succeeds.
    const agyHome = path.join(
      tmpDir,
      "unreadable-home",
      ".gemini",
      "antigravity-cli",
    );
    const agyId = "31313131-1111-4222-8333-444444444444";
    await seedAgyManagedSession(agyHome, agyId);
    const agyTransport = new ScriptedAcpTransport({ pid: 7297 });
    const agyDriver = new AgyDriver({
      getAgyHome: () => agyHome,
      getHomeDir: () => path.join(tmpDir, "unreadable-home"),
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
      probePresenceLockForDelete: async () => "unlocked",
      runDeleteCommand: async (nativeId) => {
        await fs.rm(path.join(agyHome, "conversations", `${nativeId}.db`), {
          force: true,
        });
        await fs.rm(path.join(agyHome, "brain", nativeId), {
          recursive: true,
          force: true,
        });
        return {
          code: 0,
          timedOut: false,
          stderr: "",
        };
      },
      fetchAcpSessionList: async () => [
        {
          sessionId: agyId,
          cwd: workspaceDir,
          title: "Unreadable transcript guards",
        },
      ],
      createTransport: () => agyTransport,
      idleTimeoutMs: 5_000,
    });
    try {
      await agyDriver.sendMessage(agyId, { text: "Initial verified turn" });
      agyTransport.resolvePrompt("end_turn");
      await waitFor(() => !agyDriver.hasActiveManagedTurn(agyId));

      // Simulate `inspectTranscript` returning `null` for both copies (unreadable
      // filesystem error such as EACCES/EIO, works identically on Windows/root/POSIX)
      // while `resolveTranscript` returns `undefined`.
      const agyDriverInternal = agyDriver as unknown as {
        inspectTranscript: (
          nativeId: string,
          kind: "full" | "compact",
          active?: unknown,
        ) => Promise<unknown>;
      };
      const origInspectTranscript =
        agyDriverInternal.inspectTranscript.bind(agyDriver);
      agyDriverInternal.inspectTranscript = async () => null;
      try {
        await assert.rejects(
          () =>
            agyDriver.updateSessionConfig(agyId, {
              permissionMode: "bypassPermissions",
            }),
          (err: unknown) =>
            err instanceof AgentControlError && err.code === "session_busy",
        );
        assert.strictEqual(agyTransport.closed, false);

        await assert.rejects(
          () => agyDriver.deleteSession(agyId),
          (err: unknown) =>
            err instanceof AgentControlError &&
            err.code === "background_tasks_running",
        );
        assert.strictEqual(agyTransport.closed, false);

        await agyDriver.deleteSession(agyId, { confirmBackgroundStop: true });
        assert.strictEqual(agyTransport.closed, true);
      } finally {
        agyDriverInternal.inspectTranscript = origInspectTranscript;
      }
    } finally {
      agyDriver.dispose();
    }

    // 2. Copilot: vendor `subagent.completed(call1)` + `system.notification(agent_idle, agentA)`
    //    both arrive before disk `subagent.started(call1, agentA)` is polled.
    //    Resuming `agentA` with `call2` must NOT consume a leftover unmatched token.
    const copId = "32323232-1111-4222-8333-444444444444";
    const reusableAgentId = "resumable-agent-02";
    await seedCopilotSession(tmpDir, copId, workspaceDir);
    const copEventsPath = path.join(
      tmpDir,
      "session-state",
      copId,
      "events.jsonl",
    );
    const copTransport = new ScriptedAcpTransport({ pid: 5546 });
    const copDriver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      idleTimeoutMs: 5_000,
      createTransport: () => copTransport,
    });
    try {
      await copDriver.sendMessage(copId, {
        text: "Vendor completions before disk start then resume",
      });
      // Both vendor completions arrive before disk `subagent.started` reveals call1 <-> agentA.
      copTransport.emit({
        jsonrpc: "2.0",
        method: "github.com/copilot/sessionEvent",
        params: {
          sessionId: copId,
          type: "subagent.completed",
          data: { toolCallId: "call-pre-1" },
        },
      });
      copTransport.emit({
        jsonrpc: "2.0",
        method: "github.com/copilot/sessionEvent",
        params: {
          sessionId: copId,
          type: "system.notification",
          data: {
            kind: {
              type: "agent_idle",
              agentId: reusableAgentId,
            },
          },
        },
      });
      // Now disk catches up with invocation 1's `subagent.started(call-pre-1, agentA)`
      // followed by invocation 2 resuming `agentA` with `call-pre-2`.
      await fs.appendFile(
        copEventsPath,
        jsonl(
          {
            type: "subagent.started",
            id: "pre-inv1-start",
            timestamp: "2026-12-31T12:00:01Z",
            agentId: reusableAgentId,
            data: { toolCallId: "call-pre-1", agentName: "worker" },
          },
          {
            type: "subagent.started",
            id: "pre-inv2-start",
            timestamp: "2026-12-31T12:00:02Z",
            agentId: reusableAgentId,
            data: { toolCallId: "call-pre-2", agentName: "worker" },
          },
        ),
      );
      copTransport.resolvePrompt("end_turn");
      await waitFor(() => !copDriver.hasActiveManagedTurn(copId));

      assert.strictEqual(
        (await copDriver.getSession(copId))?.activity?.subagentsRunning,
        1,
      );
      await assert.rejects(
        () => copDriver.deleteSession(copId),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "background_tasks_running",
      );
      assert.strictEqual(copTransport.closed, false);
    } finally {
      copDriver.dispose();
    }
  });

  test("Antigravity restores historical child IDs across reload and rejects partial JSONL lines as verified; Copilot rejects partial lines and guards resumed subagent against stale completions", async () => {
    // 1. Antigravity: historical subagent created before runtime reload is NOT
    //    marked active on reload, but a post-reload `send_message` waking it IS
    //    tracked for idle deferral, Delete warning, and permission-restart guard.
    //    Also, an unterminated partial trailing JSONL line fails verification.
    const agyHome = path.join(
      tmpDir,
      "reload-child-home",
      ".gemini",
      "antigravity-cli",
    );
    const agyId = "33333333-1111-4222-8333-444444444444";
    const oldChildId = "44444444-1111-4222-8333-444444444444";
    await seedAgyManagedSession(agyHome, agyId);
    const agyTranscriptPath = path.join(
      agyHome,
      "brain",
      agyId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    await fs.appendFile(
      agyTranscriptPath,
      jsonl(
        {
          step_index: 2,
          source: "MODEL",
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-31T12:00:01Z",
          content: `Created the following subagent: {"conversationId":"${oldChildId}"}`,
        },
        {
          step_index: 3,
          source: "SYSTEM",
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: "2026-12-31T12:00:02Z",
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-31T12:00:02Z sender=${oldChildId} priority=MESSAGE_PRIORITY_HIGH content=Initial work done.\n</SYSTEM_MESSAGE>`,
        },
      ),
    );

    const agyTransport = new ScriptedAcpTransport({ pid: 7298 });
    const agyDriver = new AgyDriver({
      getAgyHome: () => agyHome,
      getHomeDir: () => path.join(tmpDir, "reload-child-home"),
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
      probePresenceLockForDelete: async () => "unlocked",
      runDeleteCommand: async (nativeId) => {
        await fs.rm(path.join(agyHome, "conversations", `${nativeId}.db`), {
          force: true,
        });
        await fs.rm(path.join(agyHome, "brain", nativeId), {
          recursive: true,
          force: true,
        });
        return { code: 0, timedOut: false, stderr: "" };
      },
      fetchAcpSessionList: async () => [
        {
          sessionId: agyId,
          cwd: workspaceDir,
          title: "Reloaded historical child + partial line",
        },
      ],
      createTransport: () => agyTransport,
      idleTimeoutMs: 5_000,
    });
    try {
      // Fresh runtime loads session with historical child already finished.
      await agyDriver.sendMessage(agyId, { text: "Wake existing child" });
      assert.strictEqual(
        (await agyDriver.getSession(agyId))?.activity,
        undefined,
      );
      await fs.appendFile(
        agyTranscriptPath,
        jsonl({
          step_index: 4,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-31T12:00:03Z",
          tool_calls: [
            {
              name: "send_message",
              args: {
                Recipient: JSON.stringify(oldChildId),
                Message: JSON.stringify("Follow up on previous task"),
              },
            },
          ],
        }),
      );
      agyTransport.resolvePrompt("end_turn");
      await waitFor(() => !agyDriver.hasActiveManagedTurn(agyId));

      assert.strictEqual(
        (await agyDriver.getSession(agyId))?.activity?.subagentsRunning,
        1,
      );
      await assert.rejects(
        () =>
          agyDriver.updateSessionConfig(agyId, {
            permissionMode: "bypassPermissions",
          }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
      await assert.rejects(
        () => agyDriver.deleteSession(agyId),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "background_tasks_running",
      );

      // Complete the resumed child, then append a partial (unterminated) JSONL
      // line: unconfirmed Delete and permission restart must fail closed because
      // `hasPartialLine` prevents the poll from verifying.
      await fs.appendFile(
        agyTranscriptPath,
        jsonl({
          step_index: 5,
          source: "SYSTEM",
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: "2026-12-31T12:00:04Z",
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-31T12:00:04Z sender=${oldChildId} priority=MESSAGE_PRIORITY_HIGH content=Follow-up complete.\n</SYSTEM_MESSAGE>`,
        }) + '{"step_index":6,"type":"GENERIC","status":"RUNNING"',
      );
      await assert.rejects(
        () =>
          agyDriver.updateSessionConfig(agyId, {
            permissionMode: "bypassPermissions",
          }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
      await assert.rejects(
        () => agyDriver.deleteSession(agyId),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "background_tasks_running",
      );
      await agyDriver.deleteSession(agyId, { confirmBackgroundStop: true });
      assert.strictEqual(agyTransport.closed, true);
    } finally {
      agyDriver.dispose();
    }

    // 2. Copilot:
    //    (a) Disk processes started(call1) -> completed(call1) -> started(call2)
    //        for the same agentId; a delayed vendor subagent.completed(call1)
    //        must NOT remove call2's active `sub-<agentId>` task.
    //    (b) An unterminated partial JSONL line prevents poll verification so
    //        unconfirmed Delete fails closed with `background_tasks_running`.
    const copId = "35353535-1111-4222-8333-444444444444";
    const sharedAgentId = "resumable-agent-03";
    await seedCopilotSession(tmpDir, copId, workspaceDir);
    const copEventsPath = path.join(
      tmpDir,
      "session-state",
      copId,
      "events.jsonl",
    );
    const copTransport = new ScriptedAcpTransport({ pid: 5547 });
    const copDriver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      idleTimeoutMs: 5_000,
      createTransport: () => copTransport,
    });
    try {
      await copDriver.sendMessage(copId, {
        text: "Disk completes call1 and starts call2 before delayed vendor call1 completion",
      });
      await fs.appendFile(
        copEventsPath,
        jsonl(
          {
            type: "subagent.started",
            id: "stale-c1-start",
            timestamp: "2026-12-31T12:00:01Z",
            agentId: sharedAgentId,
            data: { toolCallId: "call-stale-1", agentName: "worker" },
          },
          {
            type: "subagent.completed",
            id: "stale-c1-end",
            timestamp: "2026-12-31T12:00:02Z",
            agentId: sharedAgentId,
            data: { toolCallId: "call-stale-1" },
          },
          {
            type: "subagent.started",
            id: "stale-c2-start",
            timestamp: "2026-12-31T12:00:03Z",
            agentId: sharedAgentId,
            data: { toolCallId: "call-stale-2", agentName: "worker" },
          },
        ),
      );
      copTransport.resolvePrompt("end_turn");
      await waitFor(() => !copDriver.hasActiveManagedTurn(copId));
      assert.strictEqual(
        (await copDriver.getSession(copId))?.activity?.subagentsRunning,
        1,
      );

      // Delayed vendor completion for already-finished call1 arrives while call2 is active.
      copTransport.emit({
        jsonrpc: "2.0",
        method: "github.com/copilot/sessionEvent",
        params: {
          sessionId: copId,
          type: "subagent.completed",
          agentId: sharedAgentId,
          data: { toolCallId: "call-stale-1" },
        },
      });
      assert.strictEqual(
        (await copDriver.getSession(copId))?.activity?.subagentsRunning,
        1,
      );
      await assert.rejects(
        () => copDriver.deleteSession(copId),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "background_tasks_running",
      );

      // Now complete call2 cleanly, then append a partial JSONL line without '\n':
      // unconfirmed Delete must STILL fail closed because of `hasPartialLine`.
      await fs.appendFile(
        copEventsPath,
        jsonl({
          type: "subagent.completed",
          id: "stale-c2-end",
          timestamp: "2026-12-31T12:00:04Z",
          agentId: sharedAgentId,
          data: { toolCallId: "call-stale-2" },
        }) + '{"type":"subagent.started","agentId":"unterminated-agent"',
      );
      await assert.rejects(
        () => copDriver.deleteSession(copId),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "background_tasks_running",
      );
      await copDriver.deleteSession(copId, { confirmBackgroundStop: true });
      assert.strictEqual(copTransport.closed, true);
    } finally {
      copDriver.dispose();
    }

    // 3. Copilot: already-polled start (`subagent.started(call1, agentA)`) followed
    //    by BOTH `subagent.completed(call1, agentA)` and `system.notification(agent_idle, agentA)`
    //    (including both vendor and disk copies) must NOT leave an unmatched completion
    //    token that eats the resumed `subagent.started(call2, agentA)`.
    const copId2 = "36363636-1111-4222-8333-444444444444";
    const normalAgentId = "resumable-agent-04";
    await seedCopilotSession(tmpDir, copId2, workspaceDir);
    const copEventsPath2 = path.join(
      tmpDir,
      "session-state",
      copId2,
      "events.jsonl",
    );
    const copTransport2 = new ScriptedAcpTransport({ pid: 5548 });
    const copDriver2 = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      idleTimeoutMs: 5_000,
      createTransport: () => copTransport2,
    });
    try {
      await copDriver2.sendMessage(copId2, {
        text: "Normal started -> completed -> agent_idle (vendor + disk) -> resumed call2",
      });
      // Step 1: invocation 1 start is already polled from disk.
      await fs.appendFile(
        copEventsPath2,
        jsonl({
          type: "subagent.started",
          id: "norm-c1-start",
          timestamp: "2026-12-31T12:00:01Z",
          agentId: normalAgentId,
          data: { toolCallId: "call-norm-1", agentName: "worker" },
        }),
      );
      assert.strictEqual(
        (await copDriver2.getSession(copId2))?.activity?.subagentsRunning,
        1,
      );

      // Step 2: vendor + disk `subagent.completed(call1, agentA)` followed by
      // vendor + disk `system.notification(agent_idle, agentA)`.
      copTransport2.emit({
        jsonrpc: "2.0",
        method: "github.com/copilot/sessionEvent",
        params: {
          sessionId: copId2,
          type: "subagent.completed",
          agentId: normalAgentId,
          data: { toolCallId: "call-norm-1" },
        },
      });
      copTransport2.emit({
        jsonrpc: "2.0",
        method: "github.com/copilot/sessionEvent",
        params: {
          sessionId: copId2,
          type: "system.notification",
          data: { kind: { type: "agent_idle", agentId: normalAgentId } },
        },
      });
      await fs.appendFile(
        copEventsPath2,
        jsonl(
          {
            type: "subagent.completed",
            id: "norm-c1-end",
            timestamp: "2026-12-31T12:00:02Z",
            agentId: normalAgentId,
            data: { toolCallId: "call-norm-1" },
          },
          {
            type: "system.notification",
            id: "norm-c1-idle",
            timestamp: "2026-12-31T12:00:02.1Z",
            data: { kind: { type: "agent_idle", agentId: normalAgentId } },
          },
        ),
      );
      assert.strictEqual(
        (await copDriver2.getSession(copId2))?.activity,
        undefined,
      );

      // Step 3: resume `normalAgentId` with `call-norm-2` -> MUST stay running
      // and guard unconfirmed Delete!
      await fs.appendFile(
        copEventsPath2,
        jsonl({
          type: "subagent.started",
          id: "norm-c2-start",
          timestamp: "2026-12-31T12:00:03Z",
          agentId: normalAgentId,
          data: { toolCallId: "call-norm-2", agentName: "worker" },
        }),
      );
      copTransport2.resolvePrompt("end_turn");
      await waitFor(() => !copDriver2.hasActiveManagedTurn(copId2));
      assert.strictEqual(
        (await copDriver2.getSession(copId2))?.activity?.subagentsRunning,
        1,
      );

      // Step 4: a delayed vendor duplicate of invocation 1's `agent_idle`
      // (matching disk timestamp `12:00:02.1Z`, or even an older timestamp
      // `12:00:02.2Z` before `call-norm-2`'s `12:00:03Z` start) arrives while
      // `call-norm-2` is active -> MUST NOT complete `call-norm-2`!
      copTransport2.emit({
        jsonrpc: "2.0",
        method: "github.com/copilot/sessionEvent",
        params: {
          sessionId: copId2,
          type: "system.notification",
          timestamp: "2026-12-31T12:00:02.1Z",
          data: { kind: { type: "agent_idle", agentId: normalAgentId } },
        },
      });
      copTransport2.emit({
        jsonrpc: "2.0",
        method: "github.com/copilot/sessionEvent",
        params: {
          sessionId: copId2,
          type: "system.notification",
          timestamp: "2026-12-31T12:00:02.2Z",
          data: { kind: { type: "agent_idle", agentId: normalAgentId } },
        },
      });
      assert.strictEqual(
        (await copDriver2.getSession(copId2))?.activity?.subagentsRunning,
        1,
      );
      await assert.rejects(
        () => copDriver2.deleteSession(copId2),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "background_tasks_running",
      );
      assert.strictEqual(copTransport2.closed, false);
    } finally {
      copDriver2.dispose();
    }
  });
});
