import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import { ManagedBackgroundTaskTracker } from "../../agents/backgroundTasks";
import { ClaudeTranscriptNormalizer } from "../../agents/drivers/claudeDriver";
import { CodexRolloutNormalizer } from "../../agents/drivers/codexDriver";
import { SessionQueueManager } from "../../agents/sessionQueue";
import {
  AgentControlError,
  type PendingInteraction,
  type SessionDelta,
  type SessionStreamEvent,
  type TurnFinishedEvent,
} from "../../agents/types";
import { PodiumQueueStore } from "../../server/utils/podiumQueueStore";
import {
  CLAUDE_BACKGROUND_TASK_FIXTURES,
  CODEX_BACKGROUND_TASK_FIXTURES,
} from "./backgroundTasks.fixtures";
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "podium-p0b-cc-"));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

suite("Phase 0b Codex & Claude background tasks and subagents", () => {
  suite("Codex normalizer & metadata correctness", () => {
    test("omits forkedFrom when session_meta is a subagent rollout (normalizer + cold metadata scan)", async () => {
      const normalizer = new CodexRolloutNormalizer(
        CODEX_BACKGROUND_TASK_FIXTURES.childThreadId,
        "2026-12-31T11:13:36.524Z",
      );
      normalizer.feedLine(
        JSON.stringify(CODEX_BACKGROUND_TASK_FIXTURES.childSessionMetaRecord),
      );
      const session = normalizer.buildSession(
        Date.parse("2026-12-31T11:13:36.524Z"),
        Date.parse("2026-12-31T11:13:37.000Z"),
      );
      assert.strictEqual(session.source, "subagent");
      assert.strictEqual(
        session.forkedFrom,
        undefined,
        "subagent rollouts carrying forked_from_id must not be labeled as user forks",
      );

      // Cold metadata scan via driver.getSession should also omit forkedFrom.
      await withTempDir(async (codexHome) => {
        const dayDir = path.join(codexHome, "sessions", "2026", "12", "31");
        await fs.mkdir(dayDir, { recursive: true });
        const childId = CODEX_BACKGROUND_TASK_FIXTURES.childThreadId;
        const childFile = path.join(
          dayDir,
          `rollout-2026-12-31T11-13-36-${childId}.jsonl`,
        );
        await fs.writeFile(
          childFile,
          `${JSON.stringify(CODEX_BACKGROUND_TASK_FIXTURES.childSessionMetaRecord)}\n`,
          "utf8",
        );

        const { driver } = makeCodexDriver(codexHome);
        try {
          const scanned = await driver.getSession(childId);
          assert.ok(scanned);
          assert.strictEqual(scanned.source, "subagent");
          assert.strictEqual(scanned.forkedFrom, undefined);
        } finally {
          driver.dispose();
        }
      });
    });

    test("classifies collaboration.spawn_agent as subagent and companion collaboration.* tools as other", () => {
      const normalizer = new CodexRolloutNormalizer(
        CODEX_BACKGROUND_TASK_FIXTURES.parentThreadId,
        "2026-12-31T11:13:36.000Z",
      );
      const events =
        CODEX_BACKGROUND_TASK_FIXTURES.parentRolloutRecords.flatMap((rec) =>
          normalizer.feedLine(JSON.stringify(rec)),
        );
      const toolCalls = events.filter((e) => e.type === "tool_call");
      const spawnCall = toolCalls.find(
        (e) => e.name === "collaboration.spawn_agent",
      );
      const waitCall = toolCalls.find(
        (e) => e.name === "collaboration.wait_agent",
      );
      assert.ok(spawnCall, "expected spawn_agent tool_call");
      assert.strictEqual(spawnCall.kind, "subagent");
      assert.strictEqual(spawnCall.summary, "Spawn run_shell");

      assert.ok(waitCall, "expected wait_agent tool_call");
      assert.strictEqual(waitCall.kind, "other");
      assert.strictEqual(waitCall.summary, undefined);

      // Additional companion tools: send_message, close_agent, list_agents.
      for (const toolName of [
        "list_agents",
        "send_message",
        "close_agent",
      ] as const) {
        const produced = normalizer.feedLine(
          JSON.stringify({
            timestamp: "2026-12-31T11:14:10.000Z",
            type: "response_item",
            payload: {
              type: "function_call",
              name: toolName,
              namespace: "collaboration",
              call_id: `call_${toolName}`,
              arguments: "{}",
            },
          }),
        );
        const call = produced.find((e) => e.type === "tool_call");
        assert.ok(call);
        assert.strictEqual(call.kind, "other");
        assert.strictEqual(call.summary, undefined);
      }
    });
  });

  suite(
    "Codex child-thread notifications, approvals, idle-release deferral & Delete-with-warning",
    () => {
      test("routes managed child approval to parent with origin while preserving parent foreground status, capabilities & resolution", async () => {
        await withTempDir(async (codexHome) => {
          const parentId = CODEX_BACKGROUND_TASK_FIXTURES.parentThreadId;
          const childId = CODEX_BACKGROUND_TASK_FIXTURES.approvalChildThreadId;
          await writeCodexRollout(codexHome, parentId, {
            title: "Parent task",
          });

          // Index child session_meta so cached subagent label (`Hypatia (/root/write_file)`) is known.
          const dayDir = path.join(codexHome, "sessions", "2026", "12", "31");
          await fs.mkdir(dayDir, { recursive: true });
          await fs.writeFile(
            path.join(dayDir, `rollout-2026-12-31T11-14-40-${childId}.jsonl`),
            `${JSON.stringify(CODEX_BACKGROUND_TASK_FIXTURES.approvalChildSessionMetaRecord)}\n`,
            "utf8",
          );

          const { driver, transports } = makeCodexDriver(codexHome, {
            managedIdleTimeoutMs: 60_000,
            routes: {
              "thread/queue/list": () => EMPTY_QUEUE_LIST,
              "thread/resume": () => IDLE_THREAD_RESUME,
              "turn/start": () => ({
                result: {
                  turn: { id: CODEX_BACKGROUND_TASK_FIXTURES.parentTurnId },
                },
              }),
              "thread/backgroundTerminals/list": () => ({
                result: { data: [], nextCursor: null },
              }),
            },
          });

          const emittedEvents: Array<{
            nativeId: string;
            event: SessionStreamEvent;
          }> = [];
          driver.startWatching(
            () => {},
            (nativeId, event) => emittedEvents.push({ nativeId, event }),
          );

          try {
            // Warm child metadata cache before starting parent turn.
            await driver.getSession(childId);

            await driver.sendMessage(parentId, { text: "Spawn a helper" });
            const transport = transports[0];
            // Complete parent foreground turn so parent is idle while child asks for approval.
            transport.emitNotification("turn/completed", {
              threadId: parentId,
              turn: {
                id: CODEX_BACKGROUND_TASK_FIXTURES.parentTurnId,
                status: "completed",
              },
            });
            await sleep(15);

            // Deliver child-thread command approval serverRequest over parent stdio.
            const reqFixture =
              CODEX_BACKGROUND_TASK_FIXTURES.childCommandApprovalRequest;
            transport.emitServerRequest(
              reqFixture.id,
              reqFixture.method,
              reqFixture.params,
            );
            await sleep(15);

            const interactionEv = emittedEvents.find(
              (e) => e.event.kind === "interaction_request",
            );
            assert.ok(interactionEv, "expected interaction_request on parent");
            assert.strictEqual(interactionEv.nativeId, parentId);
            assert.strictEqual(interactionEv.event.kind, "interaction_request");
            const pending: PendingInteraction = interactionEv.event.interaction;
            assert.strictEqual(pending.sessionId, `codex:${parentId}`);
            assert.deepStrictEqual(pending.origin, {
              taskId: `sub-${childId}`,
              childSessionId: `codex:${childId}`,
              label: "Hypatia (/root/write_file)",
            });

            // Parent foreground stays idle (`capabilities.deleteSession = true`,
            // `hasActiveManagedTurn = false`), while `pendingInteractions` and `activity` reflect child work.
            const parentSnap = await driver.getSession(parentId);
            assert.ok(parentSnap);
            assert.strictEqual(parentSnap.status, "idle");
            assert.strictEqual(parentSnap.capabilities.deleteSession, true);
            assert.strictEqual(driver.hasActiveManagedTurn(parentId), false);
            assert.strictEqual(parentSnap.pendingInteractions?.length, 1);
            assert.deepStrictEqual(parentSnap.activity, {
              backgroundRunning: 0,
              subagentsRunning: 1,
              unknown: 0,
              evidence: "runtime",
            });

            // Replying via parent session routes back to the same app-server JSON-RPC id.
            await driver.respondInteraction(parentId, pending.requestId, {
              kind: "approval",
              decision: "accept",
            });
            assert.strictEqual(transport.serverResponses.length, 1);
            assert.strictEqual(transport.serverResponses[0].id, reqFixture.id);
            assert.deepStrictEqual(transport.serverResponses[0].result, {
              decision: "accept",
            });
            assert.strictEqual(
              driver.getPendingInteractions(parentId).length,
              0,
            );

            // Child user_input request omits `"cancel"` in actions and resolves via child `serverRequest/resolved`.
            transport.emitServerRequest(77, "item/tool/requestUserInput", {
              threadId: childId,
              turnId: CODEX_BACKGROUND_TASK_FIXTURES.approvalChildTurnId,
              questions: [
                {
                  id: "q1",
                  header: "Confirm",
                  question: "Proceed?",
                  options: [{ label: "Yes" }, { label: "No" }],
                },
              ],
            });
            await sleep(15);
            const pendingList = driver.getPendingInteractions(parentId);
            assert.strictEqual(pendingList.length, 1);
            assert.strictEqual(pendingList[0].kind, "user_input");
            assert.strictEqual(pendingList[0].actions, undefined);
            assert.strictEqual(pendingList[0].origin?.taskId, `sub-${childId}`);

            transport.emitNotification("serverRequest/resolved", {
              threadId: childId,
              requestId: 77,
            });
            await sleep(15);
            assert.strictEqual(
              driver.getPendingInteractions(parentId).length,
              0,
            );
          } finally {
            driver.dispose();
          }
        });
      });

      test("defers idle release across watcher-stop while background terminals or child threads are active, degrades cleanly on -32601, and restarts idle window when last task finishes", async () => {
        await withTempDir(async (codexHome) => {
          const parentId = CODEX_BACKGROUND_TASK_FIXTURES.parentThreadId;
          const childId = CODEX_BACKGROUND_TASK_FIXTURES.childThreadId;
          await writeCodexRollout(codexHome, parentId, {
            title: "Bg shell test",
          });

          let activeTerminals: Array<Record<string, unknown>> = [
            ...CODEX_BACKGROUND_TASK_FIXTURES.backgroundTerminalsListBefore
              .data,
          ];
          let returnUnsupported = false;

          const { driver, transports } = makeCodexDriver(codexHome, {
            managedIdleTimeoutMs: 45,
            routes: {
              "thread/queue/list": () => EMPTY_QUEUE_LIST,
              "thread/resume": () => IDLE_THREAD_RESUME,
              "turn/start": () => ({
                result: {
                  turn: { id: CODEX_BACKGROUND_TASK_FIXTURES.parentTurnId },
                },
              }),
              "thread/backgroundTerminals/list": () =>
                returnUnsupported
                  ? { error: { code: -32601, message: "Method not found" } }
                  : { result: { data: activeTerminals, nextCursor: null } },
            },
          });

          try {
            await driver.sendMessage(parentId, {
              text: "Run background sleep",
            });
            const transport = transports[0];
            // Simulate browser disconnect (`stopWatching`) before turn completes.
            driver.stopWatching();

            transport.emitNotification("turn/completed", {
              threadId: parentId,
              turn: {
                id: CODEX_BACKGROUND_TASK_FIXTURES.parentTurnId,
                status: "completed",
              },
            });

            // Wait well past 45ms idle timeout -> runtime must stay alive because terminals are active.
            await sleep(110);
            assert.strictEqual(
              transport.closed,
              false,
              "runtime must not release while background terminals are active",
            );
            const midSnap = await driver.getSession(parentId);
            assert.deepStrictEqual(midSnap?.activity, {
              backgroundRunning: 2,
              subagentsRunning: 0,
              unknown: 0,
              evidence: "runtime",
            });

            // Now start a child subagent thread and clear background terminals -> still deferred!
            transport.emitNotification(
              "turn/started",
              CODEX_BACKGROUND_TASK_FIXTURES.childTurnNotifications[0].params,
            );
            activeTerminals = [];
            await sleep(110);
            assert.strictEqual(
              transport.closed,
              false,
              "runtime must remain deferred while a child subagent turn is active",
            );
            const childSnap = await driver.getSession(parentId);
            assert.deepStrictEqual(childSnap?.activity, {
              backgroundRunning: 0,
              subagentsRunning: 1,
              unknown: 0,
              evidence: "runtime",
            });

            // Complete child turn -> full 45ms idle timer restarts instead of releasing immediately.
            transport.emitNotification(
              "turn/completed",
              CODEX_BACKGROUND_TASK_FIXTURES.childTurnNotifications[1].params,
            );
            await sleep(15);
            assert.strictEqual(
              transport.closed,
              false,
              "last task completion must restart full idle window instead of releasing immediately",
            );

            // After full idle window elapses with no remaining tasks, runtime releases cleanly.
            await sleep(90);
            assert.strictEqual(
              transport.closed,
              true,
              "idle runtime should release after full post-completion idle window",
            );

            // Verify -32601 graceful degradation on a subsequent runtime.
            returnUnsupported = true;
            await driver.sendMessage(parentId, { text: "Second turn" });
            const transport2 = transports[1];
            transport2.emitNotification("turn/completed", {
              threadId: parentId,
              turn: { id: "turn-2", status: "completed" },
            });
            await sleep(100);
            assert.strictEqual(
              transport2.closed,
              true,
              "JSON-RPC -32601 must degrade cleanly and still release idle runtime",
            );
            assert.strictEqual(childId.length > 0, true);
          } finally {
            driver.dispose();
          }
        });
      });

      test("deleteSession fails closed with background_tasks_running, preflights queue before teardown on confirmBackgroundStop, and unconditionally expires bubbled child interactions", async () => {
        await withTempDir(async (codexHome) => {
          const parentId = CODEX_BACKGROUND_TASK_FIXTURES.parentThreadId;
          const childId = CODEX_BACKGROUND_TASK_FIXTURES.approvalChildThreadId;
          await writeCodexRollout(codexHome, parentId, {
            title: "Delete confirm test",
          });

          let queueItems: Array<Record<string, unknown>> = [
            { id: "q-1", text: "queued reply" },
          ];
          let cleanCalls = 0;
          let deleteCalls = 0;

          const { driver, transports } = makeCodexDriver(codexHome, {
            managedIdleTimeoutMs: 60_000,
            routes: {
              "thread/queue/list": (_params, t) => {
                // Cold spawn check on initial sendMessage sees empty queue; once running we toggle queueItems.
                if (
                  t === transports[0] &&
                  transports[0].calls.filter(
                    (c) => c.method === "thread/queue/list",
                  ).length === 1
                ) {
                  return EMPTY_QUEUE_LIST;
                }
                return { result: { data: queueItems, nextCursor: null } };
              },
              "thread/resume": () => IDLE_THREAD_RESUME,
              "turn/start": () => ({
                result: {
                  turn: { id: CODEX_BACKGROUND_TASK_FIXTURES.parentTurnId },
                },
              }),
              "thread/backgroundTerminals/list": (params) => {
                const tid = (params as { threadId?: string })?.threadId;
                if (tid && tid !== parentId) {
                  return { result: { data: [], nextCursor: null } };
                }
                return {
                  result:
                    CODEX_BACKGROUND_TASK_FIXTURES.backgroundTerminalsListAfterTerminate,
                };
              },
              "thread/backgroundTerminals/clean": (params) => {
                const tid = (params as { threadId?: string })?.threadId;
                if (!tid || tid === parentId) {
                  cleanCalls += 1;
                }
                return { error: { code: -32601, message: "unsupported" } };
              },
              "thread/delete": () => {
                deleteCalls += 1;
                return { result: {} };
              },
            },
          });

          const resolutions: Array<{ requestId: string; outcome: string }> = [];
          driver.startWatching(
            () => {},
            (_nativeId, ev) => {
              if (ev.kind === "interaction_resolved") {
                resolutions.push({
                  requestId: ev.resolution.requestId,
                  outcome: ev.resolution.outcome,
                });
              }
            },
          );

          try {
            await driver.sendMessage(parentId, { text: "Start bg task" });
            const managedTransport = transports[0];
            managedTransport.emitNotification("turn/completed", {
              threadId: parentId,
              turn: {
                id: CODEX_BACKGROUND_TASK_FIXTURES.parentTurnId,
                status: "completed",
              },
            });
            // Also attach a bubbled child approval while parent foreground is idle.
            managedTransport.emitServerRequest(
              9,
              "item/commandExecution/requestApproval",
              {
                threadId: childId,
                turnId: CODEX_BACKGROUND_TASK_FIXTURES.approvalChildTurnId,
                command: "echo hi",
              },
            );
            await sleep(15);

            // 1. Unconfirmed delete -> 409 background_tasks_running (runtime stays alive).
            await assert.rejects(
              () => driver.deleteSession(parentId),
              (err: unknown) =>
                err instanceof AgentControlError &&
                err.code === "background_tasks_running",
            );
            assert.strictEqual(managedTransport.closed, false);
            assert.strictEqual(cleanCalls, 0);

            // 2. Confirmed delete while queue is non-empty -> preflight rejects with session_busy
            //    WITHOUT calling clean or closing the managed runtime!
            await assert.rejects(
              () =>
                driver.deleteSession(parentId, { confirmBackgroundStop: true }),
              (err: unknown) =>
                err instanceof AgentControlError && err.code === "session_busy",
            );
            assert.strictEqual(managedTransport.closed, false);
            assert.strictEqual(cleanCalls, 0);
            assert.strictEqual(
              driver.getPendingInteractions(parentId).length,
              1,
            );

            // 3. Clear queue and confirm delete -> runs best-effort clean (even when it fails),
            //    unconditionally expires bubbled child interaction before closeAndWait, closes runtime,
            //    and executes thread/delete cleanly.
            queueItems = [];
            await driver.deleteSession(parentId, {
              confirmBackgroundStop: true,
            });
            assert.strictEqual(cleanCalls, 1);
            assert.strictEqual(managedTransport.closed, true);
            assert.strictEqual(deleteCalls, 1);
            assert.strictEqual(
              driver.getPendingInteractions(parentId).length,
              0,
            );
            assert.ok(
              resolutions.some((r) => r.outcome === "expired"),
              "bubbled child interaction must be expired unconditionally during confirmed delete",
            );
          } finally {
            driver.dispose();
          }
        });
      });

      test("Codex R1 regressions: failed/malformed terminal poll fails closed, idle-probe completion preserves fresh idle window, post-clean recheck protects new foreground turns, child fileChange paths & availableDecisions, camelCase SubAgentActivity, and activity sync", async () => {
        await withTempDir(async (codexHome) => {
          const parentId = CODEX_BACKGROUND_TASK_FIXTURES.parentThreadId;
          const childId = CODEX_BACKGROUND_TASK_FIXTURES.approvalChildThreadId;
          await writeCodexRollout(codexHome, parentId, {
            title: "Codex R1 test",
          });

          let bgMode:
            "running" | "error" | "malformed" | "empty" | "slow_empty" =
            "running";
          let releaseSlowPoll: (() => void) | undefined;
          let releaseClean: (() => void) | undefined;
          let deleteCalls = 0;
          let settingsCalls = 0;

          const { driver, transports } = makeCodexDriver(codexHome, {
            managedIdleTimeoutMs: 60,
            routes: {
              "thread/resume": () => IDLE_THREAD_RESUME,
              "turn/start": () => ({
                result: { turn: { id: "turn-fg-1" } },
              }),
              "thread/queue/list": () => EMPTY_QUEUE_LIST,
              "thread/backgroundTerminals/list": async (params) => {
                const tid = (params as { threadId?: string })?.threadId;
                if (bgMode === "error") {
                  return {
                    error: { code: -32000, message: "transient error" },
                  };
                }
                if (bgMode === "malformed") {
                  return { result: { unexpected: true } };
                }
                if (bgMode === "slow_empty") {
                  if (!tid || tid === parentId) {
                    await new Promise<void>((resolve) => {
                      releaseSlowPoll = resolve;
                    });
                  }
                  return { result: { data: [], nextCursor: null } };
                }
                if (bgMode === "empty") {
                  return { result: { data: [], nextCursor: null } };
                }
                if (tid && tid !== parentId) {
                  return { result: { data: [], nextCursor: null } };
                }
                return {
                  result:
                    CODEX_BACKGROUND_TASK_FIXTURES.backgroundTerminalsListAfterTerminate,
                };
              },
              "thread/backgroundTerminals/clean": async () => {
                await new Promise<void>((resolve) => {
                  releaseClean = resolve;
                });
                return { result: {} };
              },
              "thread/settings/update": () => {
                settingsCalls += 1;
                return {
                  error: { code: -32001, message: "Request timed out" },
                };
              },
              "thread/delete": () => {
                deleteCalls += 1;
                return { result: {} };
              },
            },
          });

          const upserts: SessionDelta[] = [];
          driver.startWatching(
            (delta) => upserts.push(delta),
            () => {},
          );

          try {
            await driver.sendMessage(parentId, { text: "Start work" });
            const transport = transports[0];

            // Child emits fileChange item/started BEFORE parent turn/completed!
            transport.emitNotification("item/started", {
              threadId: childId,
              turnId: "child-t1",
              item: {
                id: "fc-child-1",
                type: "fileChange",
                changes: [{ path: "src/child.ts" }],
              },
            });
            transport.emitNotification("turn/completed", {
              threadId: parentId,
              turn: { id: "turn-fg-1", status: "completed" },
            });
            await sleep(15);

            // Child fileChange approval arrives AFTER parent turn/completed cleared parent map.
            transport.emitServerRequest(21, "item/fileChange/requestApproval", {
              threadId: childId,
              turnId: "child-t1",
              itemId: "fc-child-1",
              availableDecisions: ["accept", "cancel"],
            });
            const pendingChild = driver.getPendingInteractions(parentId);
            assert.strictEqual(pendingChild.length, 1);
            assert.strictEqual(pendingChild[0].detail, "src/child.ts");
            assert.deepStrictEqual(pendingChild[0].actions, [
              "accept",
              "cancel",
            ]);

            // Replying with an unavailable decision ("decline") is rejected with unsupported.
            await assert.rejects(
              () =>
                driver.respondInteraction(parentId, pendingChild[0].requestId, {
                  kind: "approval",
                  decision: "decline",
                }),
              (err: unknown) =>
                err instanceof AgentControlError && err.code === "unsupported",
            );

            // Ambiguous settings failure while background work is active must NOT evict runtime or orphan child interaction.
            await assert.rejects(() =>
              driver.updateSessionConfig(parentId, { effort: "high" }),
            );
            assert.strictEqual(settingsCalls, 1);
            assert.strictEqual(transport.closed, false);
            assert.strictEqual(
              driver.getPendingInteractions(parentId).length,
              1,
            );

            // Accept child approval so idle timer can run.
            await driver.respondInteraction(
              parentId,
              pendingChild[0].requestId,
              {
                kind: "approval",
                decision: "accept",
              },
            );

            // Malformed terminal poll must NOT wipe tracked shells and delete must fail closed with session_busy.
            bgMode = "malformed";
            await assert.rejects(
              () => driver.deleteSession(parentId),
              (err: unknown) =>
                err instanceof AgentControlError && err.code === "session_busy",
            );
            const snapAfterMalformed = await driver.getSession(parentId);
            assert.strictEqual(
              snapAfterMalformed?.activity?.backgroundRunning,
              1,
              "malformed poll must preserve previously tracked shells",
            );

            // Non-unsupported RPC error must also fail closed on delete.
            bgMode = "error";
            await assert.rejects(
              () => driver.deleteSession(parentId),
              (err: unknown) =>
                err instanceof AgentControlError && err.code === "session_busy",
            );

            // Verify camelCase live SubAgentActivity + lastEmittedActivity sync across immediate upsert.
            bgMode = "empty";
            await sleep(10);
            transport.emitNotification("item/completed", {
              threadId: parentId,
              item: {
                type: "subAgentActivity",
                kind: "started",
                agentThreadId: childId,
                agentPath: "/root/camel",
              },
            });
            // Force immediate session upsert via turn/started + turn/completed while activityEmitTimer is pending.
            transport.emitNotification("turn/started", {
              threadId: parentId,
              turn: { id: "turn-fg-2" },
            });
            transport.emitNotification("turn/completed", {
              threadId: parentId,
              turn: { id: "turn-fg-2", status: "completed" },
            });
            await sleep(15);
            upserts.length = 0;

            // Now hold the idle-release poll in flight and finish the child mid-await.
            bgMode = "slow_empty";
            await sleep(80);
            assert.ok(releaseSlowPoll, "expected idle-release poll in flight");
            transport.emitNotification("item/completed", {
              threadId: parentId,
              item: {
                type: "subAgentActivity",
                kind: "completed",
                agentThreadId: childId,
                agentPath: "/root/camel",
              },
            });
            bgMode = "empty";
            releaseSlowPoll!();
            await sleep(20);
            assert.strictEqual(
              transport.closed,
              false,
              "superseded idle probe must NOT close runtime after last child finished and armed a fresh idle window",
            );

            // Verify clearing session_upsert delta was NOT suppressed by stale lastEmittedActivity!
            await sleep(550);
            assert.ok(
              upserts.some(
                (d) =>
                  d.type === "session_upsert" &&
                  d.session !== undefined &&
                  d.session.activity === undefined,
              ),
              "activity clearing session_upsert must fire after earlier turn published active counts",
            );

            // Verify post-clean recheck aborts delete if a foreground turn starts while `clean` is awaiting.
            bgMode = "running";
            await driver.sendMessage(parentId, { text: "Re-open runtime" });
            const t2 = transports[transports.length - 1];
            t2.emitNotification("turn/completed", {
              threadId: parentId,
              turn: { id: "turn-fg-1", status: "completed" },
            });
            await sleep(15);
            const deletePromise = driver.deleteSession(parentId, {
              confirmBackgroundStop: true,
            });
            await sleep(20);
            assert.ok(
              releaseClean,
              "expected thread/backgroundTerminals/clean in flight",
            );
            // A new foreground turn starts during `clean`!
            t2.emitNotification("turn/started", {
              threadId: parentId,
              turn: { id: "turn-fg-race" },
            });
            releaseClean!();
            await assert.rejects(
              () => deletePromise,
              (err: unknown) =>
                err instanceof AgentControlError &&
                err.code === "turn_in_progress",
            );
            assert.strictEqual(t2.closed, false);
            assert.strictEqual(deleteCalls, 0);
          } finally {
            driver.dispose();
          }
        });
      });
    },
  );

  suite("Claude normalizer, tool classification & metadata correctness", () => {
    test("normalizes <task-notification> to agent_notice (never user_message or title), reads toolUseResult.backgrounded, and matches subagent tools strictly", async () => {
      const normalizer = new ClaudeTranscriptNormalizer(
        CLAUDE_BACKGROUND_TASK_FIXTURES.sessionId,
        "2026-12-31T11:13:20.000Z",
      );

      // Feed an initial human turn that launches background Bash + async Agent + companion TaskStop.
      const lines = [
        {
          type: "user",
          isSidechain: false,
          uuid: "u-human-1",
          timestamp: "2026-12-31T11:13:21.000Z",
          cwd: "/workspace/demo",
          sessionId: CLAUDE_BACKGROUND_TASK_FIXTURES.sessionId,
          message: { role: "user", content: "Run tests in background" },
        },
        {
          type: "assistant",
          isSidechain: false,
          uuid: "a-1",
          timestamp: "2026-12-31T11:13:22.000Z",
          message: {
            role: "assistant",
            stop_reason: "tool_use",
            content: [
              {
                type: "tool_use",
                id: CLAUDE_BACKGROUND_TASK_FIXTURES.completedBashToolUseId,
                name: "Bash",
                input: { command: "sleep 6", run_in_background: true },
              },
              {
                type: "tool_use",
                id: CLAUDE_BACKGROUND_TASK_FIXTURES.completedAgentToolUseId,
                name: "Agent",
                input: { description: "List workspace directory" },
              },
              {
                type: "tool_use",
                id: "toolu_taskstop_1",
                name: "TaskStop",
                input: { task_id: "b123" },
              },
              {
                type: "tool_use",
                id: "toolu_taskoutput_1",
                name: "TaskOutput",
                input: { task_id: "b123" },
              },
            ],
          },
        },
        CLAUDE_BACKGROUND_TASK_FIXTURES.parentDiskJsonlRecords[0], // background Bash tool_result
        CLAUDE_BACKGROUND_TASK_FIXTURES.parentDiskJsonlRecords[1], // async Agent tool_result
        {
          type: "system",
          subtype: "turn_duration",
          timestamp: "2026-12-31T11:13:30.000Z",
        },
        // Autonomous wake-up <task-notification> arriving after turn completed -> opensTurn: true.
        CLAUDE_BACKGROUND_TASK_FIXTURES.parentDiskJsonlRecords[4],
        // A second <task-notification> arriving mid-turn while already running -> passive (no opensTurn).
        {
          ...CLAUDE_BACKGROUND_TASK_FIXTURES.parentDiskJsonlRecords[4],
          uuid: "notice-mid-turn-2",
          timestamp: "2026-12-31T11:13:36.000Z",
          message: {
            role: "user",
            content:
              "<task-notification>\n<task-id>a396abf9aa182fd72</task-id>\n<status>completed</status>\n<summary>Subagent finished listing files</summary>\n</task-notification>",
          },
        },
        // A b* shell notice whose summary mentions "agent" MUST stay origin: "background_task"!
        {
          ...CLAUDE_BACKGROUND_TASK_FIXTURES.parentDiskJsonlRecords[4],
          uuid: "notice-shell-agent-word",
          timestamp: "2026-12-31T11:13:37.000Z",
          message: {
            role: "user",
            content:
              '<task-notification>\n<task-id>b99xyz123</task-id>\n<status>completed</status>\n<summary>Background command "pnpm test" in agent-maestro completed</summary>\n</task-notification>',
          },
        },
        // A mid-turn `attachment` record carrying `commandMode: "task-notification"` (and `attachment.prompt`) -> passive agent_notice.
        {
          type: "attachment",
          isSidechain: false,
          uuid: "att-notice-1",
          timestamp: "2026-12-31T11:13:38.000Z",
          attachment: {
            commandMode: "task-notification",
            content:
              "<task-notification>\n<task-id>b5ijwduy9</task-id>\n<status>completed</status>\n<summary>Attached task notification completed</summary>\n</task-notification>",
          },
        },
        {
          type: "attachment",
          isSidechain: false,
          uuid: "att-notice-2",
          timestamp: "2026-12-31T11:13:39.000Z",
          attachment: {
            type: "queued_command",
            commandMode: "task-notification",
            prompt:
              "<task-notification>\n<task-id>a9876543210</task-id>\n<status>completed</status>\n<summary>Queued command attachment prompt notice</summary>\n</task-notification>",
          },
        },
        {
          type: "attachment",
          isSidechain: false,
          uuid: "att-notice-3",
          timestamp: "2026-12-31T11:13:40.000Z",
          attachment: {
            type: "queued_command",
            commandMode: "task-notification",
            prompt: [
              {
                type: "text",
                text: "<task-notification>\n<task-id>b77block123</task-id>\n<status>completed</status>\n<summary>Block-form attachment prompt notice</summary>\n</task-notification>",
              },
            ],
          },
        },
      ];

      const events = lines.flatMap((rec) =>
        normalizer.feedLine(JSON.stringify(rec)),
      );

      // Exact subagent tool matching: Agent -> subagent, TaskStop/TaskOutput -> other.
      const toolCalls = events.filter((e) => e.type === "tool_call");
      assert.strictEqual(
        toolCalls.find((e) => e.name === "Agent")?.kind,
        "subagent",
      );
      assert.strictEqual(
        toolCalls.find((e) => e.name === "TaskStop")?.kind,
        "other",
      );
      assert.strictEqual(
        toolCalls.find((e) => e.name === "TaskOutput")?.kind,
        "other",
      );

      // Backgrounded tool_result flags from toolUseResult.
      const toolResults = events.filter((e) => e.type === "tool_result");
      const bashRes = toolResults.find(
        (e) =>
          e.callId === CLAUDE_BACKGROUND_TASK_FIXTURES.completedBashToolUseId,
      );
      const agentRes = toolResults.find(
        (e) =>
          e.callId === CLAUDE_BACKGROUND_TASK_FIXTURES.completedAgentToolUseId,
      );
      assert.strictEqual(bashRes?.backgrounded, true);
      assert.strictEqual(agentRes?.backgrounded, true);

      // Only the human prompt emitted user_message; all four task-notifications became agent_notice.
      const userMsgs = events.filter((e) => e.type === "user_message");
      assert.strictEqual(userMsgs.length, 1);
      assert.strictEqual(userMsgs[0].text, "Run tests in background");

      const notices = events.filter((e) => e.type === "agent_notice");
      assert.strictEqual(notices.length, 6);
      assert.strictEqual(notices[0].origin, "background_task");
      assert.strictEqual(
        notices[0].taskId,
        `shell-${CLAUDE_BACKGROUND_TASK_FIXTURES.completedBashTaskId}`,
      );
      assert.strictEqual(notices[0].status, "completed");
      assert.strictEqual(notices[0].opensTurn, true);

      assert.strictEqual(notices[1].origin, "subagent");
      assert.strictEqual(notices[1].taskId, "sub-a396abf9aa182fd72");
      assert.strictEqual(notices[1].opensTurn, undefined);

      assert.strictEqual(
        notices[2].origin,
        "background_task",
        "b* shell taskId must not be misclassified as subagent when summary contains 'agent'",
      );
      assert.strictEqual(notices[2].taskId, "shell-b99xyz123");

      assert.strictEqual(notices[3].id, "att-notice-1");
      assert.strictEqual(notices[3].origin, "background_task");
      assert.strictEqual(notices[3].taskId, "shell-b5ijwduy9");
      assert.strictEqual(notices[3].opensTurn, undefined);
      assert.strictEqual(notices[3].turnId, notices[0].id);

      assert.strictEqual(notices[4].id, "att-notice-2");
      assert.strictEqual(notices[4].origin, "subagent");
      assert.strictEqual(notices[4].taskId, "sub-a9876543210");
      assert.strictEqual(notices[4].opensTurn, undefined);
      assert.strictEqual(notices[4].turnId, notices[0].id);

      assert.strictEqual(notices[5].id, "att-notice-3");
      assert.strictEqual(notices[5].origin, "background_task");
      assert.strictEqual(notices[5].taskId, "shell-b77block123");
      assert.strictEqual(notices[5].opensTurn, undefined);
      assert.strictEqual(notices[5].turnId, notices[0].id);

      // Cold metadata scan must never pick a leading <task-notification> as session title.
      await withTempDir(async (claudeHome) => {
        const sid = "22222222-3333-4444-8555-666666666666";
        const dir = path.join(claudeHome, "projects", "-workspace-demo");
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(
          path.join(dir, `${sid}.jsonl`),
          [
            JSON.stringify({
              ...CLAUDE_BACKGROUND_TASK_FIXTURES.parentDiskJsonlRecords[4],
              sessionId: sid,
            }),
            JSON.stringify({
              type: "user",
              isSidechain: false,
              uuid: "u-real-title",
              timestamp: "2026-12-31T11:13:40.000Z",
              cwd: "/workspace/demo",
              sessionId: sid,
              message: { role: "user", content: "Actual human title" },
            }),
          ].join("\n") + "\n",
          "utf8",
        );

        const { driver } = makeClaudeDriver(claudeHome);
        try {
          const snap = await driver.getSession(sid);
          assert.ok(snap);
          assert.strictEqual(snap.title, "Actual human title");
        } finally {
          driver.dispose();
        }
      });
    });
  });

  suite(
    "Claude runtime deferral, autonomous wake-up queue drain, external-owner-wins & Delete-with-warning",
    () => {
      test("tracks stream-json system task frames, defers idle release with 30-min ceiling + log growth probe, and drains queued turns after autonomous wake-up", async () => {
        await withTempDir(async (claudeHome) => {
          const sid = CLAUDE_BACKGROUND_TASK_FIXTURES.sessionId;
          const cwd = path.join(claudeHome, "workspace");
          await fs.mkdir(cwd, { recursive: true });
          await writeClaudeSession(claudeHome, sid, {
            cwd,
            title: "Claude bg runtime test",
          });

          let fakeNow = 1_000_000;
          let fakeLogSize = 100;
          let fakeLogMtime = 1_000_000;
          const probedPaths: string[] = [];
          const finishedEvents: TurnFinishedEvent[] = [];
          const sessionDeltas: SessionDelta[] = [];

          const { driver, transports } = makeClaudeDriver(claudeHome, {
            managedIdleTimeoutMs: 40,
            backgroundIdleMaxMs: 5_000,
            now: () => fakeNow,
            probeTaskLogActivity: async (logPath) => {
              probedPaths.push(logPath);
              return {
                size: fakeLogSize,
                mtimeMs: fakeLogMtime,
              };
            },
            createTransport: (idx) =>
              new ScriptedClaudeTransport({
                pid: 9100 + idx,
                initializePid: 9200 + idx,
              }),
          });
          const sessionId = `claude:${sid}`;
          const queueManager = new SessionQueueManager({
            store: new PodiumQueueStore(claudeHome),
            isOwnerAlive: async () => false,
            deps: {
              getSession: () => driver.getSession(sid),
              hasActiveManagedTurn: () => driver.hasActiveManagedTurn(sid),
              getPendingInteractions: () => driver.getPendingInteractions(sid),
              sendMessage: (_id, input) => driver.sendMessage(sid, input),
              interruptTurnDriver: () => driver.interruptTurn(sid),
              emitQueueState: () => {},
            },
          });
          await queueManager.arm(23333);
          let secondTurnFinishedResolve!: () => void;
          const secondTurnFinished = new Promise<void>((resolve) => {
            secondTurnFinishedResolve = resolve;
          });
          driver.setOnTurnFinished((ev) => {
            finishedEvents.push(ev);
            queueManager.handleTurnFinished(sessionId, ev);
            if (finishedEvents.length === 2) {
              secondTurnFinishedResolve();
            }
          });
          driver.startWatching(
            (delta) => sessionDeltas.push(delta),
            () => {},
          );

          try {
            // 1. Start and finish human turn while launching a background bash task.
            await driver.sendMessage(sid, {
              text: "Launch background command",
            });
            const transport = transports[0];
            const userFrame = transport.sent.find((m) => m.type === "user");
            const humanUuid = String(userFrame?.uuid ?? "");

            // A non-human task-notification result carrying the human UUID must NOT settle the human turn.
            transport.emit({
              type: "result",
              subtype: "success",
              is_error: false,
              stop_reason: "end_turn",
              terminal_reason: "completed",
              user_message_uuid: humanUuid,
              origin: { kind: "task-notification" },
            });
            await sleep(15);
            assert.strictEqual(
              driver.hasActiveManagedTurn(sid),
              true,
              "explicit non-human origin must be rejected before UUID matching",
            );
            assert.strictEqual(finishedEvents.length, 0);

            // Foreground-only task_started (is_backgrounded: false) + follow-up task_progress (no is_backgrounded) must NOT be counted!
            transport.emit({
              type: "system",
              subtype: "task_started",
              task_id: "aforeground001",
              task_type: "local_agent",
              description: "Foreground subagent",
              is_backgrounded: false,
              session_id: sid,
            });
            transport.emit({
              type: "system",
              subtype: "task_progress",
              task_id: "aforeground001",
              description: "Foreground subagent running tool",
              session_id: sid,
            });
            assert.strictEqual(
              (await driver.getSession(sid))?.activity,
              undefined,
            );

            // Emit system/background_tasks_changed + snake_case stdout tool_use_result with log path.
            transport.emit(
              CLAUDE_BACKGROUND_TASK_FIXTURES.streamSystemTaskFrames[0],
            );
            transport.emit({
              type: "user",
              session_id: sid,
              tool_use_result: {
                background_task_id:
                  CLAUDE_BACKGROUND_TASK_FIXTURES.stoppedBashTaskId,
                background_output_path:
                  "/tmp/claude-1000/demo/tasks/bdavvrx0y.output",
              },
            });

            // Complete human turn -> idle foreground with active background task.
            transport.emit({
              type: "result",
              subtype: "success",
              is_error: false,
              stop_reason: "end_turn",
              terminal_reason: "completed",
              user_message_uuid: humanUuid,
              origin: { kind: "human" },
            });
            await sleep(25);
            assert.strictEqual(finishedEvents.length, 1);
            assert.strictEqual(finishedEvents[0].outcome, "completed");
            // Verify active activity delta was published.
            assert.ok(
              sessionDeltas.some(
                (d) =>
                  d.type === "session_upsert" &&
                  d.session?.activity?.backgroundRunning === 1,
              ),
              "expected session_upsert carrying active backgroundRunning count",
            );

            // Simulate browser disconnect (`stopWatching`) while background task is running.
            driver.stopWatching();

            // Wait past managedIdleTimeoutMs -> baseline log probe recorded, runtime stays alive!
            await sleep(90);
            assert.strictEqual(
              transport.closed,
              false,
              "managed Claude runtime must defer idle release while background task is tracked",
            );
            assert.ok(
              probedPaths.includes(
                "/tmp/claude-1000/demo/tasks/bdavvrx0y.output",
              ),
              "expected task log baseline probe on first deferral tick",
            );
            const bgSnap = await driver.getSession(sid);
            assert.deepStrictEqual(bgSnap?.activity, {
              backgroundRunning: 1,
              subagentsRunning: 0,
              unknown: 0,
              evidence: "runtime",
            });

            // 2. Delete without confirmation fails closed with background_tasks_running.
            await assert.rejects(
              () => driver.deleteSession(sid),
              (err: unknown) =>
                err instanceof AgentControlError &&
                err.code === "background_tasks_running",
            );
            assert.strictEqual(transport.closed, false);

            // 3. Log growth crosses the 5_000ms ceiling (fakeNow += 6_000) and keeps runtime alive!
            fakeNow += 6_000;
            fakeLogSize = 240;
            fakeLogMtime = fakeNow;
            await sleep(90);
            assert.strictEqual(
              transport.closed,
              false,
              "growing task log must reset inactivity clock even past the 5_000ms ceiling",
            );

            // 4. Re-attach watcher and verify autonomous wake-up drains an actually queued message via SessionQueueManager!
            sessionDeltas.length = 0;
            driver.startWatching(
              (delta) => sessionDeltas.push(delta),
              () => {},
            );
            for (const frame of CLAUDE_BACKGROUND_TASK_FIXTURES.autonomousWakeupStdoutSequence) {
              if (frame.type === "result") {
                // Enqueue a follow-up user message while the autonomous wake-up turn is running!
                assert.strictEqual(driver.hasActiveManagedTurn(sid), true);
                await queueManager.enqueueMessage(sessionId, {
                  text: "Queued during autonomous wake-up",
                });
                assert.strictEqual(
                  (await queueManager.getSessionQueue(sessionId)).items.length,
                  1,
                );
              }
              transport.emit({ ...frame, session_id: sid });
              if (frame.type === "assistant") {
                await sleep(10);
              }
            }
            await secondTurnFinished;
            await queueManager.waitForIdle();
            assert.strictEqual(
              finishedEvents.length,
              2,
              "standalone autonomous wake-up turn must emit onTurnFinished once to drain queued messages",
            );
            assert.strictEqual(finishedEvents[1].outcome, "completed");
            // Verify SessionQueueManager actually dispatched the queued message onto the managed transport
            // (reusing the same transport when idle timeout hasn't elapsed, or transparently spawning a
            // fresh transport if an idle tick closed the empty runtime under slow CI scheduling).
            const activeTransport = transports[transports.length - 1];
            const drainedUserFrame = activeTransport.sent.find(
              (m) =>
                m.type === "user" &&
                JSON.stringify(m).includes("Queued during autonomous wake-up"),
            );
            assert.ok(
              drainedUserFrame,
              "SessionQueueManager must dispatch message queued during autonomous wake-up",
            );
            // Finish the drained turn and verify clearing activity session_upsert was emitted.
            activeTransport.emit({
              type: "result",
              subtype: "success",
              is_error: false,
              stop_reason: "end_turn",
              terminal_reason: "completed",
              user_message_uuid: String(drainedUserFrame.uuid ?? ""),
              origin: { kind: "human" },
            });
            await sleep(30);
            assert.ok(
              sessionDeltas.some(
                (d) =>
                  d.type === "session_upsert" &&
                  d.session !== undefined &&
                  d.session.activity === undefined,
              ),
              "expected clearing session_upsert once background tasks completed",
            );

            // After drained turn finishes with empty task set, runtime releases after idle timeout.
            const closeDeadline = Date.now() + 1000;
            while (!activeTransport.closed && Date.now() < closeDeadline) {
              await sleep(15);
            }
            assert.strictEqual(activeTransport.closed, true);

            // 5. Hard inactivity ceiling releases leaked runtime when NO log growth occurs (even across stopWatching!).
            const transportCountBeforeCeiling = transports.length;
            await driver.sendMessage(sid, { text: "Start stalled task" });
            const transport2 = transports[transportCountBeforeCeiling];
            const userFrame2 = transport2.sent.find((m) => m.type === "user");
            transport2.emit(
              CLAUDE_BACKGROUND_TASK_FIXTURES.streamSystemTaskFrames[0],
            );
            transport2.emit({
              type: "result",
              subtype: "success",
              is_error: false,
              stop_reason: "end_turn",
              terminal_reason: "completed",
              user_message_uuid: String(userFrame2?.uuid ?? ""),
              origin: { kind: "human" },
            });
            await sleep(20);
            driver.stopWatching();
            // Advance past the 5_000ms ceiling without any log growth -> must release (initial byte-0 replay must not reset clock!).
            fakeNow += 6_000;
            await sleep(100);
            assert.strictEqual(
              transport2.closed,
              true,
              "inactivity ceiling must release stalled Claude runtime even after stopWatching()",
            );
          } finally {
            queueManager.disarm();
            await queueManager.waitForIdleAndRelease();
            driver.dispose();
          }
        });
      });

      test("tears down idle deferred Claude runtime when an external CLI owner appears (external-owner-wins) and deletes cleanly on confirmBackgroundStop", async () => {
        await withTempDir(async (claudeHome) => {
          const sid = CLAUDE_BACKGROUND_TASK_FIXTURES.stopSessionId;
          const cwd = path.join(claudeHome, "workspace");
          await fs.mkdir(cwd, { recursive: true });
          await writeClaudeSession(claudeHome, sid, {
            cwd,
            title: "External owner & confirmed delete",
          });

          let externalPidAlive = false;
          const { driver, transports } = makeClaudeDriver(claudeHome, {
            managedIdleTimeoutMs: 40,
            isPidAlive: (pid) => pid === 44444 && externalPidAlive,
            createTransport: (idx) =>
              new ScriptedClaudeTransport({
                pid: 9500 + idx,
                initializePid: 9600 + idx,
              }),
          });

          try {
            // Part A: External owner takes over during idle deferral tick -> external owner wins!
            await driver.sendMessage(sid, { text: "Start background task" });
            const transport1 = transports[0];
            const u1 = String(
              transport1.sent.find((m) => m.type === "user")?.uuid ?? "",
            );
            transport1.emit(
              CLAUDE_BACKGROUND_TASK_FIXTURES.streamSystemTaskFrames[0],
            );
            transport1.emit({
              type: "result",
              subtype: "success",
              is_error: false,
              stop_reason: "end_turn",
              terminal_reason: "completed",
              user_message_uuid: u1,
              origin: { kind: "human" },
            });
            await sleep(20);

            // Simulate `claude --resume <sid>` writing its PID file while Podium's child is deferred.
            const sessionsDir = path.join(claudeHome, "sessions");
            await fs.mkdir(sessionsDir, { recursive: true });
            await fs.writeFile(
              path.join(sessionsDir, "44444.json"),
              JSON.stringify({
                pid: 44444,
                sessionId: sid,
                cwd: "/workspace/demo",
                startedAt: Date.now(),
              }),
              "utf8",
            );
            externalPidAlive = true;

            await sleep(100);
            assert.strictEqual(
              transport1.closed,
              true,
              "external CLI owner must tear down Podium's deferred managed child",
            );

            // Remove external owner and verify confirmed delete stops active background work and deletes session.
            externalPidAlive = false;
            await fs.rm(path.join(sessionsDir, "44444.json"), { force: true });

            await driver.sendMessage(sid, {
              text: "Second task before delete",
            });
            const transport2 = transports[1];
            const u2 = String(
              transport2.sent.find((m) => m.type === "user")?.uuid ?? "",
            );
            transport2.emit(
              CLAUDE_BACKGROUND_TASK_FIXTURES.streamSystemTaskFrames[0],
            );
            transport2.emit({
              type: "result",
              subtype: "success",
              is_error: false,
              stop_reason: "end_turn",
              terminal_reason: "completed",
              user_message_uuid: u2,
              origin: { kind: "human" },
            });
            await sleep(20);

            await driver.deleteSession(sid, { confirmBackgroundStop: true });
            assert.strictEqual(transport2.closed, true);
            assert.strictEqual(await driver.getSession(sid), undefined);
          } finally {
            driver.dispose();
          }
        });
      });

      test("Claude R1 regressions: disk tail enriches shell logPath and tracks pendingBackgroundAgentCount; mid-probe completion preserves fresh idle window", async () => {
        await withTempDir(async (claudeHome) => {
          const sid = "33333333-4444-4555-8666-777777777777";
          const cwd = path.join(claudeHome, "workspace");
          await fs.mkdir(cwd, { recursive: true });
          const jsonlPath = await writeClaudeSession(claudeHome, sid, {
            cwd,
            title: "Claude disk enrichment & race test",
          });

          let fakeNow = 2_000_000;
          let fakeLogSize = 50;
          let fakeLogMtime = 2_000_000;
          const probedPaths: string[] = [];
          let holdProbe = false;
          let releaseProbe: (() => void) | undefined;

          const { driver, transports } = makeClaudeDriver(claudeHome, {
            managedIdleTimeoutMs: 50,
            backgroundIdleMaxMs: 4_000,
            now: () => fakeNow,
            probeTaskLogActivity: async (logPath) => {
              probedPaths.push(logPath);
              if (holdProbe) {
                await new Promise<void>((resolve) => {
                  releaseProbe = resolve;
                });
              }
              return { size: fakeLogSize, mtimeMs: fakeLogMtime };
            },
            createTransport: (idx) =>
              new ScriptedClaudeTransport({
                pid: 9700 + idx,
                initializePid: 9800 + idx,
              }),
          });

          try {
            await driver.sendMessage(sid, {
              text: "Launch task without stdout logPath",
            });
            const transport = transports[0];
            const u1 = String(
              transport.sent.find((m) => m.type === "user")?.uuid ?? "",
            );

            // Live task_started WITHOUT output_file (matches real Claude CLI capture!).
            transport.emit({
              type: "system",
              subtype: "task_started",
              task_id: "b5ijwduy9",
              task_type: "local_bash",
              description: "Dev server",
              is_backgrounded: true,
              session_id: sid,
            });
            transport.emit({
              type: "result",
              subtype: "success",
              is_error: false,
              stop_reason: "end_turn",
              terminal_reason: "completed",
              user_message_uuid: u1,
              origin: { kind: "human" },
            });
            await sleep(20);

            // Append disk JSONL toolUseResult carrying backgroundOutputPath + turn_duration carrying pendingBackgroundAgentCount.
            await fs.appendFile(
              jsonlPath,
              [
                JSON.stringify({
                  ...CLAUDE_BACKGROUND_TASK_FIXTURES.parentDiskJsonlRecords[0],
                  sessionId: sid,
                }),
                JSON.stringify({
                  type: "system",
                  subtype: "turn_duration",
                  durationMs: 1200,
                  pendingBackgroundAgentCount: 2,
                  timestamp: "2026-12-31T11:13:31.000Z",
                  sessionId: sid,
                }),
              ].join("\n") + "\n",
              "utf8",
            );

            // First deferral tick polls disk tail, enriches b5ijwduy9 with its logPath, and records pendingBackgroundAgentCount = 2.
            await sleep(90);
            assert.ok(
              probedPaths.some((p) => p.endsWith("b5ijwduy9.output")),
              "disk JSONL backgroundOutputPath must enrich tracked shell task for log-growth probing",
            );
            const snap = await driver.getSession(sid);
            assert.strictEqual(snap?.activity?.backgroundRunning, 1);
            assert.strictEqual(snap?.activity?.subagentsRunning, 2);

            // Clear pendingBackgroundAgentCount on disk via turn_duration=0, then hold the next log probe in flight
            // and complete the last shell task while the probe is awaited -> runtime must NOT be killed immediately!
            await fs.appendFile(
              jsonlPath,
              JSON.stringify({
                type: "system",
                subtype: "turn_duration",
                durationMs: 500,
                pendingBackgroundAgentCount: 0,
                timestamp: "2026-12-31T11:13:32.000Z",
                sessionId: sid,
              }) + "\n",
              "utf8",
            );
            holdProbe = true;
            await sleep(80);
            assert.ok(
              releaseProbe,
              "expected log probe to be awaiting inside release()",
            );
            transport.emit({
              type: "system",
              subtype: "task_notification",
              task_id: "b5ijwduy9",
              status: "completed",
              summary: "Dev server stopped",
              session_id: sid,
            });
            holdProbe = false;
            releaseProbe!();
            await sleep(15);
            assert.strictEqual(
              transport.closed,
              false,
              "completing the last task during an awaited idle probe must keep the newly armed idle window alive",
            );
            // Once the fresh 50ms idle window expires with no wake-up turn, runtime releases cleanly.
            await sleep(90);
            assert.strictEqual(transport.closed, true);
          } finally {
            driver.dispose();
          }
        });
      });

      test("R2 regressions: Codex error-cap preserves live child subagents, malformed terminal entries fail closed, humanCommand intersects availableDecisions; Claude permission PATCH blocked during active bg work, authoritative snapshot clears pendingBackgroundAgentCount, and Turn 1 / post-stopWatching disk count survives", async () => {
        // Part A: Codex R2 regressions
        await withTempDir(async (codexHome) => {
          const parentId = "019dd5a9-9999-7852-9756-59e04f18e001";
          const childId = "019dd5a9-9999-7852-9756-59e04f18e002";
          await writeCodexRollout(codexHome, parentId, {
            title: "Codex R2 regression suite",
          });

          let listMode:
            | "malformed_entry"
            | "error"
            | "experimental_32600"
            | "running"
            | "empty" = "running";
          let listCalls = 0;

          const { driver, transports } = makeCodexDriver(codexHome, {
            managedIdleTimeoutMs: 35,
            routes: {
              "thread/queue/list": () => EMPTY_QUEUE_LIST,
              "thread/resume": () => IDLE_THREAD_RESUME,
              "turn/start": () => ({ result: { turn: { id: "turn-r2-1" } } }),
              "thread/settings/update": () => ({
                error: { code: -32000, message: "timeout" },
              }),
              "thread/backgroundTerminals/list": () => {
                listCalls += 1;
                if (listMode === "malformed_entry") {
                  return { result: { data: [{}], nextCursor: null } };
                }
                if (listMode === "error") {
                  return {
                    error: { code: -32000, message: "transient error" },
                  };
                }
                if (listMode === "experimental_32600") {
                  return {
                    error: {
                      code: -32600,
                      message: "unknown variant: requires experimental api",
                    },
                  };
                }
                if (listMode === "running") {
                  return {
                    result: {
                      data: [
                        {
                          itemId: "shell-r2-1",
                          processId: "proc-r2-1",
                          command: "sleep 30",
                        },
                      ],
                      nextCursor: null,
                    },
                  };
                }
                return { result: { data: [], nextCursor: null } };
              },
              "thread/delete": () => ({ result: {} }),
            },
          });

          try {
            await driver.sendMessage(parentId, { text: "Start R2 test" });
            const transport = transports[0];
            // Check humanCommand intersects availableDecisions (never restores accept_session)
            // and empty availableDecisions does not restore defaults.
            transport.emitServerRequest(
              31,
              "item/commandExecution/requestApproval",
              {
                threadId: parentId,
                turnId: "turn-r2-1",
                command: "echo hi",
                kind: "humanCommand",
                availableDecisions: ["accept", "acceptForSession", "cancel"],
              },
            );
            transport.emitServerRequest(
              32,
              "item/commandExecution/requestApproval",
              {
                threadId: parentId,
                turnId: "turn-r2-1",
                command: "echo empty",
                availableDecisions: [],
              },
            );
            const p = driver.getPendingInteractions(parentId);
            assert.strictEqual(p.length, 2);
            assert.deepStrictEqual(
              p[0].actions,
              ["accept", "cancel"],
              "humanCommand must intersect availableDecisions and never allow accept_session",
            );
            assert.deepStrictEqual(
              p[1].actions,
              [],
              "explicit empty availableDecisions must not restore default actions",
            );
            await driver.respondInteraction(parentId, p[0].requestId, {
              kind: "approval",
              decision: "accept",
            });
            transport.emitNotification("serverRequest/resolved", {
              threadId: parentId,
              requestId: 32,
            });

            // Finish turn while initial poll returns error -> config update must verify liveness before evicting!
            listMode = "error";
            transport.emitNotification("turn/completed", {
              threadId: parentId,
              turn: { id: "turn-r2-1", status: "completed" },
            });
            await sleep(10);
            await assert.rejects(() =>
              driver.updateSessionConfig(parentId, { effort: "high" }),
            );
            assert.strictEqual(
              transport.closed,
              false,
              "ambiguous config failure must NOT evict runtime when terminal liveness cannot be verified",
            );

            // Populate shell, then return malformed entry `data: [{}]` -> must preserve shell and reject delete!
            listMode = "running";
            await sleep(50);
            assert.strictEqual(
              (await driver.getSession(parentId))?.activity?.backgroundRunning,
              1,
            );
            listMode = "malformed_entry";
            await assert.rejects(
              () => driver.deleteSession(parentId),
              (err: unknown) =>
                err instanceof AgentControlError && err.code === "session_busy",
            );
            assert.strictEqual(
              (await driver.getSession(parentId))?.activity?.backgroundRunning,
              1,
              "data: [{}] must fail closed without clearing previously tracked shells",
            );

            // 3+ consecutive terminal poll errors with ONLY a confirmed shell (no child) must ALSO keep runtime alive within 30-min error ceiling!
            listMode = "error";
            listCalls = 0;
            await sleep(180);
            assert.ok(
              listCalls >= 3,
              "expected >= 3 consecutive error polls with confirmed shell",
            );
            assert.strictEqual(
              transport.closed,
              false,
              "3+ consecutive terminal poll errors must NOT kill runtime while a confirmed shell is tracked",
            );
            assert.strictEqual(
              (await driver.getSession(parentId))?.activity?.backgroundRunning,
              1,
            );

            // Start a live child subagent and fail terminal polls 4+ times -> live child subagent MUST keep runtime alive!
            transport.emitNotification("turn/started", {
              threadId: childId,
              turn: { id: "child-turn-r2" },
            });
            listMode = "error";
            listCalls = 0;
            await sleep(220);
            assert.ok(
              listCalls >= 3,
              "expected >= 3 consecutive error polls to cross retry cap",
            );
            assert.strictEqual(
              transport.closed,
              false,
              "3+ consecutive terminal poll errors must NOT kill runtime while live child subagent is active",
            );
            const snapWithChild = await driver.getSession(parentId);
            assert.strictEqual(snapWithChild?.activity?.subagentsRunning, 1);

            // Finish child and confirm that deleteSession with confirmBackgroundStop succeeds
            // even while thread/backgroundTerminals/list is failing, whereas unconfirmed delete stays blocked.
            transport.emitNotification("turn/completed", {
              threadId: childId,
              turn: { id: "child-turn-r2", status: "completed" },
            });
            await assert.rejects(
              () => driver.deleteSession(parentId),
              (err: unknown) =>
                err instanceof AgentControlError && err.code === "session_busy",
            );
            await driver.deleteSession(parentId, {
              confirmBackgroundStop: true,
            });
            assert.strictEqual(transport.closed, true);
          } finally {
            driver.dispose();
          }
        });

        // Verify -32600 experimental/unknown-variant degrades gracefully so unconfirmed delete succeeds.
        await withTempDir(async (codexHome) => {
          const parentId = "019d9200-0000-7000-8000-000000000099";
          await writeCodexRollout(codexHome, parentId, {
            title: "Codex -32600 fallback test",
          });
          const { driver, transports } = makeCodexDriver(codexHome, {
            managedIdleTimeoutMs: 500,
            routes: {
              "thread/queue/list": () => EMPTY_QUEUE_LIST,
              "thread/backgroundTerminals/list": () => ({
                error: {
                  code: -32600,
                  message:
                    "unknown variant `thread/backgroundTerminals/list` (requires experimental API)",
                },
              }),
              "thread/delete": () => ({ result: {} }),
            },
          });
          try {
            await driver.sendMessage(parentId, { text: "Hi" });
            transports[0].emitNotification("turn/completed", {
              threadId: parentId,
              turn: { id: "t-32600", status: "completed" },
            });
            await sleep(10);
            await driver.deleteSession(parentId);
            assert.strictEqual(transports[0].closed, true);
          } finally {
            driver.dispose();
          }
        });

        // Part B: Claude R2 regressions
        await withTempDir(async (claudeHome) => {
          const sid = "44444444-5555-4666-8777-888888888888";
          const cwd = path.join(claudeHome, "workspace");
          await fs.mkdir(cwd, { recursive: true });
          const jsonlPath = await writeClaudeSession(claudeHome, sid, {
            cwd,
            title: "Claude R2 regression suite",
          });

          let dropNextPermissionMode = false;
          const { driver, transports } = makeClaudeDriver(claudeHome, {
            managedIdleTimeoutMs: 40,
            backgroundIdleMaxMs: 10_000,
            requestTimeoutMs: 35,
            now: () => Date.parse("2026-12-31T11:13:35.000Z"),
            createTransport: (idx) =>
              new ScriptedClaudeTransport({
                pid: 9810 + idx,
                initializePid: 9820 + idx,
                autoConfig: true,
                onControlSend: (req) => {
                  if (
                    req.subtype === "set_permission_mode" &&
                    dropNextPermissionMode
                  ) {
                    dropNextPermissionMode = false;
                    return true;
                  }
                  return false;
                },
              }),
          });

          try {
            await driver.sendMessage(sid, { text: "Spawn two agents" });
            const transport = transports[0];
            const u1 = String(
              transport.sent.find((m) => m.type === "user")?.uuid ?? "",
            );
            transport.emit({
              type: "result",
              subtype: "success",
              is_error: false,
              stop_reason: "end_turn",
              terminal_reason: "completed",
              user_message_uuid: u1,
              origin: { kind: "human" },
            });
            await sleep(10);

            // Disconnect browser (stopWatching), then write turn_duration with pendingBackgroundAgentCount: 2
            // even while tracker is currently empty -> immediate unconfirmed Delete BEFORE the idle tick must refresh and reject with background_tasks_running!
            driver.stopWatching();
            await fs.appendFile(
              jsonlPath,
              JSON.stringify({
                type: "system",
                subtype: "turn_duration",
                durationMs: 900,
                pendingBackgroundAgentCount: 2,
                timestamp: "2026-12-31T11:13:40.000Z",
                sessionId: sid,
              }) + "\n",
              "utf8",
            );
            await assert.rejects(
              () => driver.deleteSession(sid),
              (err: unknown) =>
                err instanceof AgentControlError &&
                err.code === "background_tasks_running",
            );
            assert.strictEqual(transport.closed, false);
            await sleep(90);
            assert.strictEqual(
              transport.closed,
              false,
              "idle refresh must discover post-stopWatching pendingBackgroundAgentCount even from an empty tracker",
            );
            assert.strictEqual(
              (await driver.getSession(sid))?.activity?.subagentsRunning,
              2,
            );

            // Direct permission PATCH while idle with active background work succeeds normally when RPC responds...
            await driver.updateSessionConfig(sid, {
              permissionMode: "acceptEdits",
            });
            assert.strictEqual(
              (await driver.getSession(sid))?.config?.permissionMode,
              "acceptEdits",
            );
            assert.strictEqual(transport.closed, false);

            // ...and when set_permission_mode times out while background work is active,
            // it keeps the runtime & tasks alive, stores the requested mode as pending, and rejects with session_busy!
            dropNextPermissionMode = true;
            await assert.rejects(
              () =>
                driver.updateSessionConfig(sid, {
                  permissionMode: "plan",
                }),
              (err: unknown) =>
                err instanceof AgentControlError && err.code === "session_busy",
            );
            assert.strictEqual(
              transport.closed,
              false,
              "permission timeout while background work is active must NOT evict the runtime",
            );
            assert.strictEqual(
              (await driver.getSession(sid))?.config?.permissionMode,
              "plan",
              "timed-out permission mode must be preserved as pending",
            );

            // Subsequent sendMessage confirms the pending mode without locking the user out of the conversation!
            await driver.sendMessage(sid, {
              text: "Continue while bg tasks run",
            });
            assert.strictEqual(transport.closed, false);
            const uPermConfirm = String(
              transport.sent.filter((m) => m.type === "user").at(-1)?.uuid ??
                "",
            );
            transport.emit({
              type: "result",
              subtype: "success",
              is_error: false,
              stop_reason: "end_turn",
              terminal_reason: "completed",
              user_message_uuid: uPermConfirm,
              origin: { kind: "human" },
            });
            await sleep(10);

            // Authoritative background_tasks_changed with 1 subagent retires stale disk count of 2 -> subagentsRunning === 1!
            transport.emit({
              type: "system",
              subtype: "background_tasks_changed",
              tasks: [
                {
                  task_id: "a1111111111111111",
                  task_type: "local_agent",
                  description: "Remaining agent",
                },
              ],
              session_id: sid,
            });
            assert.strictEqual(
              (await driver.getSession(sid))?.activity?.subagentsRunning,
              1,
            );

            // Delayed older disk turn_duration(2) within the same turn epoch must NOT restore stale count!
            await fs.appendFile(
              jsonlPath,
              JSON.stringify({
                type: "system",
                subtype: "turn_duration",
                durationMs: 950,
                pendingBackgroundAgentCount: 2,
                timestamp: "2026-12-31T11:13:41.000Z",
                sessionId: sid,
              }) + "\n",
              "utf8",
            );
            await sleep(60);
            assert.strictEqual(
              (await driver.getSession(sid))?.activity?.subagentsRunning,
              1,
            );

            // Completing the remaining subagent via task_notification clears activity.
            transport.emit({
              type: "system",
              subtype: "task_notification",
              task_id: "a1111111111111111",
              status: "completed",
              summary: "Done",
              session_id: sid,
            });
            assert.strictEqual(
              (await driver.getSession(sid))?.activity,
              undefined,
            );

            // Autonomous turn entered via assistant-frame fallback (without preceding system/init)
            // MUST also advance turnEpoch so a new turn_duration.pendingBackgroundAgentCount is honored!
            transport.emit({
              type: "assistant",
              uuid: "auto-assistant-fallback",
              message: {
                role: "assistant",
                content: [{ type: "text", text: "Autonomous reply" }],
              },
              session_id: sid,
            });
            transport.emit({
              type: "result",
              subtype: "success",
              is_error: false,
              stop_reason: "end_turn",
              terminal_reason: "completed",
              origin: { kind: "task-notification" },
            });
            await fs.appendFile(
              jsonlPath,
              JSON.stringify({
                type: "system",
                subtype: "turn_duration",
                durationMs: 300,
                pendingBackgroundAgentCount: 1,
                timestamp: "2026-12-31T11:13:41.500Z",
                sessionId: sid,
              }) + "\n",
              "utf8",
            );
            await sleep(60);
            assert.strictEqual(
              (await driver.getSession(sid))?.activity?.subagentsRunning,
              1,
              "assistant-frame autonomous turn must advance turnEpoch so disk pendingBackgroundAgentCount is honored",
            );

            // Start a second turn on the SAME runtime, queue a mid-turn permissionMode override,
            // finish turn 2 with a new disk-only pendingBackgroundAgentCount: 1 (new turnEpoch -> MUST be honored!),
            // and verify:
            // 1. A timeout when flushing the deferred permissionMode keeps the runtime alive and leaves permissionMode pending.
            // 2. Retrying sendMessage once RPC responds succeeds while background work is still running (no lockout!).
            await driver.sendMessage(sid, {
              text: "Turn 2 with deferred perm",
            });
            const u2 = String(
              transport.sent.filter((m) => m.type === "user").at(-1)?.uuid ??
                "",
            );
            await driver.updateSessionConfig(sid, {
              permissionMode: "acceptEdits",
            });
            transport.emit({
              type: "result",
              subtype: "success",
              is_error: false,
              stop_reason: "end_turn",
              terminal_reason: "completed",
              user_message_uuid: u2,
              origin: { kind: "human" },
            });
            await fs.appendFile(
              jsonlPath,
              JSON.stringify({
                type: "system",
                subtype: "turn_duration",
                durationMs: 600,
                pendingBackgroundAgentCount: 1,
                timestamp: "2026-12-31T11:13:42.000Z",
                sessionId: sid,
              }) + "\n",
              "utf8",
            );
            await sleep(60);
            assert.strictEqual(
              (await driver.getSession(sid))?.activity?.subagentsRunning,
              1,
              "new turn epoch must honor disk pendingBackgroundAgentCount even after an earlier turn saw background_tasks_changed",
            );
            dropNextPermissionMode = true;
            await assert.rejects(
              () => driver.sendMessage(sid, { text: "Flush deferred perm" }),
              (err: unknown) =>
                err instanceof AgentControlError && err.code === "session_busy",
            );
            assert.strictEqual(
              transport.closed,
              false,
              "timed-out deferred permission flush must keep background tasks alive",
            );
            await driver.sendMessage(sid, {
              text: "Retry flush while bg work runs",
            });
            assert.ok(
              transport.sent.some(
                (m) =>
                  m.type === "control_request" &&
                  (m.request as { subtype?: string; mode?: string })
                    ?.subtype === "set_permission_mode" &&
                  (m.request as { mode?: string })?.mode === "acceptEdits",
              ),
              "deferred permissionMode must still be pending and succeed on retry while background work runs",
            );
            const u3 = String(
              transport.sent.filter((m) => m.type === "user").at(-1)?.uuid ??
                "",
            );
            transport.emit({
              type: "result",
              subtype: "success",
              is_error: false,
              stop_reason: "end_turn",
              terminal_reason: "completed",
              user_message_uuid: u3,
              origin: { kind: "human" },
            });
            await fs.appendFile(
              jsonlPath,
              JSON.stringify({
                type: "system",
                subtype: "turn_duration",
                durationMs: 100,
                pendingBackgroundAgentCount: 0,
                timestamp: "2026-12-31T11:13:43.000Z",
                sessionId: sid,
              }) + "\n",
              "utf8",
            );
            await sleep(90);
            assert.strictEqual(transport.closed, true);
          } finally {
            driver.dispose();
          }
        });
      });

      test("tracks Codex child-thread background terminals after child turn finishes, reconciles Claude count-only subagent completions (deduplicated), and defers Claude idle release across transient transcript refresh errors", async () => {
        // 1. Codex child-thread background terminal outliving child turn.
        await withTempDir(async (codexHome) => {
          const parentId = "019d9200-0000-7000-8000-000000000101";
          const childId = "019d9200-0000-7000-8000-000000000102";
          await writeCodexRollout(codexHome, parentId, {
            title: "Parent with child shell",
          });
          let childHasShell = true;
          const cleanedThreads: string[] = [];
          const { driver, transports } = makeCodexDriver(codexHome, {
            managedIdleTimeoutMs: 40,
            routes: {
              "thread/queue/list": () => EMPTY_QUEUE_LIST,
              "thread/backgroundTerminals/list": (params) => {
                const tid = (params as { threadId?: string })?.threadId;
                if (tid === childId && childHasShell) {
                  return {
                    result: {
                      data: [
                        {
                          itemId: "call_shared_id",
                          processId: "proc_child_1",
                          command: "pnpm dev",
                        },
                      ],
                      nextCursor: null,
                    },
                  };
                }
                return { result: { data: [], nextCursor: null } };
              },
              "thread/backgroundTerminals/clean": (params) => {
                const tid = (params as { threadId?: string })?.threadId;
                if (tid) {
                  cleanedThreads.push(tid);
                }
                if (tid === childId) {
                  childHasShell = false;
                }
                return { result: {} };
              },
              "thread/delete": () => ({ result: {} }),
            },
          });

          try {
            await driver.sendMessage(parentId, { text: "Spawn child" });
            const t = transports[0];
            t.emitNotification("turn/started", {
              threadId: childId,
              turn: { id: "child-t-1" },
            });
            // Child finishes its turn, leaving its own background shell running; parent also finishes.
            t.emitNotification("turn/completed", {
              threadId: childId,
              turn: { id: "child-t-1", status: "completed" },
            });
            t.emitNotification("turn/completed", {
              threadId: parentId,
              turn: { id: "parent-t-1", status: "completed" },
            });
            await sleep(90);
            assert.strictEqual(
              t.closed,
              false,
              "idle release must defer while a finished child thread still has a live background terminal",
            );
            assert.strictEqual(
              (await driver.getSession(parentId))?.activity?.backgroundRunning,
              1,
            );
            await assert.rejects(
              () => driver.deleteSession(parentId),
              (err: unknown) =>
                err instanceof AgentControlError &&
                err.code === "background_tasks_running",
            );
            await driver.deleteSession(parentId, {
              confirmBackgroundStop: true,
            });
            assert.ok(
              cleanedThreads.includes(parentId) &&
                cleanedThreads.includes(childId),
              "confirmed delete must clean background terminals on both parent and retained child threads",
            );
            assert.strictEqual(t.closed, true);
          } finally {
            driver.dispose();
          }
        });

        // 2. Claude count-only subagent completion deduplication (task_updated + task_notification)
        //    and shell completions NOT decrementing pendingBackgroundAgentCount.
        const tracker = new ManagedBackgroundTaskTracker({ now: () => 1000 });
        tracker.setPendingBackgroundAgentCount(2);
        // Shell completion must NOT touch pendingBackgroundAgentCount.
        assert.deepStrictEqual(
          tracker.completeTask("b12345678", { kind: "shell" }),
          { removed: false, becameEmpty: false },
        );
        assert.strictEqual(tracker.pendingAgentCount, 2);
        // First subagent finishes with paired task_updated + task_notification -> decrements ONCE.
        assert.deepStrictEqual(
          tracker.completeTask("a11111111", { kind: "subagent" }),
          { removed: true, becameEmpty: false },
        );
        assert.strictEqual(tracker.pendingAgentCount, 1);
        assert.deepStrictEqual(
          tracker.completeTask("a11111111", { kind: "subagent" }),
          { removed: false, becameEmpty: false },
        );
        assert.strictEqual(tracker.pendingAgentCount, 1);
        // Second subagent completes -> clears count and signals becameEmpty.
        assert.deepStrictEqual(
          tracker.completeTask("a22222222", { kind: "subagent" }),
          { removed: true, becameEmpty: true },
        );
        assert.strictEqual(tracker.pendingAgentCount, 0);
        assert.strictEqual(tracker.hasActiveWork(), false);

        // 3. Claude idle release defers across transient transcript refresh failure when file exists,
        //    then discovers disk pendingBackgroundAgentCount once readable again (and releases after bounded errors if unreadable).
        await withTempDir(async (claudeHome) => {
          const sid = "55555555-6666-4777-8888-999999999999";
          const cwd = path.join(claudeHome, "workspace");
          await fs.mkdir(cwd, { recursive: true });
          const jsonlPath = await writeClaudeSession(claudeHome, sid, {
            cwd,
            title: "Claude idle refresh failure deferral",
          });

          const { driver, transports } = makeClaudeDriver(claudeHome, {
            managedIdleTimeoutMs: 45,
            backgroundIdleMaxMs: 10_000,
            now: () => Date.parse("2026-12-31T11:13:45.000Z"),
            createTransport: (idx) =>
              new ScriptedClaudeTransport({
                pid: 9850 + idx,
                initializePid: 9860 + idx,
              }),
          });

          try {
            await driver.sendMessage(sid, { text: "Run task" });
            const transport = transports[0];
            const u1 = String(
              transport.sent.find((m) => m.type === "user")?.uuid ?? "",
            );
            // Hold the first idle tick's refresh failing via a gate so the test is deterministic
            // regardless of event-loop timing under extension-host load.
            const origPoll = (
              driver as unknown as {
                triggerImmediateTailPoll: (id: string) => Promise<boolean>;
              }
            ).triggerImmediateTailPoll.bind(driver);
            let failPolls = true;
            let failedIdleCalls = 0;
            (
              driver as unknown as {
                triggerImmediateTailPoll: (id: string) => Promise<boolean>;
              }
            ).triggerImmediateTailPoll = async (id: string) => {
              if (failPolls) {
                failedIdleCalls += 1;
                return false;
              }
              return origPoll(id);
            };

            transport.emit({
              type: "result",
              subtype: "success",
              is_error: false,
              stop_reason: "end_turn",
              terminal_reason: "completed",
              user_message_uuid: u1,
              origin: { kind: "human" },
            });
            // Wait until the first idle tick has run (post-result poll + 2 idle attempts = 3 calls).
            const deadline = Date.now() + 1000;
            while (failedIdleCalls < 3 && Date.now() < deadline) {
              await sleep(10);
            }
            assert.ok(
              failedIdleCalls >= 3,
              "expected post-result poll plus first idle-tick attempts to fail",
            );
            assert.strictEqual(
              transport.closed,
              false,
              "first failed transcript refresh must defer idle release rather than closing immediately",
            );
            // Append disk pendingBackgroundAgentCount: 1 and re-enable poll before the next tick succeeds.
            await fs.appendFile(
              jsonlPath,
              JSON.stringify({
                type: "system",
                subtype: "turn_duration",
                durationMs: 400,
                pendingBackgroundAgentCount: 1,
                timestamp: "2026-12-31T11:13:50.000Z",
                sessionId: sid,
              }) + "\n",
              "utf8",
            );
            failPolls = false;
            await sleep(75);
            assert.strictEqual(transport.closed, false);
            assert.strictEqual(
              (await driver.getSession(sid))?.activity?.subagentsRunning,
              1,
            );
            // Terminal task_updated + task_notification for count-only subagent clears activity cleanly -> releases on next idle tick!
            transport.emit({
              type: "system",
              subtype: "task_updated",
              task_id: "a9999999999999999",
              patch: { status: "completed" },
              session_id: sid,
            });
            transport.emit({
              type: "system",
              subtype: "task_notification",
              task_id: "a9999999999999999",
              status: "completed",
              summary: "Subagent finished",
              session_id: sid,
            });
            assert.strictEqual(
              (await driver.getSession(sid))?.activity,
              undefined,
            );
            await sleep(90);
            assert.strictEqual(transport.closed, true);
          } finally {
            driver.dispose();
          }
        });
      });

      test("PR #367 R2 Copilot regressions: excludes foreground Claude agents from count-only completion, floors initial diskReadFloorOffset at indexed.size, ignores delayed prior-turn turn_duration after autonomous init, serializes/drains Codex child polls, and handles SubAgentActivity interrupted", async () => {
        // 1. Known foreground Claude agent completion must NOT decrement count-only pendingBackgroundAgentCount.
        const tracker = new ManagedBackgroundTaskTracker({ now: () => 1000 });
        tracker.setPendingBackgroundAgentCount(1);
        tracker.markForegroundTask("a_foreground_only");
        assert.deepStrictEqual(
          tracker.completeTask("a_foreground_only", { kind: "subagent" }),
          { removed: false, becameEmpty: false },
        );
        assert.strictEqual(tracker.pendingAgentCount, 1);

        // 2. Claude: lagging activeTail offset before spawn must floor diskReadFloorOffset at indexed.size,
        //    AND a delayed previous-turn turn_duration completing after stdout clears agents + starts autonomous init
        //    must NOT restore the stale count.
        await withTempDir(async (claudeHome) => {
          const sid = "66666666-7777-4888-8999-aaaaaaaaaaaa";
          const cwd = path.join(claudeHome, "workspace");
          await fs.mkdir(cwd, { recursive: true });
          const jsonlPath = await writeClaudeSession(claudeHome, sid, {
            cwd,
            title: "Lagging tail + delayed turn_duration test",
          });

          let fakeNow = Date.parse("2026-12-31T11:20:00.000Z");
          const { driver, transports } = makeClaudeDriver(claudeHome, {
            managedIdleTimeoutMs: 500,
            backgroundIdleMaxMs: 10_000,
            now: () => fakeNow,
            createTransport: (idx) =>
              new ScriptedClaudeTransport({
                pid: 9910 + idx,
                initializePid: 9920 + idx,
              }),
          });

          try {
            // Prime an active tail at the initial file size, then simulate an external CLI appending
            // a historical turn_duration(pendingBackgroundAgentCount: 3) BEFORE Podium spawns its runtime.
            await driver.getEvents(sid);
            await fs.appendFile(
              jsonlPath,
              JSON.stringify({
                type: "system",
                subtype: "turn_duration",
                durationMs: 250,
                pendingBackgroundAgentCount: 3,
                timestamp: "2026-12-31T11:19:50.000Z",
                sessionId: sid,
              }) + "\n",
              "utf8",
            );

            // Spawning managed runtime floors diskReadFloorOffset at Math.max(tailOffset, indexed.size),
            // so the historical turn_duration(3) is NOT imported as live work!
            await driver.sendMessage(sid, {
              text: "Resume after external CLI",
            });
            const transport = transports[0];
            assert.strictEqual(
              (await driver.getSession(sid))?.activity,
              undefined,
              "pre-runtime pendingBackgroundAgentCount from lagging tail must not be imported as live work",
            );

            // Finish turn 1 while stdout clears background tasks and immediately starts an autonomous turn (`init`),
            // advancing turnEpoch & liveBgEvidenceWatermarkMs BEFORE turn 1's older turn_duration is read from disk.
            const u1 = String(
              transport.sent.find((m) => m.type === "user")?.uuid ?? "",
            );
            fakeNow = Date.parse("2026-12-31T11:20:05.000Z");
            transport.emit({
              type: "result",
              subtype: "success",
              is_error: false,
              stop_reason: "end_turn",
              terminal_reason: "completed",
              user_message_uuid: u1,
              origin: { kind: "human" },
            });
            fakeNow = Date.parse("2026-12-31T11:20:10.000Z");
            transport.emit({
              type: "system",
              subtype: "background_tasks_changed",
              tasks: [],
              written_at: "2026-12-31T11:20:10.000Z",
              session_id: sid,
            });
            transport.emit({
              type: "system",
              subtype: "init",
              written_at: "2026-12-31T11:20:10.050Z",
              session_id: sid,
            });
            // Now turn 1's earlier turn_duration (timestamp 11:20:05 < producer watermark 11:20:10) flushes to disk!
            await fs.appendFile(
              jsonlPath,
              JSON.stringify({
                type: "system",
                subtype: "turn_duration",
                durationMs: 500,
                pendingBackgroundAgentCount: 2,
                timestamp: "2026-12-31T11:20:05.000Z",
                sessionId: sid,
              }) + "\n",
              "utf8",
            );
            await driver.getEvents(sid);
            assert.strictEqual(
              (await driver.getSession(sid))?.activity,
              undefined,
              "delayed prior-turn turn_duration must not restore cleared counts after autonomous init",
            );

            // Foreground-only agent (`is_backgrounded: false`) completing must NOT clear a real disk count.
            // Also verify buffered autonomous stdout arriving AFTER the autonomous turn already wrote its JSONL:
            // receipt-time `fakeNow` is 11:20:40, while the autonomous turn's disk `turn_duration` timestamp is 11:20:25!
            fakeNow = Date.parse("2026-12-31T11:20:40.000Z");
            transport.emit({
              type: "result",
              subtype: "success",
              is_error: false,
              stop_reason: "end_turn",
              terminal_reason: "completed",
              origin: { kind: "task-notification" },
              session_id: sid,
            });
            // Buffered autonomous turn 2 arrives late at receipt time 11:20:40, carrying producer `written_at: 11:20:20`,
            // while its JSONL `turn_duration` (with `pendingBackgroundAgentCount: 1`) was already written at 11:20:25.
            transport.emit({
              type: "system",
              subtype: "init",
              written_at: "2026-12-31T11:20:20.000Z",
              session_id: sid,
            });
            transport.emit({
              type: "assistant",
              parent_tool_use_id: null,
              timestamp: "2026-12-31T11:20:22.000Z",
              session_id: sid,
              message: {
                role: "assistant",
                content: [{ type: "text", text: "Spawning follow-up agent" }],
              },
            });
            await fs.appendFile(
              jsonlPath,
              JSON.stringify({
                type: "system",
                subtype: "turn_duration",
                durationMs: 200,
                pendingBackgroundAgentCount: 1,
                timestamp: "2026-12-31T11:20:25.000Z",
                sessionId: sid,
              }) + "\n",
              "utf8",
            );
            await driver.getEvents(sid);
            assert.strictEqual(
              (await driver.getSession(sid))?.activity?.subagentsRunning,
              1,
              "buffered stdout arriving at receipt time 11:20:40 must not discard current-turn disk count written at 11:20:25",
            );
            transport.emit({
              type: "system",
              subtype: "task_started",
              task_id: "a_fg_agent_1",
              task_type: "local_agent",
              is_backgrounded: false,
              session_id: sid,
            });
            transport.emit({
              type: "system",
              subtype: "task_notification",
              task_id: "a_fg_agent_1",
              status: "completed",
              summary: "Foreground agent done",
              session_id: sid,
            });
            assert.strictEqual(
              (await driver.getSession(sid))?.activity?.subagentsRunning,
              1,
              "completing a known foreground agent must not decrement count-only background subagents",
            );
          } finally {
            driver.dispose();
          }
        });

        // 3. Codex: SubAgentActivity kind "interrupted" completes child task,
        //    and a child thread discovered mid-poll is polled before reconciliation so its shell is not missed.
        await withTempDir(async (codexHome) => {
          const parentId = "019d9200-0000-7000-8000-000000000201";
          const child1Id = "019d9200-0000-7000-8000-000000000202";
          const child2Id = "019d9200-0000-7000-8000-000000000203";
          await writeCodexRollout(codexHome, parentId, {
            title: "Codex interrupted + mid-poll child test",
          });

          let injectedChild2 = false;
          let transportRef:
            | {
                emitNotification: (
                  m: string,
                  p: Record<string, unknown>,
                ) => void;
              }
            | undefined;
          const { driver, transports } = makeCodexDriver(codexHome, {
            managedIdleTimeoutMs: 500,
            routes: {
              "thread/queue/list": () => EMPTY_QUEUE_LIST,
              "thread/backgroundTerminals/list": async (params) => {
                const tid = (params as { threadId?: string })?.threadId;
                if (tid === parentId && !injectedChild2) {
                  injectedChild2 = true;
                  // Discover child2 mid-poll (it starts and finishes leaving a shell running).
                  transportRef?.emitNotification("turn/started", {
                    threadId: child2Id,
                    turn: { id: "c2-t1" },
                  });
                  transportRef?.emitNotification("turn/completed", {
                    threadId: child2Id,
                    turn: { id: "c2-t1", status: "completed" },
                  });
                }
                if (tid === child2Id) {
                  return {
                    result: {
                      data: [
                        {
                          itemId: "shell_c2",
                          command: "pnpm watch",
                        },
                      ],
                      nextCursor: null,
                    },
                  };
                }
                return { result: { data: [], nextCursor: null } };
              },
              "thread/backgroundTerminals/clean": () => ({ result: {} }),
              "thread/delete": () => ({ result: {} }),
            },
          });

          try {
            await driver.sendMessage(parentId, { text: "Spawn child" });
            const t = transports[0];
            transportRef = t;

            // child1 started & interrupted via parent SubAgentActivity -> must clear subagentsRunning!
            t.emitNotification("item/completed", {
              threadId: parentId,
              item: {
                type: "subAgentActivity",
                kind: "started",
                agentThreadId: child1Id,
                agentPath: "/root/interrupt-me",
              },
            });
            assert.strictEqual(
              (await driver.getSession(parentId))?.activity?.subagentsRunning,
              1,
            );
            t.emitNotification("item/completed", {
              threadId: parentId,
              item: {
                type: "subAgentActivity",
                kind: "interrupted",
                agentThreadId: child1Id,
                agentPath: "/root/interrupt-me",
              },
            });
            assert.strictEqual(
              (await driver.getSession(parentId))?.activity,
              undefined,
              "SubAgentActivity kind 'interrupted' must clear active child subagent",
            );

            // Finish parent turn -> deleteSession polls parent, discovers child2 mid-poll,
            // drains child2's terminal list before reconciling, and rejects unconfirmed delete!
            t.emitNotification("turn/completed", {
              threadId: parentId,
              turn: { id: "p-t1", status: "completed" },
            });
            await assert.rejects(
              () => driver.deleteSession(parentId),
              (err: unknown) =>
                err instanceof AgentControlError &&
                err.code === "background_tasks_running",
            );
            assert.strictEqual(
              (await driver.getSession(parentId))?.activity?.backgroundRunning,
              1,
              "child discovered during terminal poll must be polled before reconciliation",
            );
          } finally {
            driver.dispose();
          }
        });
      });

      test("PR #367 R3 Copilot regressions: prevents newer tracked subagent completion from subtracting an older count-only snapshot and records untracked subagent terminal IDs when pending count is zero", async () => {
        // 1. Snapshot represents count-only agent A (`pendingBackgroundAgentCount: 1`).
        //    Newer tracked agent B starts (`upsertTask`) and completes (`completeTask`).
        //    Completing B must NOT subtract from A's snapshot count!
        const tracker = new ManagedBackgroundTaskTracker({ now: () => 1000 });
        tracker.setPendingBackgroundAgentCount(1);
        assert.strictEqual(tracker.toActivitySummary()?.subagentsRunning, 1);

        tracker.upsertTask({
          id: "agent_B_tracked",
          kind: "subagent",
          label: "Newer tracked agent B",
        });
        // Both count-only A and newer tracked B are running concurrently -> 2 subagents.
        assert.strictEqual(tracker.toActivitySummary()?.subagentsRunning, 2);

        const doneB = tracker.completeTask("agent_B_tracked", {
          kind: "subagent",
        });
        assert.strictEqual(doneB.removed, true);
        assert.strictEqual(
          doneB.becameEmpty,
          false,
          "completing newer tracked agent B must not clear count-only agent A",
        );
        assert.strictEqual(tracker.pendingAgentCount, 1);
        assert.strictEqual(tracker.hasActiveWork(), true);
        assert.strictEqual(tracker.toActivitySummary()?.subagentsRunning, 1);

        // Conversely, if a tracked subagent C WAS already present when the snapshot was captured,
        // completing C DOES decrement that snapshot count.
        tracker.upsertTask({
          id: "agent_C_in_snapshot",
          kind: "subagent",
          label: "Tracked agent C",
        });
        tracker.setPendingBackgroundAgentCount(2); // represents A (count-only) + C (tracked)
        assert.strictEqual(tracker.toActivitySummary()?.subagentsRunning, 2);
        const doneC = tracker.completeTask("agent_C_in_snapshot", {
          kind: "subagent",
        });
        assert.strictEqual(doneC.removed, true);
        assert.strictEqual(doneC.becameEmpty, false);
        assert.strictEqual(tracker.pendingAgentCount, 1);
        assert.strictEqual(tracker.toActivitySummary()?.subagentsRunning, 1);

        // Completing A now clears the remaining count-only snapshot cleanly.
        const doneA = tracker.completeTask("agent_A_count_only", {
          kind: "subagent",
        });
        assert.deepStrictEqual(doneA, { removed: true, becameEmpty: true });
        assert.strictEqual(tracker.hasActiveWork(), false);
        assert.strictEqual(tracker.toActivitySummary(), undefined);

        // 2. Interleaved stdout/disk race:
        //    Untracked subagent X emits `task_updated` while `pendingBackgroundAgentCount === 0`,
        //    then disk `turn_duration` reports `pendingBackgroundAgentCount: 1` for active agent Y,
        //    then X's paired `task_notification` arrives -> X's duplicate MUST NOT clear Y's count!
        await withTempDir(async (claudeHome) => {
          const sid = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
          const cwd = path.join(claudeHome, "workspace");
          await fs.mkdir(cwd, { recursive: true });
          const jsonlPath = await writeClaudeSession(claudeHome, sid, {
            cwd,
            title: "Stdout/disk terminal deduplication test",
          });

          let fakeNow = Date.parse("2026-12-31T11:30:00.000Z");
          const { driver, transports } = makeClaudeDriver(claudeHome, {
            managedIdleTimeoutMs: 500,
            backgroundIdleMaxMs: 10_000,
            now: () => fakeNow,
            createTransport: (idx) =>
              new ScriptedClaudeTransport({
                pid: 9930 + idx,
                initializePid: 9940 + idx,
              }),
          });

          try {
            await driver.sendMessage(sid, { text: "Spawn background agents" });
            const transport = transports[0];
            const u1 = String(
              transport.sent.find((m) => m.type === "user")?.uuid ?? "",
            );
            // X emits `task_updated` (completed) BEFORE any disk count is loaded (pending count is 0).
            transport.emit({
              type: "system",
              subtype: "task_updated",
              task_id: "a_untracked_X",
              patch: { status: "completed" },
              session_id: sid,
            });
            // Turn finishes and disk reports `pendingBackgroundAgentCount: 1` for still-running agent Y.
            transport.emit({
              type: "result",
              subtype: "success",
              is_error: false,
              stop_reason: "end_turn",
              terminal_reason: "completed",
              user_message_uuid: u1,
              origin: { kind: "human" },
            });
            fakeNow = Date.parse("2026-12-31T11:30:05.000Z");
            await fs.appendFile(
              jsonlPath,
              JSON.stringify({
                type: "system",
                subtype: "turn_duration",
                durationMs: 300,
                pendingBackgroundAgentCount: 1,
                timestamp: "2026-12-31T11:30:05.000Z",
                sessionId: sid,
              }) + "\n",
              "utf8",
            );
            await driver.getEvents(sid);
            assert.strictEqual(
              (await driver.getSession(sid))?.activity?.subagentsRunning,
              1,
            );
            // Now X's paired `task_notification` arrives -> must be deduplicated and NOT clear Y!
            transport.emit({
              type: "system",
              subtype: "task_notification",
              task_id: "a_untracked_X",
              status: "completed",
              summary: "Agent X finished",
              session_id: sid,
            });
            assert.strictEqual(
              (await driver.getSession(sid))?.activity?.subagentsRunning,
              1,
              "paired terminal frame for earlier untracked subagent X must not decrement Y's count",
            );
            // Unconfirmed delete must still fail closed because Y is still active!
            await assert.rejects(
              () => driver.deleteSession(sid),
              (err: unknown) =>
                err instanceof AgentControlError &&
                err.code === "background_tasks_running",
            );
          } finally {
            driver.dispose();
          }
        });

        // 3. PR #367 R4 Copilot regression:
        //    Buffered autonomous stdout arriving AFTER the autonomous turn already wrote its JSONL
        //    (receipt-time `this.now()` is later than disk `turn_duration.timestamp`, AND frames omit `written_at`)
        //    must NOT discard the current autonomous turn's `pendingBackgroundAgentCount`, while a delayed
        //    prior-turn `turn_duration` arriving after an unstamped empty snapshot WITHOUT a new disk turn opener
        //    still gets rejected.
        await withTempDir(async (claudeHome) => {
          const sid = "88888888-9999-4aaa-8bbb-cccccccccccc";
          const cwd = path.join(claudeHome, "workspace");
          await fs.mkdir(cwd, { recursive: true });
          const jsonlPath = await writeClaudeSession(claudeHome, sid, {
            cwd,
            title: "Buffered stdout after current-turn JSONL write",
          });

          let fakeNow = Date.parse("2026-12-31T12:00:00.000Z");
          const { driver, transports } = makeClaudeDriver(claudeHome, {
            managedIdleTimeoutMs: 500,
            backgroundIdleMaxMs: 10_000,
            now: () => fakeNow,
            createTransport: (idx) =>
              new ScriptedClaudeTransport({
                pid: 9950 + idx,
                initializePid: 9960 + idx,
              }),
          });

          try {
            await driver.sendMessage(sid, { text: "Start initial turn" });
            const transport = transports[0];
            const u1 = String(
              transport.sent.find((m) => m.type === "user")?.uuid ?? "",
            );
            // Turn 1 finishes on stdout, emits an unstamped authoritative empty snapshot.
            transport.emit({
              type: "result",
              subtype: "success",
              is_error: false,
              stop_reason: "end_turn",
              terminal_reason: "completed",
              user_message_uuid: u1,
              origin: { kind: "human" },
            });
            transport.emit({
              type: "system",
              subtype: "background_tasks_changed",
              tasks: [],
              session_id: sid,
            });
            // First: a delayed prior-turn `turn_duration` arrives AFTER autonomous `init`
            // (unstamped) with NO subsequent disk turn opener — it MUST be rejected so cleared
            // counts from Turn 1 are not restored.
            fakeNow = Date.parse("2026-12-31T12:00:30.000Z");
            transport.emit({
              type: "system",
              subtype: "init",
              session_id: sid,
            });
            await fs.appendFile(
              jsonlPath,
              JSON.stringify({
                type: "system",
                subtype: "turn_duration",
                durationMs: 250,
                pendingBackgroundAgentCount: 3,
                timestamp: "2026-12-31T12:00:02.000Z",
                sessionId: sid,
              }) + "\n",
              "utf8",
            );
            await driver.getEvents(sid);
            assert.strictEqual(
              (await driver.getSession(sid))?.activity,
              undefined,
              "delayed prior-turn turn_duration without a new disk turn opener after unstamped snapshot must be rejected",
            );

            // Next: Autonomous turn 2 writes its disk opener + `turn_duration(pendingBackgroundAgentCount: 2)`
            // at 12:00:05, while stdout (`assistant` + `result`) was buffered until receipt time 12:00:30!
            await fs.appendFile(
              jsonlPath,
              [
                JSON.stringify({
                  ...CLAUDE_BACKGROUND_TASK_FIXTURES.parentDiskJsonlRecords[4],
                  sessionId: sid,
                  timestamp: "2026-12-31T12:00:04.000Z",
                }),
                JSON.stringify({
                  type: "system",
                  subtype: "turn_duration",
                  durationMs: 400,
                  pendingBackgroundAgentCount: 2,
                  timestamp: "2026-12-31T12:00:05.000Z",
                  sessionId: sid,
                }),
              ].join("\n") + "\n",
              "utf8",
            );
            transport.emit({
              type: "assistant",
              parent_tool_use_id: null,
              session_id: sid,
              message: {
                role: "assistant",
                content: [{ type: "text", text: "Started two agents" }],
              },
            });
            transport.emit({
              type: "result",
              subtype: "success",
              is_error: false,
              stop_reason: "end_turn",
              terminal_reason: "completed",
              origin: { kind: "task-notification" },
              session_id: sid,
            });

            await driver.getEvents(sid);
            assert.strictEqual(
              (await driver.getSession(sid))?.activity?.subagentsRunning,
              2,
              "buffered autonomous stdout arriving after JSONL write must not discard current-turn pendingBackgroundAgentCount",
            );
            await assert.rejects(
              () => driver.deleteSession(sid),
              (err: unknown) =>
                err instanceof AgentControlError &&
                err.code === "background_tasks_running",
            );
          } finally {
            driver.dispose();
          }
        });

        // 4. PR #367 R5/R6 Copilot regressions:
        //    (a) Reverse stdout/disk ordering + snapshot-membership provenance:
        //        - Verified member A (`startedAtMs <= snapshotTs <= completedAtMs`) completing on stdout
        //          before disk reads `turn_duration(pendingBackgroundAgentCount: 1)` reconciles cleanly to 0.
        //        - Later-started agent B (`startedAtMs > snapshotTs`) completing before the delayed disk read
        //          does NOT clear running agent A's snapshot count!
        //        - Unstamped delayed completion (no producer timestamps) does NOT clear a snapshot count!
        //    (b) Autonomous wake-up (`system/init` or `assistant` fallback) arriving while `sendMessage`
        //        is awaiting a pending config flush (`runtime.dispatching = true`) MUST still be tracked:
        //        - post-flush check rejects the human prompt with `turn_in_progress`, AND
        //        - a `set_permission_mode` timeout during that autonomous turn preserves the runtime
        //          rather than evicting an active autonomous turn!
        await withTempDir(async (claudeHome) => {
          // Part (a): tracker unit checks for producer-provenance membership + full ClaudeDriver tests.
          const tracker = new ManagedBackgroundTaskTracker({
            now: () => Date.parse("2026-12-31T12:10:05.000Z"),
          });
          // Verified member A: started 12:10:00 <= snapshot 12:10:01 <= completed 12:10:05 -> subtracts!
          tracker.completeTask("a_done_before_disk", {
            kind: "subagent",
            startedAtMs: Date.parse("2026-12-31T12:10:00.000Z"),
            completedAtMs: Date.parse("2026-12-31T12:10:05.000Z"),
          });
          tracker.setPendingBackgroundAgentCount(1, {
            snapshotTimestampMs: Date.parse("2026-12-31T12:10:01.000Z"),
          });
          assert.strictEqual(
            tracker.toActivitySummary(),
            undefined,
            "older disk count of 1 must be reconciled against verified member completed after snapshot",
          );

          // Unrelated later-started agent B: started 12:10:03 > snapshot 12:10:01, finished 12:10:04 ->
          // MUST NOT subtract running agent A's snapshot count!
          const trackerLater = new ManagedBackgroundTaskTracker({
            now: () => Date.parse("2026-12-31T12:10:05.000Z"),
          });
          trackerLater.upsertTask({
            id: "a_later_b",
            kind: "subagent",
            startedAtMs: Date.parse("2026-12-31T12:10:03.000Z"),
          });
          trackerLater.completeTask("a_later_b", {
            kind: "subagent",
            completedAtMs: Date.parse("2026-12-31T12:10:04.000Z"),
          });
          trackerLater.setPendingBackgroundAgentCount(1, {
            snapshotTimestampMs: Date.parse("2026-12-31T12:10:01.000Z"),
          });
          assert.strictEqual(
            trackerLater.toActivitySummary()?.subagentsRunning,
            1,
            "subagent B started AFTER snapshot must not clear running subagent A's snapshot count",
          );

          // Delayed unstamped completion frame arriving after snapshot (receipt time 12:10:05 > snapshot 12:10:01,
          // no producer timestamps) MUST NOT clear snapshot count!
          const trackerUnstamped = new ManagedBackgroundTaskTracker({
            now: () => Date.parse("2026-12-31T12:10:05.000Z"),
          });
          trackerUnstamped.completeTask("a_unstamped_b", { kind: "subagent" });
          trackerUnstamped.setPendingBackgroundAgentCount(1, {
            snapshotTimestampMs: Date.parse("2026-12-31T12:10:01.000Z"),
          });
          assert.strictEqual(
            trackerUnstamped.toActivitySummary()?.subagentsRunning,
            1,
            "unstamped completion frame with only receipt time must not clear a disk snapshot count",
          );

          // A newer count of 2 when 1 agent completed earlier (12:10:05 < 12:10:10) stays 2.
          tracker.setPendingBackgroundAgentCount(2, {
            snapshotTimestampMs: Date.parse("2026-12-31T12:10:10.000Z"),
          });
          assert.strictEqual(tracker.toActivitySummary()?.subagentsRunning, 2);

          // Snapshot-before-completion (R7 regression): snapshot at t=12:10:10 counts running
          // agent A; a delayed completion for untracked B with `completedAtMs = 12:10:05 < 12:10:10`
          // (or an untracked agent C with `startedAtMs = 12:10:11 > 12:10:10`) MUST NOT decrement A's count!
          const trackerSnapFirst = new ManagedBackgroundTaskTracker({
            now: () => Date.parse("2026-12-31T12:10:12.000Z"),
          });
          trackerSnapFirst.setPendingBackgroundAgentCount(1, {
            snapshotTimestampMs: Date.parse("2026-12-31T12:10:10.000Z"),
          });
          assert.deepStrictEqual(
            trackerSnapFirst.completeTask("a_stale_predating", {
              kind: "subagent",
              completedAtMs: Date.parse("2026-12-31T12:10:05.000Z"),
            }),
            { removed: false, becameEmpty: false },
          );
          assert.deepStrictEqual(
            trackerSnapFirst.completeTask("a_started_after_snap", {
              kind: "subagent",
              startedAtMs: Date.parse("2026-12-31T12:10:11.000Z"),
              completedAtMs: Date.parse("2026-12-31T12:10:12.000Z"),
            }),
            { removed: false, becameEmpty: false },
          );
          assert.strictEqual(
            trackerSnapFirst.toActivitySummary()?.subagentsRunning,
            1,
            "delayed completion predating snapshot and post-snapshot completion must not decrement snapshot count",
          );
          assert.deepStrictEqual(
            trackerSnapFirst.completeTask("a_valid_after_snap", {
              kind: "subagent",
              startedAtMs: Date.parse("2026-12-31T12:10:08.000Z"),
              completedAtMs: Date.parse("2026-12-31T12:10:12.500Z"),
            }),
            { removed: true, becameEmpty: true },
          );
          assert.strictEqual(trackerSnapFirst.toActivitySummary(), undefined);

          const sid = "99999999-aaaa-4bbb-8ccc-dddddddddddd";
          const cwd = path.join(claudeHome, "workspace");
          await fs.mkdir(cwd, { recursive: true });
          const jsonlPath = await writeClaudeSession(claudeHome, sid, {
            cwd,
            title:
              "Reverse stdout/disk + autonomous wake-up during config flush",
          });

          let fakeNow = Date.parse("2026-12-31T12:10:00.000Z");
          let holdSetModel: (() => void) | undefined;
          let dropNextPermissionMode = false;
          let emitWakeupOnPerm = false;
          let transportRef: ScriptedClaudeTransport | undefined;

          const { driver, transports } = makeClaudeDriver(claudeHome, {
            managedIdleTimeoutMs: 500,
            backgroundIdleMaxMs: 10_000,
            requestTimeoutMs: 40,
            now: () => fakeNow,
            createTransport: (idx) =>
              new ScriptedClaudeTransport({
                pid: 9970 + idx,
                initializePid: 9980 + idx,
                autoConfig: true,
                onControlSend: (req, reqId, t) => {
                  if (
                    req.subtype === "set_model" &&
                    holdSetModel === undefined &&
                    transportRef
                  ) {
                    holdSetModel = () => {
                      t.emit({
                        type: "control_response",
                        response: {
                          subtype: "success",
                          request_id: reqId,
                          response: { model: req.model },
                        },
                      });
                    };
                    // Emit autonomous wake-up `system/init` WHILE `sendMessage` is awaiting `set_model`!
                    t.emit({
                      type: "system",
                      subtype: "init",
                      written_at: "2026-12-31T12:10:20.000Z",
                      session_id: sid,
                    });
                    return true;
                  }
                  if (
                    req.subtype === "set_permission_mode" &&
                    dropNextPermissionMode
                  ) {
                    dropNextPermissionMode = false;
                    if (emitWakeupOnPerm) {
                      emitWakeupOnPerm = false;
                      // Emit autonomous wake-up via `assistant` fallback while permission flush is in flight!
                      t.emit({
                        type: "assistant",
                        parent_tool_use_id: null,
                        timestamp: "2026-12-31T12:10:30.000Z",
                        session_id: sid,
                        message: {
                          role: "assistant",
                          content: [
                            {
                              type: "text",
                              text: "Autonomous reply during perm flush",
                            },
                          ],
                        },
                      });
                    }
                    return true;
                  }
                  return false;
                },
              }),
          });

          try {
            await driver.sendMessage(sid, {
              text: "Spawn untracked subagent A",
            });
            const transport = transports[0];
            const u1 = String(
              transport.sent.find((m) => m.type === "user")?.uuid ?? "",
            );
            transport.emit({
              type: "result",
              subtype: "success",
              is_error: false,
              stop_reason: "end_turn",
              terminal_reason: "completed",
              user_message_uuid: u1,
              origin: { kind: "human" },
            });

            // Reverse ordering (verified member A): A completes on stdout at 12:10:05 with
            // `duration_ms: 4000` (started 12:10:01 <= snapshot 12:10:02 <= completed 12:10:05)
            // BEFORE disk poll reads Turn 1's earlier `turn_duration(pendingBackgroundAgentCount: 1)` at 12:10:02!
            fakeNow = Date.parse("2026-12-31T12:10:05.000Z");
            transport.emit({
              type: "system",
              subtype: "task_updated",
              task_id: "a1111222233334444",
              patch: {
                status: "completed",
                end_time: Date.parse("2026-12-31T12:10:05.000Z"),
              },
              written_at: "2026-12-31T12:10:05.000Z",
              session_id: sid,
            });
            transport.emit({
              type: "system",
              subtype: "task_notification",
              task_id: "a1111222233334444",
              status: "completed",
              summary: "Done",
              usage: { duration_ms: 4000 },
              written_at: "2026-12-31T12:10:05.100Z",
              session_id: sid,
            });
            await fs.appendFile(
              jsonlPath,
              JSON.stringify({
                type: "system",
                subtype: "turn_duration",
                durationMs: 300,
                pendingBackgroundAgentCount: 1,
                timestamp: "2026-12-31T12:10:02.000Z",
                sessionId: sid,
              }) + "\n",
              "utf8",
            );
            await driver.getEvents(sid);
            assert.strictEqual(
              (await driver.getSession(sid))?.activity,
              undefined,
              "lagging disk turn_duration must not resurrect verified member subagent already completed on stdout",
            );

            // Reverse ordering (non-member B): B starts at 12:10:07.500 (AFTER snapshot 12:10:07.000)
            // and finishes at 12:10:08.500 before disk poll reads snapshot(1) at 12:10:07.000 ->
            // B MUST NOT clear running subagent A's snapshot count!
            transport.emit({
              type: "system",
              subtype: "task_started",
              task_id: "a2222333344445555",
              task_type: "local_agent",
              is_backgrounded: true,
              start_time: Date.parse("2026-12-31T12:10:07.500Z"),
              written_at: "2026-12-31T12:10:07.500Z",
              session_id: sid,
            });
            transport.emit({
              type: "system",
              subtype: "task_notification",
              task_id: "a2222333344445555",
              status: "completed",
              summary: "Short-lived B done",
              duration_ms: 1000,
              written_at: "2026-12-31T12:10:08.500Z",
              session_id: sid,
            });
            // Also emit an unstamped delayed completion for C at receipt time 12:10:09 -> must NOT clear A!
            fakeNow = Date.parse("2026-12-31T12:10:09.000Z");
            transport.emit({
              type: "system",
              subtype: "task_notification",
              task_id: "a3333444455556666",
              status: "completed",
              summary: "Unstamped C done",
              session_id: sid,
            });
            await fs.appendFile(
              jsonlPath,
              JSON.stringify({
                type: "system",
                subtype: "turn_duration",
                durationMs: 300,
                pendingBackgroundAgentCount: 1,
                timestamp: "2026-12-31T12:10:07.000Z",
                sessionId: sid,
              }) + "\n",
              "utf8",
            );
            await driver.getEvents(sid);
            assert.strictEqual(
              (await driver.getSession(sid))?.activity?.subagentsRunning,
              1,
              "later-started B and unstamped delayed C must not clear running subagent A's snapshot count",
            );
            // Snapshot-before-completion (R7): a delayed completion predating the 12:10:07.000
            // snapshot (completed at 12:10:06.000) MUST NOT clear running subagent A's count!
            transport.emit({
              type: "system",
              subtype: "task_notification",
              task_id: "a5555666677778888",
              status: "completed",
              summary: "Stale earlier agent",
              written_at: "2026-12-31T12:10:06.000Z",
              session_id: sid,
            });
            assert.strictEqual(
              (await driver.getSession(sid))?.activity?.subagentsRunning,
              1,
              "delayed completion predating the active disk snapshot must not decrement A's count",
            );
            // Now A actually finishes -> clears cleanly.
            transport.emit({
              type: "system",
              subtype: "task_notification",
              task_id: "a4444555566667777",
              status: "completed",
              summary: "A done",
              written_at: "2026-12-31T12:10:09.500Z",
              session_id: sid,
            });
            assert.strictEqual(
              (await driver.getSession(sid))?.activity,
              undefined,
            );

            // Part (b1): Queue a pending model override (via a running turn), then finish the turn
            // and trigger `sendMessage` -> while `set_model` is in flight (`dispatching = true`),
            // an autonomous `system/init` arrives -> `sendMessage` MUST reject with `turn_in_progress`
            // without writing a second human prompt into the autonomous turn!
            transport.emit({
              type: "system",
              subtype: "init",
              written_at: "2026-12-31T12:10:15.000Z",
              session_id: sid,
            });
            await driver.updateSessionConfig(sid, {
              model: "claude-sonnet-4-6",
            });
            transport.emit({
              type: "result",
              subtype: "success",
              is_error: false,
              stop_reason: "end_turn",
              terminal_reason: "completed",
              origin: { kind: "task-notification" },
              session_id: sid,
            });
            const sentUserCountBefore = transport.sent.filter(
              (m) => m.type === "user",
            ).length;
            transportRef = transport;
            const sendPromise = driver.sendMessage(sid, {
              text: "Should not enter autonomous turn",
            });
            const waitDeadline = Date.now() + 1000;
            while (!holdSetModel && Date.now() < waitDeadline) {
              await sleep(5);
            }
            assert.ok(holdSetModel, "expected set_model flush to start");
            holdSetModel();
            await assert.rejects(
              () => sendPromise,
              (err: unknown) =>
                err instanceof AgentControlError &&
                err.code === "turn_in_progress",
              "post-flush check must block human prompt when autonomous wake-up started during config flush",
            );
            assert.strictEqual(
              transport.sent.filter((m) => m.type === "user").length,
              sentUserCountBefore,
              "must not write human prompt into active autonomous turn",
            );
            assert.strictEqual(
              (await driver.getSession(sid))?.status,
              "running",
            );

            // Part (b2): Queue pending permissionMode while that autonomous turn is running, finish it,
            // then during `sendMessage`'s `set_permission_mode` timeout an autonomous `assistant`
            // fallback wakes -> runtime MUST be preserved (NOT evicted)!
            await driver.updateSessionConfig(sid, {
              permissionMode: "acceptEdits",
            });
            transport.emit({
              type: "result",
              subtype: "success",
              is_error: false,
              stop_reason: "end_turn",
              terminal_reason: "completed",
              origin: { kind: "task-notification" },
              session_id: sid,
            });
            dropNextPermissionMode = true;
            emitWakeupOnPerm = true;
            await assert.rejects(
              () =>
                driver.sendMessage(sid, { text: "Trigger perm flush timeout" }),
              (err: unknown) =>
                err instanceof AgentControlError && err.code === "session_busy",
            );
            assert.strictEqual(
              transport.closed,
              false,
              "permission timeout during autonomous wake-up must NOT evict the active autonomous turn",
            );
            assert.strictEqual(
              (await driver.getSession(sid))?.status,
              "running",
            );

            // End the autonomous turn cleanly and confirm unconfirmed Delete succeeds (no stuck count).
            transport.emit({
              type: "result",
              subtype: "success",
              is_error: false,
              stop_reason: "end_turn",
              terminal_reason: "completed",
              origin: { kind: "task-notification" },
              session_id: sid,
            });
            assert.strictEqual(
              (await driver.getSession(sid))?.activity,
              undefined,
            );
            await driver.deleteSession(sid);
            assert.strictEqual(transport.closed, true);
          } finally {
            driver.dispose();
          }
        });
      });
    },
  );
});
