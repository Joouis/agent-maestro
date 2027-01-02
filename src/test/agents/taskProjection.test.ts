import { OpenAPIHono } from "@hono/zod-openapi";
import * as assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { mock } from "node:test";
import * as vscode from "vscode";

import {
  MAX_FINISHED_TASKS_IN_SNAPSHOT,
  MAX_TASK_DETAIL_LENGTH,
  MAX_TASK_LABEL_LENGTH,
  MAX_TASK_RESULT_SUMMARY_LENGTH,
  MAX_TASK_SNAPSHOT_BYTES,
  MAX_UNKNOWN_TASKS_IN_SNAPSHOT,
  PHASE1_TASK_CAPABILITIES,
  SessionTaskProjectionStore,
  buildBoundedSessionTaskSnapshot,
  deriveSessionActivitySummary,
  reboundTaskSnapshotToByteCeiling,
  sanitizeTaskId,
  taskSnapshotsStructurallyEqual,
} from "../../agents/backgroundTasks";
import type { AgentDriver } from "../../agents/driver";
import { normalizeAgyTranscriptLine } from "../../agents/drivers/agyDriver";
import { ClaudeTranscriptNormalizer } from "../../agents/drivers/claudeDriver";
import { CodexRolloutNormalizer } from "../../agents/drivers/codexDriver";
import { normalizeCopilotEventLine } from "../../agents/drivers/copilotDriver";
import { SessionHub } from "../../agents/sessionHub";
import {
  AgentControlError,
  SAFE_TASK_ID_PATTERN,
  type SessionStreamEvent,
  type SessionTask,
  type SessionTaskSnapshot,
  type UnifiedEvent,
  type UnifiedSession,
} from "../../agents/types";
import {
  BACKGROUND_TASKS_V1_FEATURE,
  EndpointManager,
  LOCAL_PODIUM_NODE_FEATURES,
} from "../../server/endpoints/endpointManager";
import * as transport from "../../server/endpoints/safePeerTransport";
import { normalizeAndValidateEndpointUrl } from "../../server/endpoints/urlSafety";
import { registerPodiumRoutes } from "../../server/routes/podiumRoutes";
import {
  SessionTaskSnapshotSchema,
  UnifiedEventSchema,
} from "../../server/schemas/podium";
import { PODIUM_ENDPOINTS_STATE_KEY } from "../../utils/constant";
import { localRequest } from "../server/localRequest";
import {
  ScriptedAcpTransport,
  makeAgyDriver,
  makeCopilotDriver,
  seedAgyManagedSession,
  seedCopilotSession,
  sleep,
} from "./acpTestFixtures";
import {
  ANTIGRAVITY_BACKGROUND_TASK_FIXTURES,
  CLAUDE_BACKGROUND_TASK_FIXTURES,
  CODEX_BACKGROUND_TASK_FIXTURES,
  COPILOT_BACKGROUND_TASK_FIXTURES,
} from "./backgroundTasks.fixtures";
import {
  ScriptedClaudeTransport,
  makeClaudeDriver,
  writeClaudeSession,
} from "./claudeTestFixtures";
import {
  EMPTY_QUEUE_LIST,
  IDLE_THREAD_RESUME,
  codexRpcRoutes,
  makeCodexDriver,
  writeCodexRollout,
} from "./codexTestFixtures";

const TS = "2026-12-31T11:13:30.000Z";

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

function makeTask(overrides: Partial<SessionTask> = {}): SessionTask {
  return {
    id: "shell-1",
    kind: "shell",
    nativeTaskId: "1",
    label: "npm run dev",
    state: "running",
    stateEvidence: "runtime",
    startedAt: TS,
    capabilities: { ...PHASE1_TASK_CAPABILITIES },
    ...overrides,
  };
}

function makeSession(overrides: Partial<UnifiedSession> = {}): UnifiedSession {
  return {
    id: "codex:demo",
    agentId: "codex",
    nativeId: "demo",
    title: "Task projection demo",
    cwd: "/workspace/demo",
    source: "cli",
    controlMode: "managed",
    status: "idle",
    capabilities: {
      discoverSessions: true,
      liveTail: true,
      sendMessage: true,
      queueMessage: true,
      steerTurn: true,
      approveInteraction: true,
      interruptTurn: true,
      forkSession: false,
      renameSession: true,
      deleteSession: true,
      configureSession: true,
      createSession: true,
    },
    createdAt: TS,
    updatedAt: TS,
    ...overrides,
  };
}

function parseSseFrames(
  raw: string,
): Array<{ event: string; id?: string; data: unknown }> {
  const frames: Array<{ event: string; id?: string; data: unknown }> = [];
  for (const chunk of raw.split("\n\n")) {
    const trimmed = chunk.trim();
    if (!trimmed || trimmed.startsWith(":")) {
      continue;
    }
    let event = "message";
    let id: string | undefined;
    const dataLines: string[] = [];
    for (const line of trimmed.split("\n")) {
      if (line.startsWith("event:")) {
        event = line.slice("event:".length).trim();
      } else if (line.startsWith("id:")) {
        id = line.slice("id:".length).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).trimStart());
      }
    }
    if (dataLines.length > 0) {
      const joined = dataLines.join("\n");
      let data: unknown = joined;
      try {
        data = JSON.parse(joined);
      } catch {
        // Leave raw string if not JSON.
      }
      frames.push({ event, ...(id ? { id } : {}), data });
    }
  }
  return frames;
}

async function readSseUntil(
  res: Response,
  stopWhen: (text: string) => boolean,
  timeoutMs = 2_000,
): Promise<string> {
  const reader = res.body?.getReader();
  assert.ok(reader, "SSE response must have a readable body");
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      const remaining = Math.max(10, deadline - Date.now());
      const readPromise = reader.read();
      const timeoutPromise = new Promise<{
        value?: Uint8Array;
        done: boolean;
        timedOut: true;
      }>((resolve) =>
        setTimeout(() => resolve({ done: false, timedOut: true }), remaining),
      );
      const outcome = await Promise.race([
        readPromise.then((r) => ({ ...r, timedOut: false as const })),
        timeoutPromise,
      ]);
      if (outcome.timedOut) {
        break;
      }
      if (outcome.value) {
        text += decoder.decode(outcome.value, { stream: true });
      }
      if (outcome.done || stopWhen(text)) {
        break;
      }
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  return text;
}

suite("Phase 1 SessionTaskSnapshot projection, drivers & federation", () => {
  suite("buildBoundedSessionTaskSnapshot & SessionTaskProjectionStore", () => {
    test("enforces evidence honesty, field bounds, deduplication, and URL-safe IDs", () => {
      const safeSlash = sanitizeTaskId(
        "shell",
        "33333333-4444-4555-8666-777777777777/task-72",
      );
      assert.match(safeSlash, SAFE_TASK_ID_PATTERN);
      assert.equal(safeSlash.includes("/"), false);
      assert.equal(safeSlash.includes(":"), false);
      assert.equal(sanitizeTaskId("shell-task", "72"), "shell-task-72");

      const longLabel = "A".repeat(MAX_TASK_LABEL_LENGTH + 40);
      const longDetail = "B".repeat(MAX_TASK_DETAIL_LENGTH + 40);
      const longSummary = "C".repeat(MAX_TASK_RESULT_SUMMARY_LENGTH + 80);

      const snapshot = buildBoundedSessionTaskSnapshot({
        sessionId: "codex:demo",
        generation: "gen-1",
        revision: 1,
        tasks: [
          makeTask({
            id: "shell-disk-running",
            state: "running",
            stateEvidence: "transcript", // MUST downgrade to unknown!
            label: longLabel,
            detail: longDetail,
            resultSummary: longSummary,
          }),
          makeTask({
            id: "sub-dup",
            kind: "subagent",
            label: "Old label",
            state: "unknown",
            stateEvidence: "transcript",
          }),
          makeTask({
            id: "sub-dup",
            kind: "subagent",
            label: "Updated live label",
            state: "running",
            stateEvidence: "runtime",
            pendingInteractionIds: ["req-1", "req-1"],
          }),
        ],
      });

      assert.equal(snapshot.tasks.length, 2);
      // Runtime-active waiting subagent sorts ahead of unknown disk task.
      assert.equal(snapshot.tasks[0].id, "sub-dup");
      assert.equal(snapshot.tasks[0].label, "Updated live label");
      assert.deepEqual(snapshot.tasks[0].pendingInteractionIds, ["req-1"]);
      assert.equal(snapshot.tasks[1].id, "shell-disk-running");
      assert.equal(snapshot.tasks[1].state, "unknown");
      assert.equal(snapshot.tasks[1].label.length, MAX_TASK_LABEL_LENGTH);
      assert.equal(snapshot.tasks[1].detail?.length, MAX_TASK_DETAIL_LENGTH);
      assert.equal(
        snapshot.tasks[1].resultSummary?.length,
        MAX_TASK_RESULT_SUMMARY_LENGTH,
      );
      assert.deepEqual(snapshot.counts, {
        backgroundRunning: 0,
        subagentsRunning: 1,
        unknown: 1,
        evidence: "runtime",
      });
    });

    test("applies deterministic 4-tier 64 KiB overflow trimming including all-waiting overflow with unclipped counts", () => {
      const tasks: SessionTask[] = [];
      // 25 unknown tasks + 25 finished tasks -> cap at 20 each immediately
      for (let i = 0; i < 25; i++) {
        tasks.push(
          makeTask({
            id: `shell-unk-${i}`,
            state: "unknown",
            stateEvidence: "transcript",
            startedAt: new Date(1_700_000_000_000 + i * 1_000).toISOString(),
          }),
        );
        tasks.push(
          makeTask({
            id: `shell-fin-${i}`,
            state: "completed",
            stateEvidence: "transcript",
            startedAt: new Date(1_700_000_100_000 + i * 1_000).toISOString(),
          }),
        );
      }
      const cappedByTier = buildBoundedSessionTaskSnapshot({
        sessionId: "codex:demo",
        generation: "g1",
        revision: 1,
        tasks,
      });
      assert.equal(
        cappedByTier.tasks.filter((t) => t.state === "unknown").length,
        MAX_UNKNOWN_TASKS_IN_SNAPSHOT,
      );
      assert.equal(
        cappedByTier.tasks.filter((t) => t.state === "completed").length,
        MAX_FINISHED_TASKS_IN_SNAPSHOT,
      );
      assert.equal(cappedByTier.truncatedUnknown, 5);
      assert.equal(cappedByTier.truncatedFinished, 5);
      assert.equal(cappedByTier.counts.unknown, 25);

      // Finished tasks must be sorted by completion time (`endedAt`), not `startedAt`,
      // so a long-running task that started earliest but finished most recently is kept!
      const longRunningLatestFinish = makeTask({
        id: "sub-long-running-latest-finish",
        kind: "subagent",
        state: "completed",
        stateEvidence: "transcript",
        startedAt: new Date(1_699_000_000_000).toISOString(),
        endedAt: new Date(1_700_000_999_000).toISOString(),
      });
      const finishedByEndSnap = buildBoundedSessionTaskSnapshot({
        sessionId: "codex:demo",
        generation: "g1b",
        revision: 1,
        tasks: [
          ...tasks.filter((t) => t.state === "completed"),
          longRunningLatestFinish,
        ],
      });
      assert.equal(
        finishedByEndSnap.tasks[0]?.id,
        "sub-long-running-latest-finish",
        "long-running task that finished most recently must sort first and survive finished pruning",
      );
      assert.equal(finishedByEndSnap.truncatedFinished, 6);

      // Force byte-budget overflow across all 4 tiers including waiting-active tasks.
      const bigPayload = "X".repeat(1_800);
      const waitingTasks: SessionTask[] = [];
      for (let i = 0; i < 60; i++) {
        waitingTasks.push(
          makeTask({
            id: `sub-wait-${String(i).padStart(2, "0")}`,
            kind: "subagent",
            label: `Waiting subagent ${i}`,
            resultSummary: bigPayload,
            state: "running",
            stateEvidence: "runtime",
            pendingInteractionIds: [`req-${i}`],
            startedAt: new Date(1_700_000_200_000 + i * 1_000).toISOString(),
          }),
        );
      }
      const allWaiting = buildBoundedSessionTaskSnapshot({
        sessionId: "codex:demo",
        generation: "g2",
        revision: 2,
        tasks: waitingTasks,
      });
      const byteSize = Buffer.byteLength(JSON.stringify(allWaiting), "utf8");
      assert.ok(
        byteSize <= MAX_TASK_SNAPSHOT_BYTES,
        `expected <= ${MAX_TASK_SNAPSHOT_BYTES} bytes, got ${byteSize}`,
      );
      assert.equal(allWaiting.counts.subagentsRunning, 60);
      assert.ok((allWaiting.truncatedActive ?? 0) > 0);
      assert.equal(
        allWaiting.tasks.length + (allWaiting.truncatedActive ?? 0),
        60,
      );
      // Newest waiting task must be retained first.
      assert.equal(allWaiting.tasks[0].id, "sub-wait-59");
    });

    test("SessionTaskProjectionStore deduplicates structurally equal snapshots and rotates generation on reset", () => {
      const store = new SessionTaskProjectionStore();
      const emitted: SessionTaskSnapshot[] = [];
      store.setOnChanged((_nativeId, snap) => emitted.push(snap));

      const task = makeTask();
      const r1 = store.publish("demo", {
        sessionId: "codex:demo",
        tasks: [task],
      });
      assert.equal(r1.changed, true);
      assert.equal(r1.snapshot.revision, 1);
      assert.equal(emitted.length, 1);

      // Identical projection does not bump revision or emit.
      const r2 = store.publish("demo", {
        sessionId: "codex:demo",
        tasks: [makeTask()],
      });
      assert.equal(r2.changed, false);
      assert.equal(r2.snapshot.generation, r1.snapshot.generation);
      assert.equal(r2.snapshot.revision, 1);
      assert.equal(emitted.length, 1);
      assert.equal(
        taskSnapshotsStructurallyEqual(r1.snapshot, r2.snapshot),
        true,
      );

      // Structural change increments revision inside same generation.
      const r3 = store.publish("demo", {
        sessionId: "codex:demo",
        tasks: [makeTask({ state: "completed", exitCode: 0 })],
      });
      assert.equal(r3.changed, true);
      assert.equal(r3.snapshot.generation, r1.snapshot.generation);
      assert.equal(r3.snapshot.revision, 2);
      assert.equal(emitted.length, 2);

      // Generation rotation resets revision to 1 with a new generation.
      const r4 = store.publish("demo", {
        sessionId: "codex:demo",
        tasks: [makeTask({ state: "completed", exitCode: 0 })],
        rotateGeneration: true,
      });
      assert.equal(r4.changed, true);
      assert.notEqual(r4.snapshot.generation, r1.snapshot.generation);
      assert.equal(r4.snapshot.revision, 1);
      assert.equal(emitted.length, 3);
    });

    test("reboundTaskSnapshotToByteCeiling re-trims federated snapshots that exceed 64 KiB after prefixing while preserving counts", () => {
      const tasks: SessionTask[] = [];
      for (let i = 0; i < 45; i++) {
        tasks.push(
          makeTask({
            id: `sub-fed-${String(i).padStart(2, "0")}`,
            kind: "subagent",
            label: `Federated worker ${i}`,
            childSessionId: `codex:child-${String(i).padStart(2, "0")}`,
            resultSummary: "R".repeat(1_550),
            state: "running",
            stateEvidence: "runtime",
            startedAt: new Date(1_700_000_300_000 + i * 1_000).toISOString(),
          }),
        );
      }
      const ownerSnap = buildBoundedSessionTaskSnapshot({
        sessionId: "codex:demo",
        generation: "g-fed",
        revision: 1,
        tasks,
      });
      assert.ok(
        Buffer.byteLength(JSON.stringify(ownerSnap), "utf8") <=
          MAX_TASK_SNAPSHOT_BYTES,
      );
      const longPrefix = "ep:remote-endpoint-with-very-long-id:";
      const inflated: SessionTaskSnapshot = {
        ...ownerSnap,
        sessionId: `${longPrefix}${ownerSnap.sessionId}`,
        tasks: ownerSnap.tasks.map((t) => ({
          ...t,
          ...(t.childSessionId
            ? { childSessionId: `${longPrefix}${t.childSessionId}` }
            : {}),
        })),
      };
      // Force >64 KiB by setting a tight ceiling just below inflated size.
      const inflatedBytes = Buffer.byteLength(JSON.stringify(inflated), "utf8");
      const bounded = reboundTaskSnapshotToByteCeiling(
        inflated,
        inflatedBytes - 500,
      );
      assert.ok(
        Buffer.byteLength(JSON.stringify(bounded), "utf8") <=
          inflatedBytes - 500,
      );
      assert.deepEqual(bounded.counts, ownerSnap.counts);
      assert.equal(
        bounded.tasks.length + (bounded.truncatedActive ?? 0),
        ownerSnap.tasks.length + (ownerSnap.truncatedActive ?? 0),
      );
      assert.ok(
        (bounded.truncatedActive ?? 0) > (ownerSnap.truncatedActive ?? 0),
      );
    });
  });

  suite("Codex task projection", () => {
    test("projects disk SubAgentActivity, spawn task refs, and CommandExecution background shells", () => {
      const normalizer = new CodexRolloutNormalizer(
        CODEX_BACKGROUND_TASK_FIXTURES.parentThreadId,
        "2026-12-31T11:13:36.000Z",
      );
      const events =
        CODEX_BACKGROUND_TASK_FIXTURES.parentRolloutRecords.flatMap((rec) =>
          normalizer.feedLine(JSON.stringify(rec)),
        );

      const spawnCall = events.find(
        (e): e is Extract<UnifiedEvent, { type: "tool_call" }> =>
          e.type === "tool_call" && e.callId === "call_codex_spawn_01",
      );
      assert.ok(spawnCall, "expected spawn_agent tool_call");
      assert.equal(spawnCall.kind, "subagent");

      const spawnResult = events.find(
        (e): e is Extract<UnifiedEvent, { type: "tool_result" }> =>
          e.type === "tool_result" && e.callId === "call_codex_spawn_01",
      );
      assert.ok(spawnResult?.task, "expected task ref on spawn tool_result");
      assert.equal(
        spawnResult.task.taskId,
        sanitizeTaskId("sub", CODEX_BACKGROUND_TASK_FIXTURES.childThreadId),
      );
      assert.equal(spawnResult.task.kind, "subagent");
      assert.equal(
        spawnResult.task.childSessionId,
        `codex:${CODEX_BACKGROUND_TASK_FIXTURES.childThreadId}`,
      );

      const diskTasks = normalizer.getProjectedDiskTasks();
      const subTask = diskTasks.find((t) => t.kind === "subagent");
      assert.ok(subTask, "expected projected subagent disk task");
      assert.equal(subTask.state, "completed");
      assert.equal(subTask.originCallId, "call_codex_spawn_01");
      assert.equal(
        subTask.childSessionId,
        `codex:${CODEX_BACKGROUND_TASK_FIXTURES.childThreadId}`,
      );
      assert.ok(subTask.resultSummary?.includes("SECOND_TURN_OK"));

      const shellTask = diskTasks.find((t) => t.kind === "shell");
      assert.ok(shellTask, "expected projected CommandExecution shell task");
      assert.equal(
        shellTask.nativeTaskId,
        "exec-44444444-4444-4444-8444-444444444444",
      );
      assert.equal(shellTask.state, "failed");
      assert.equal(shellTask.exitCode, -1);
      assert.ok((shellTask.durationMs ?? 0) >= 3_600);
    });

    test("projects Codex multi_agent_v1 CollabAgentToolCall spawns, Open task refs, and subagent_notification completions", async () => {
      const parentId = "019a0000-0000-7000-8000-000000000051";
      const childId = "019a0000-0000-7000-8000-000000000052";
      const spawnCallId = "call_v1_spawn_01";

      const spawnRecords = [
        {
          timestamp: "2027-01-01T12:06:32.660Z",
          ordinal: 10,
          type: "response_item",
          payload: {
            type: "function_call",
            status: "completed",
            id: "fc_v1_spawn_1",
            name: "spawn_agent",
            namespace: "multi_agent_v1",
            arguments: JSON.stringify({
              message: "Inspect package.json and report back",
            }),
            call_id: spawnCallId,
          },
        },
        {
          timestamp: "2027-01-01T12:06:32.681Z",
          ordinal: 12,
          type: "event_msg",
          payload: {
            type: "item_completed",
            thread_id: parentId,
            turn_id: "turn_v1_1",
            item: {
              type: "CollabAgentToolCall",
              id: spawnCallId,
              tool: "spawn_agent",
              status: "completed",
              sender_thread_id: parentId,
              receiver_thread_ids: [childId],
              receiver_agents: [
                { thread_id: childId, agent_nickname: "Leibniz" },
              ],
              prompt: "Inspect package.json and report back",
              model: "gpt-5.4",
              reasoning_effort: "medium",
              agents_states: { [childId]: "pending_init" },
            },
            started_at_ms: 1798805192669,
            completed_at_ms: 1798805192681,
          },
        },
        {
          timestamp: "2027-01-01T12:06:32.686Z",
          ordinal: 13,
          type: "response_item",
          payload: {
            type: "function_call_output",
            id: "fco_v1_spawn_1",
            call_id: spawnCallId,
            output: JSON.stringify({ agent_id: childId, nickname: "Leibniz" }),
          },
        },
      ];

      const normalizer = new CodexRolloutNormalizer(
        parentId,
        "2027-01-01T12:06:32.000Z",
      );
      const spawnEvents = spawnRecords.flatMap((rec) =>
        normalizer.feedLine(JSON.stringify(rec)),
      );

      const spawnCall = spawnEvents.find(
        (e): e is Extract<UnifiedEvent, { type: "tool_call" }> =>
          e.type === "tool_call" && e.callId === spawnCallId,
      );
      assert.ok(spawnCall, "expected multi_agent_v1.spawn_agent tool_call");
      assert.equal(spawnCall.kind, "subagent");

      const spawnResult = spawnEvents.find(
        (e): e is Extract<UnifiedEvent, { type: "tool_result" }> =>
          e.type === "tool_result" && e.callId === spawnCallId,
      );
      assert.ok(
        spawnResult?.task,
        "expected task ref on multi_agent_v1 spawn tool_result for Open button",
      );
      assert.equal(spawnResult.task.taskId, sanitizeTaskId("sub", childId));
      assert.equal(spawnResult.task.kind, "subagent");
      assert.equal(spawnResult.task.openTranscript, true);
      assert.equal(spawnResult.task.childSessionId, `codex:${childId}`);

      const pendingDiskTasks = normalizer.getProjectedDiskTasks();
      assert.equal(pendingDiskTasks.length, 1);
      assert.equal(pendingDiskTasks[0].label, "Leibniz");
      assert.equal(pendingDiskTasks[0].originCallId, spawnCallId);
      assert.equal(pendingDiskTasks[0].state, "unknown");
      assert.equal(pendingDiskTasks[0].childSessionId, `codex:${childId}`);

      // Verify cold listSessions bounded-tail scan detects unresolved CollabAgentToolCall spawn.
      await withTempDir("podium-codex-v1-cold-", async (codexHome) => {
        await writeCodexRollout(codexHome, parentId, {
          cwd: "/workspace/demo",
          includeTurn: false,
          extraRecords: spawnRecords as Record<string, unknown>[],
        });
        const { driver } = makeCodexDriver(codexHome);
        try {
          const sessions = await driver.listSessions();
          const parent = sessions.find((s) => s.nativeId === parentId);
          assert.ok(parent, "expected parent session from listSessions");
          assert.equal(parent.activity?.unknown, 1);
          assert.equal(parent.activity?.evidence, "transcript");
        } finally {
          driver.dispose();
        }
      });

      // Feed `<subagent_notification>` completion record: must transition task
      // to completed + capture summary without emitting a fake user_message.
      const notifRecord = {
        timestamp: "2027-01-01T12:06:35.000Z",
        ordinal: 21,
        type: "response_item",
        payload: {
          type: "message",
          id: "msg_v1_subnotif_1",
          role: "user",
          content: [
            {
              type: "input_text",
              text: `<subagent_notification>\n${JSON.stringify({
                agent_path: childId,
                status: { completed: "V1_CHILD_RESULT_OK" },
              })}\n</subagent_notification>`,
            },
          ],
        },
      };
      const notifEvents = normalizer.feedLine(JSON.stringify(notifRecord));
      assert.equal(
        notifEvents.length,
        0,
        "subagent_notification must not emit a fake user_message",
      );
      const completedTasks = normalizer.getProjectedDiskTasks();
      assert.equal(completedTasks.length, 1);
      assert.equal(completedTasks[0].state, "completed");
      assert.equal(completedTasks[0].resultSummary, "V1_CHILD_RESULT_OK");
      assert.ok((completedTasks[0].durationMs ?? 0) >= 2_000);

      // Verify cold listSessions clears `unknown` once `<subagent_notification>` is present.
      await withTempDir("podium-codex-v1-done-", async (codexHome) => {
        await writeCodexRollout(codexHome, parentId, {
          cwd: "/workspace/demo",
          includeTurn: false,
          extraRecords: [...spawnRecords, notifRecord] as Record<
            string,
            unknown
          >[],
        });
        const { driver } = makeCodexDriver(codexHome);
        try {
          const sessions = await driver.listSessions();
          const parent = sessions.find((s) => s.nativeId === parentId);
          assert.ok(parent);
          assert.equal(parent.activity?.unknown ?? 0, 0);
        } finally {
          driver.dispose();
        }
      });

      // Verify `CollabAgentToolCall` wait/close with terminal `agents_states`
      // also reconciles disk state when `<subagent_notification>` was absent.
      const normalizerWait = new CodexRolloutNormalizer(
        parentId,
        "2027-01-01T12:06:32.000Z",
      );
      for (const rec of spawnRecords) {
        normalizerWait.feedLine(JSON.stringify(rec));
      }
      normalizerWait.feedLine(
        JSON.stringify({
          timestamp: "2027-01-01T12:06:38.000Z",
          ordinal: 25,
          type: "event_msg",
          payload: {
            type: "item_completed",
            thread_id: parentId,
            turn_id: "turn_v1_2",
            item: {
              type: "CollabAgentToolCall",
              id: "call_v1_wait_01",
              tool: "wait",
              status: "completed",
              sender_thread_id: parentId,
              receiver_thread_ids: [childId],
              receiver_agents: [
                { thread_id: childId, agent_nickname: "Leibniz" },
              ],
              agents_states: {
                [childId]: { errored: "CHILD_FAILED_REASON" },
              },
            },
            started_at_ms: 1798805198000,
            completed_at_ms: 1798805198100,
          },
        }),
      );
      const waitTasks = normalizerWait.getProjectedDiskTasks();
      assert.equal(waitTasks.length, 1);
      assert.equal(waitTasks[0].state, "failed");
      assert.equal(waitTasks[0].resultSummary, "CHILD_FAILED_REASON");
      assert.equal(waitTasks[0].originCallId, spawnCallId);

      // Verify `not_found` maps to `failed` in both normalizer and cold scan.
      const notFoundWaitRecord = {
        timestamp: "2027-01-01T12:06:39.000Z",
        ordinal: 26,
        type: "event_msg",
        payload: {
          type: "item_completed",
          thread_id: parentId,
          turn_id: "turn_v1_3",
          item: {
            type: "CollabAgentToolCall",
            id: "call_v1_wait_not_found",
            tool: "wait",
            status: "completed",
            sender_thread_id: parentId,
            receiver_thread_ids: [childId],
            agents_states: {
              [childId]: "not_found",
            },
          },
          started_at_ms: 1798805199000,
          completed_at_ms: 1798805199050,
        },
      };
      const normalizerNotFound = new CodexRolloutNormalizer(
        parentId,
        "2027-01-01T12:06:32.000Z",
      );
      for (const rec of [...spawnRecords, notFoundWaitRecord]) {
        normalizerNotFound.feedLine(JSON.stringify(rec));
      }
      const notFoundTasks = normalizerNotFound.getProjectedDiskTasks();
      assert.equal(notFoundTasks.length, 1);
      assert.equal(notFoundTasks[0].state, "failed");
      await withTempDir("podium-codex-v1-notfound-", async (codexHome) => {
        await writeCodexRollout(codexHome, parentId, {
          cwd: "/workspace/demo",
          includeTurn: false,
          extraRecords: [...spawnRecords, notFoundWaitRecord] as Record<
            string,
            unknown
          >[],
        });
        const { driver } = makeCodexDriver(codexHome);
        try {
          const sessions = await driver.listSessions();
          const parent = sessions.find((s) => s.nativeId === parentId);
          assert.ok(parent);
          assert.equal(parent.activity?.unknown ?? 0, 0);
        } finally {
          driver.dispose();
        }
      });

      // Verify `send_input` after completion reopens the task, clears stale
      // timing/summary, re-adds the child to cold scan `unknown`, and records
      // fresh timing + summary (or absence of summary) on the subsequent run.
      const sendInputRecord = {
        timestamp: "2027-01-01T12:06:40.000Z",
        ordinal: 30,
        type: "event_msg",
        payload: {
          type: "item_completed",
          thread_id: parentId,
          turn_id: "turn_v1_4",
          item: {
            type: "CollabAgentToolCall",
            id: "call_v1_send_input_01",
            tool: "send_input",
            status: "completed",
            sender_thread_id: parentId,
            receiver_thread_ids: [childId],
            prompt: "Follow up on LICENSE file",
            agents_states: {
              [childId]: "running",
            },
          },
          started_at_ms: 1798805200000,
          completed_at_ms: 1798805200050,
        },
      };
      normalizer.feedLine(JSON.stringify(sendInputRecord));
      const reopenedTasks = normalizer.getProjectedDiskTasks();
      assert.equal(reopenedTasks.length, 1);
      assert.equal(reopenedTasks[0].state, "unknown");
      assert.equal(reopenedTasks[0].endedAt, undefined);
      assert.equal(reopenedTasks[0].durationMs, undefined);
      assert.equal(reopenedTasks[0].resultSummary, undefined);
      assert.equal(reopenedTasks[0].startedAt, "2027-01-01T12:06:40.000Z");

      // Cold listSessions must count the resumed active child as unknown: 1.
      await withTempDir("podium-codex-v1-resumed-", async (codexHome) => {
        await writeCodexRollout(codexHome, parentId, {
          cwd: "/workspace/demo",
          includeTurn: false,
          extraRecords: [
            ...spawnRecords,
            notifRecord,
            sendInputRecord,
          ] as Record<string, unknown>[],
        });
        const { driver } = makeCodexDriver(codexHome);
        try {
          const sessions = await driver.listSessions();
          const parent = sessions.find((s) => s.nativeId === parentId);
          assert.ok(parent);
          assert.equal(parent.activity?.unknown, 1);
        } finally {
          driver.dispose();
        }
      });

      // Second completion without text must NOT inherit the first run's summary
      // and must compute duration relative to the reopened run's start time.
      const secondNotifNoText = {
        timestamp: "2027-01-01T12:06:42.500Z",
        ordinal: 35,
        type: "response_item",
        payload: {
          type: "message",
          id: "msg_v1_subnotif_2",
          role: "user",
          content: [
            {
              type: "input_text",
              text: `<subagent_notification>\n${JSON.stringify({
                agent_path: childId,
                status: { completed: null },
              })}\n</subagent_notification>`,
            },
          ],
        },
      };
      normalizer.feedLine(JSON.stringify(secondNotifNoText));
      const secondDoneTasks = normalizer.getProjectedDiskTasks();
      assert.equal(secondDoneTasks.length, 1);
      assert.equal(secondDoneTasks[0].state, "completed");
      assert.equal(secondDoneTasks[0].resultSummary, undefined);
      assert.equal(secondDoneTasks[0].endedAt, "2027-01-01T12:06:42.500Z");
      assert.equal(secondDoneTasks[0].durationMs, 2_500);

      // A subsequent distinct `<subagent_notification>` without an intervening
      // `CollabAgentToolCall` (e.g. second completion directly on disk) must
      // also drop any prior summary/duration instead of retaining stale values.
      const thirdNotifWithSummary = {
        timestamp: "2027-01-01T12:06:45.000Z",
        ordinal: 36,
        type: "response_item",
        payload: {
          type: "message",
          id: "msg_v1_subnotif_3",
          role: "user",
          content: [
            {
              type: "input_text",
              text: `<subagent_notification>\n${JSON.stringify({
                agent_path: childId,
                status: { completed: "THIRD_SUMMARY" },
              })}\n</subagent_notification>`,
            },
          ],
        },
      };
      const fourthNotifNoSummary = {
        timestamp: "2027-01-01T12:06:47.000Z",
        ordinal: 37,
        type: "response_item",
        payload: {
          type: "message",
          id: "msg_v1_subnotif_4",
          role: "user",
          content: [
            {
              type: "input_text",
              text: `<subagent_notification>\n${JSON.stringify({
                agent_path: childId,
                status: "completed",
              })}\n</subagent_notification>`,
            },
          ],
        },
      };
      normalizer.feedLine(JSON.stringify(thirdNotifWithSummary));
      const thirdDoneTasks = normalizer.getProjectedDiskTasks();
      assert.equal(thirdDoneTasks[0].resultSummary, "THIRD_SUMMARY");
      assert.equal(thirdDoneTasks[0].startedAt, undefined);
      assert.equal(thirdDoneTasks[0].durationMs, undefined);
      normalizer.feedLine(JSON.stringify(fourthNotifNoSummary));
      const fourthDoneTasks = normalizer.getProjectedDiskTasks();
      assert.equal(fourthDoneTasks[0].state, "completed");
      assert.equal(fourthDoneTasks[0].resultSummary, undefined);
      assert.equal(fourthDoneTasks[0].startedAt, undefined);
      assert.equal(fourthDoneTasks[0].durationMs, undefined);
      assert.equal(fourthDoneTasks[0].endedAt, "2027-01-01T12:06:47.000Z");

      // A distinct terminal `CollabAgentToolCall` (e.g. `wait` observing a new
      // failure after an earlier completion without an intervening `send_input`)
      // must also clear stale `startedAt` and `durationMs`.
      const normalizerDistinctWait = new CodexRolloutNormalizer(
        parentId,
        "2027-01-01T12:06:32.000Z",
      );
      for (const rec of [...spawnRecords, notifRecord]) {
        normalizerDistinctWait.feedLine(JSON.stringify(rec));
      }
      normalizerDistinctWait.feedLine(
        JSON.stringify({
          timestamp: "2027-01-01T12:07:10.000Z",
          ordinal: 42,
          type: "event_msg",
          payload: {
            type: "item_completed",
            thread_id: parentId,
            turn_id: "turn_v1_distinct_wait",
            item: {
              type: "CollabAgentToolCall",
              id: "call_v1_wait_distinct_fail",
              tool: "wait",
              status: "completed",
              sender_thread_id: parentId,
              receiver_thread_ids: [childId],
              agents_states: {
                [childId]: { errored: "SECOND_RUN_FAILED" },
              },
            },
            started_at_ms: 1798805230000,
            completed_at_ms: 1798805230050,
          },
        }),
      );
      const distinctWaitTask =
        normalizerDistinctWait.getProjectedDiskTasks()[0];
      assert.equal(distinctWaitTask.state, "failed");
      assert.equal(distinctWaitTask.resultSummary, "SECOND_RUN_FAILED");
      assert.equal(distinctWaitTask.startedAt, undefined);
      assert.equal(distinctWaitTask.durationMs, undefined);

      // Verify `resume_agent` returning an already-loaded child's unchanged
      // terminal status preserves the original timing and summary instead of
      // overwriting `startedAt`/`endedAt` with the resume call's timestamps.
      const normalizerNoopResume = new CodexRolloutNormalizer(
        parentId,
        "2027-01-01T12:06:32.000Z",
      );
      for (const rec of [...spawnRecords, notifRecord]) {
        normalizerNoopResume.feedLine(JSON.stringify(rec));
      }
      const beforeNoopResume = normalizerNoopResume.getProjectedDiskTasks()[0];
      normalizerNoopResume.feedLine(
        JSON.stringify({
          timestamp: "2027-01-01T12:07:00.000Z",
          ordinal: 40,
          type: "event_msg",
          payload: {
            type: "item_completed",
            thread_id: parentId,
            turn_id: "turn_v1_5",
            item: {
              type: "CollabAgentToolCall",
              id: "call_v1_resume_noop",
              tool: "resume_agent",
              status: "completed",
              sender_thread_id: parentId,
              receiver_thread_ids: [childId],
              agents_states: {
                [childId]: { completed: "V1_CHILD_RESULT_OK" },
              },
            },
            started_at_ms: 1798805220000,
            completed_at_ms: 1798805220050,
          },
        }),
      );
      const afterNoopResume = normalizerNoopResume.getProjectedDiskTasks()[0];
      assert.equal(afterNoopResume.state, "completed");
      assert.equal(afterNoopResume.startedAt, beforeNoopResume.startedAt);
      assert.equal(afterNoopResume.endedAt, beforeNoopResume.endedAt);
      assert.equal(afterNoopResume.durationMs, beforeNoopResume.durationMs);
      assert.equal(afterNoopResume.resultSummary, "V1_CHILD_RESULT_OK");

      // Verify `close_agent` reporting pre-shutdown `running` state:
      // 1) Failed close leaves active child unresolved (`unknown`).
      // 2) Successful close cancels active child and removes it from cold scan.
      // 3) Successful close on an already-finished child preserves its outcome.
      const failedCloseRecord = {
        timestamp: "2027-01-01T12:06:34.000Z",
        ordinal: 18,
        type: "event_msg",
        payload: {
          type: "item_completed",
          thread_id: parentId,
          turn_id: "turn_v1_close_fail",
          item: {
            type: "CollabAgentToolCall",
            id: "call_v1_close_failed",
            tool: "close_agent",
            status: "failed",
            sender_thread_id: parentId,
            receiver_thread_ids: [childId],
            agents_states: {
              [childId]: "running",
            },
          },
          started_at_ms: 1798805194000,
          completed_at_ms: 1798805194050,
        },
      };
      const successCloseRunningRecord = {
        timestamp: "2027-01-01T12:06:36.000Z",
        ordinal: 19,
        type: "event_msg",
        payload: {
          type: "item_completed",
          thread_id: parentId,
          turn_id: "turn_v1_close_ok",
          item: {
            type: "CollabAgentToolCall",
            id: "call_v1_close_ok",
            tool: "close_agent",
            status: "completed",
            sender_thread_id: parentId,
            receiver_thread_ids: [childId],
            agents_states: {
              [childId]: "running",
            },
          },
          started_at_ms: 1798805196000,
          completed_at_ms: 1798805196050,
        },
      };
      const normalizerClose = new CodexRolloutNormalizer(
        parentId,
        "2027-01-01T12:06:32.000Z",
      );
      for (const rec of [...spawnRecords, failedCloseRecord]) {
        normalizerClose.feedLine(JSON.stringify(rec));
      }
      assert.equal(normalizerClose.getProjectedDiskTasks()[0].state, "unknown");
      normalizerClose.feedLine(JSON.stringify(successCloseRunningRecord));
      assert.equal(
        normalizerClose.getProjectedDiskTasks()[0].state,
        "cancelled",
      );

      // Cold scan keeps failed close as unknown: 1 and clears successful close.
      await withTempDir("podium-codex-v1-close-", async (codexHome) => {
        await writeCodexRollout(codexHome, parentId, {
          cwd: "/workspace/demo",
          includeTurn: false,
          extraRecords: [...spawnRecords, failedCloseRecord] as Record<
            string,
            unknown
          >[],
        });
        const { driver } = makeCodexDriver(codexHome);
        try {
          const sessions = await driver.listSessions();
          const parent = sessions.find((s) => s.nativeId === parentId);
          assert.ok(parent);
          assert.equal(parent.activity?.unknown, 1);
        } finally {
          driver.dispose();
        }
      });
      await withTempDir("podium-codex-v1-closed-ok-", async (codexHome) => {
        await writeCodexRollout(codexHome, parentId, {
          cwd: "/workspace/demo",
          includeTurn: false,
          extraRecords: [...spawnRecords, successCloseRunningRecord] as Record<
            string,
            unknown
          >[],
        });
        const { driver } = makeCodexDriver(codexHome);
        try {
          const sessions = await driver.listSessions();
          const parent = sessions.find((s) => s.nativeId === parentId);
          assert.ok(parent);
          assert.equal(parent.activity?.unknown ?? 0, 0);
        } finally {
          driver.dispose();
        }
      });

      // Closing an already-completed child whose `agents_states` reports
      // `running` or `shutdown` preserves its completed result and timing.
      normalizerNoopResume.feedLine(JSON.stringify(successCloseRunningRecord));
      const afterCloseCompleted =
        normalizerNoopResume.getProjectedDiskTasks()[0];
      assert.equal(afterCloseCompleted.state, "completed");
      assert.equal(afterCloseCompleted.resultSummary, "V1_CHILD_RESULT_OK");
      assert.equal(afterCloseCompleted.endedAt, beforeNoopResume.endedAt);

      // Trailing `<subagent_notification>` with `shutdown` (string or tagged
      // object form) must preserve cancellation after `close_agent`, preserve
      // failure after `errored`, and map an unfinished child to `cancelled`.
      const shutdownNotifString = {
        timestamp: "2027-01-01T12:06:37.000Z",
        ordinal: 22,
        type: "response_item",
        payload: {
          type: "message",
          id: "msg_v1_shutdown_str",
          role: "user",
          content: [
            {
              type: "input_text",
              text: `<subagent_notification>\n${JSON.stringify({
                agent_path: childId,
                status: "shutdown",
              })}\n</subagent_notification>`,
            },
          ],
        },
      };
      const shutdownNotifObject = {
        timestamp: "2027-01-01T12:06:37.500Z",
        ordinal: 23,
        type: "response_item",
        payload: {
          type: "message",
          id: "msg_v1_shutdown_obj",
          role: "user",
          content: [
            {
              type: "input_text",
              text: `<subagent_notification>\n${JSON.stringify({
                agent_path: childId,
                status: { shutdown: null },
              })}\n</subagent_notification>`,
            },
          ],
        },
      };
      // 1) Active child closed -> cancelled, followed by `shutdown` notification stays cancelled.
      const beforeCloseShutdown = normalizerClose.getProjectedDiskTasks()[0];
      normalizerClose.feedLine(JSON.stringify(shutdownNotifString));
      normalizerClose.feedLine(JSON.stringify(shutdownNotifObject));
      const afterCloseShutdown = normalizerClose.getProjectedDiskTasks()[0];
      assert.equal(afterCloseShutdown.state, "cancelled");
      assert.equal(afterCloseShutdown.endedAt, beforeCloseShutdown.endedAt);

      // 2) Failed child followed by `shutdown` notification stays failed with its error summary.
      normalizerWait.feedLine(JSON.stringify(shutdownNotifString));
      normalizerWait.feedLine(JSON.stringify(shutdownNotifObject));
      const afterFailShutdown = normalizerWait.getProjectedDiskTasks()[0];
      assert.equal(afterFailShutdown.state, "failed");
      assert.equal(afterFailShutdown.resultSummary, "CHILD_FAILED_REASON");

      // 3) Unfinished child receiving only a `shutdown` notification transitions to cancelled.
      const normalizerUnfinishedShutdown = new CodexRolloutNormalizer(
        parentId,
        "2027-01-01T12:06:32.000Z",
      );
      for (const rec of [...spawnRecords, shutdownNotifObject]) {
        normalizerUnfinishedShutdown.feedLine(JSON.stringify(rec));
      }
      assert.equal(
        normalizerUnfinishedShutdown.getProjectedDiskTasks()[0].state,
        "cancelled",
      );
    });

    test("overlays live thread/backgroundTerminals/list, degrades gracefully on -32601, and downgrades on runtime close", async () => {
      await withTempDir("podium-p1-codex-", async (codexHome) => {
        const parentId = CODEX_BACKGROUND_TASK_FIXTURES.parentThreadId;
        await writeCodexRollout(codexHome, parentId, {
          cwd: "/workspace/demo",
          includeTurn: false,
          extraRecords: CODEX_BACKGROUND_TASK_FIXTURES.parentRolloutRecords.map(
            (r) => ({ ...r }) as Record<string, unknown>,
          ),
        });

        let listResponseMode: "live" | "unsupported" = "live";
        let listCalls = 0;
        const { driver, transports } = makeCodexDriver(codexHome, {
          handler: codexRpcRoutes({
            "thread/resume": () => IDLE_THREAD_RESUME,
            "thread/queue/list": () => EMPTY_QUEUE_LIST,
            "turn/start": (_params, transport) => {
              queueMicrotask(() => {
                transport.emitNotification("turn/completed", {
                  threadId: parentId,
                  turn: { id: "turn-live-1", status: "completed" },
                });
              });
              return {
                result: { turn: { id: "turn-live-1", status: "inProgress" } },
              };
            },
            "thread/backgroundTerminals/list": () => {
              listCalls += 1;
              if (listResponseMode === "unsupported") {
                return { error: { code: -32601, message: "Method not found" } };
              }
              return {
                result:
                  CODEX_BACKGROUND_TASK_FIXTURES.backgroundTerminalsListBefore,
              };
            },
          }),
        });

        try {
          const emitted: SessionTaskSnapshot[] = [];
          driver.setOnTaskStateChanged((_id, snap) => emitted.push(snap));

          // Cold disk snapshot before managed runtime exists.
          const cold = await driver.refreshTaskSnapshot(parentId);
          assert.ok(cold);
          assert.equal(cold.counts.backgroundRunning, 0);
          assert.equal(cold.counts.subagentsRunning, 0);
          assert.equal(
            cold.tasks.every(
              (t) => !t.capabilities.stop && !t.capabilities.readOutput,
            ),
            true,
          );
          assert.equal(
            cold.tasks.every(
              (t) =>
                t.capabilities.openTranscript ===
                (t.kind === "subagent" && Boolean(t.childSessionId)),
            ),
            true,
          );

          // Spin up managed runtime via sendMessage so live overlay activates.
          await driver.sendMessage(parentId, { text: "Check background" });
          const liveSnap = await driver.refreshTaskSnapshot(parentId);
          assert.ok(liveSnap);
          assert.equal(liveSnap.counts.backgroundRunning, 2);
          assert.equal(liveSnap.counts.evidence, "runtime");
          const runningShell = liveSnap.tasks.find(
            (t) =>
              t.nativeTaskId === "exec-11111111-1111-4111-8111-111111111111",
          );
          assert.ok(runningShell);
          assert.equal(runningShell.state, "running");
          assert.equal(runningShell.stateEvidence, "runtime");
          assert.equal(runningShell.label, "sleep 90 && echo A");

          // Verify -32601 degrades cleanly without throwing or breaking projection.
          listResponseMode = "unsupported";
          const degraded = await driver.refreshTaskSnapshot(parentId);
          assert.ok(degraded);
          const callsAfterUnsupported = listCalls;
          await driver.refreshTaskSnapshot(parentId);
          assert.equal(
            listCalls,
            callsAfterUnsupported,
            "should stop polling backgroundTerminals/list after -32601",
          );

          // Simulate managed runtime crash/close -> runtime-only tasks must disappear/downgrade.
          transports[0].simulateCrash("closed");
          await waitFor(() => {
            const snap = driver.getCachedTaskSnapshot(parentId);
            return snap?.counts.backgroundRunning === 0;
          });
          const afterClose = driver.getCachedTaskSnapshot(parentId);
          assert.ok(afterClose);
          assert.equal(afterClose.counts.backgroundRunning, 0);
          assert.equal(
            afterClose.tasks.some((t) => t.state === "running"),
            false,
          );
        } finally {
          driver.dispose();
        }
      });
    });

    test("does NOT treat foreground unified_exec CommandExecution as background shell, while projecting yielded and post-turn shells", () => {
      const normalizer = new CodexRolloutNormalizer(
        CODEX_BACKGROUND_TASK_FIXTURES.parentThreadId,
        "2026-12-31T11:13:30.000Z",
      );
      const records: unknown[] = [
        {
          timestamp: "2026-12-31T11:13:30.000Z",
          type: "event_msg",
          payload: { type: "task_started", turn_id: "turn-fg-1" },
        },
        // Foreground exec_command returns exit_code inside the same foreground turn
        // AND Codex still sets process_id + source: "unified_exec_startup".
        {
          timestamp: "2026-12-31T11:13:31.000Z",
          type: "response_item",
          payload: {
            type: "function_call",
            name: "exec_command",
            arguments: JSON.stringify({ cmd: "ls -la" }),
            call_id: "call_fg_ls",
          },
        },
        {
          timestamp: "2026-12-31T11:13:31.200Z",
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call_fg_ls",
            output: JSON.stringify({
              chunk_id: "chunk-1",
              exit_code: 0,
              stdout: "README.md\n",
            }),
          },
        },
        {
          timestamp: "2026-12-31T11:13:31.210Z",
          type: "event_msg",
          payload: {
            type: "item_completed",
            turn_id: "turn-fg-1",
            item: {
              type: "CommandExecution",
              id: "exec-fg-ls-0001",
              command: ["bash", "-lc", "ls -la"],
              process_id: "99901",
              source: "unified_exec_startup",
              status: "completed",
              exit_code: 0,
              duration_ms: 40,
            },
          },
        },
        // Yielded background exec_command completing WITHIN the active foreground turn
        // (before `task_complete`) MUST be projected solely via `yieldedProcessIds`.
        {
          timestamp: "2026-12-31T11:13:31.000Z",
          type: "response_item",
          payload: {
            type: "function_call",
            name: "exec_command",
            arguments: JSON.stringify({ cmd: "sleep 2 && echo in-turn" }),
            call_id: "call_bg_yield_inturn",
          },
        },
        {
          timestamp: "2026-12-31T11:13:31.100Z",
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call_bg_yield_inturn",
            output: JSON.stringify({
              session_id: 45963,
              output: "",
            }),
          },
        },
        {
          timestamp: "2026-12-31T11:13:31.900Z",
          type: "event_msg",
          payload: {
            type: "item_completed",
            turn_id: "turn-fg-1",
            item: {
              type: "CommandExecution",
              id: "exec-bg-yield-inturn-0001",
              command: ["bash", "-lc", "sleep 2 && echo in-turn"],
              process_id: "45963",
              source: "unified_exec_startup",
              status: "completed",
              exit_code: 0,
              duration_ms: 800,
            },
          },
        },
        // Yielded background exec_command completing AFTER `task_complete`.
        {
          timestamp: "2026-12-31T11:13:32.000Z",
          type: "response_item",
          payload: {
            type: "function_call",
            name: "exec_command",
            arguments: JSON.stringify({ cmd: "sleep 30" }),
            call_id: "call_bg_yield",
          },
        },
        {
          timestamp: "2026-12-31T11:13:32.100Z",
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call_bg_yield",
            output: JSON.stringify({
              session_id: 45964,
              output: "",
            }),
          },
        },
        {
          timestamp: "2026-12-31T11:13:33.000Z",
          type: "event_msg",
          payload: { type: "task_complete", turn_id: "turn-fg-1" },
        },
        {
          timestamp: "2026-12-31T11:13:45.000Z",
          type: "event_msg",
          payload: {
            type: "item_completed",
            turn_id: "turn-fg-1",
            item: {
              type: "CommandExecution",
              id: "exec-bg-yield-0002",
              command: ["bash", "-lc", "sleep 30"],
              process_id: "45964",
              source: "unified_exec_startup",
              status: "completed",
              exit_code: 0,
              duration_ms: 12_900,
            },
          },
        },
      ];
      for (const rec of records) {
        normalizer.feedLine(JSON.stringify(rec));
      }
      const diskTasks = normalizer.getProjectedDiskTasks();
      assert.equal(
        diskTasks.some((t) => t.nativeTaskId === "exec-fg-ls-0001"),
        false,
        "foreground exec_command must not be projected as a background shell",
      );
      const inTurnYielded = diskTasks.find(
        (t) => t.nativeTaskId === "exec-bg-yield-inturn-0001",
      );
      assert.ok(
        inTurnYielded,
        "yielded background shell completing BEFORE task_complete must be projected",
      );
      assert.equal(inTurnYielded.state, "completed");
      assert.equal(inTurnYielded.exitCode, 0);
      const yielded = diskTasks.find(
        (t) => t.nativeTaskId === "exec-bg-yield-0002",
      );
      assert.ok(yielded, "yielded background shell must be projected");
      assert.equal(yielded.state, "completed");
      assert.equal(yielded.exitCode, 0);
    });

    test("Codex terminal disk CommandExecution beats stale liveBgTerminals, and child interrupted/failed/resumed turns preserve accurate state and reset startedAt", async () => {
      await withTempDir("podium-p1-codex-child-", async (codexHome) => {
        const parentId = CODEX_BACKGROUND_TASK_FIXTURES.parentThreadId;
        const childId = CODEX_BACKGROUND_TASK_FIXTURES.childThreadId;
        const liveShellId = "exec-11111111-1111-4111-8111-111111111111";
        const rolloutPath = await writeCodexRollout(codexHome, parentId, {
          cwd: "/workspace/demo",
          includeTurn: false,
          extraRecords: [],
        });

        const { driver, transports } = makeCodexDriver(codexHome, {
          handler: codexRpcRoutes({
            "thread/resume": () => IDLE_THREAD_RESUME,
            "thread/queue/list": () => EMPTY_QUEUE_LIST,
            "turn/start": (_params, transport) => {
              queueMicrotask(() => {
                transport.emitNotification("turn/completed", {
                  threadId: parentId,
                  turn: { id: "turn-p1", status: "completed" },
                });
              });
              return {
                result: { turn: { id: "turn-p1", status: "inProgress" } },
              };
            },
            "thread/backgroundTerminals/list": () => ({
              result:
                CODEX_BACKGROUND_TASK_FIXTURES.backgroundTerminalsListBefore,
            }),
          }),
        });

        try {
          await driver.sendMessage(parentId, { text: "Monitor child & shell" });
          const liveTransport = transports[0];
          assert.ok(liveTransport);

          // Live poll records `liveShellId` as running.
          const snap1 = await driver.refreshTaskSnapshot(parentId);
          assert.ok(snap1);
          assert.equal(
            snap1.tasks.find((t) => t.nativeTaskId === liveShellId)?.state,
            "running",
          );

          // Now disk records terminal CommandExecution for `liveShellId` BEFORE next RPC poll.
          // Even though `backgroundTerminals/list` still returns stale data until next poll,
          // disk completion must immediately win over stale `liveBgTerminals` and clear it.
          await fs.appendFile(
            rolloutPath,
            jsonl({
              timestamp: "2026-12-31T11:15:00.000Z",
              type: "event_msg",
              payload: {
                type: "item_completed",
                turn_id: "turn-p1",
                item: {
                  type: "CommandExecution",
                  id: liveShellId,
                  command: ["bash", "-lc", "sleep 90 && echo A"],
                  process_id: "11111",
                  source: "unified_exec_startup",
                  status: "completed",
                  exit_code: 0,
                  duration_ms: 4_200,
                },
              },
            }),
            "utf8",
          );
          await driver.getEvents(parentId);
          const snapAfterDisk = driver.getCachedTaskSnapshot(parentId);
          assert.ok(snapAfterDisk);
          const doneShell = snapAfterDisk.tasks.find(
            (t) => t.nativeTaskId === liveShellId,
          );
          assert.equal(doneShell?.state, "completed");
          assert.equal(doneShell?.exitCode, 0);
          // Reconciling stale `liveBgTerminals` against terminal disk MUST also
          // update `backgroundTasks` tracker so `getSession().activity` matches the snapshot!
          const sessionAfterDisk = await driver.getSession(parentId);
          assert.equal(
            sessionAfterDisk?.activity?.backgroundRunning,
            1,
            "activity.backgroundRunning must decrement immediately when disk completion retires stale live shell",
          );

          // Delayed live `item/completed` with a DIFFERENT `itemId` but reused `processId`
          // (exact fixture `processId: "97497"`) MUST NOT retire the newer running second shell!
          const secondShellId = "exec-22222222-2222-4222-8222-222222222222";
          liveTransport.emitNotification("item/completed", {
            threadId: parentId,
            item: {
              type: "commandExecution",
              id: "exec-older-reused-pid",
              processId: "97497",
            },
          });
          await sleep(25);
          assert.equal(
            driver
              .getCachedTaskSnapshot(parentId)
              ?.tasks.find((t) => t.nativeTaskId === secondShellId)?.state,
            "running",
            "mismatched itemId must not retire newer shell even when processId matches",
          );

          // Matching `itemId` removes the second running shell immediately.
          liveTransport.emitNotification("item/completed", {
            threadId: parentId,
            item: { type: "commandExecution", id: secondShellId },
          });
          await waitFor(() => {
            const s = driver.getCachedTaskSnapshot(parentId);
            return !s?.tasks.some(
              (t) => t.nativeTaskId === secondShellId && t.state === "running",
            );
          });

          // Exercise both child turns from `CODEX_BACKGROUND_TASK_FIXTURES.childTurnNotifications`:
          // Turn 1: started -> interrupted -> trailing `thread/status/changed: idle` MUST stay `cancelled`!
          const [t1Start, t1Interrupted, t2Start, t2Completed] =
            CODEX_BACKGROUND_TASK_FIXTURES.childTurnNotifications;
          liveTransport.emitNotification(t1Start.method, {
            ...t1Start.params,
            parentThreadId: parentId,
          });
          await waitFor(
            () =>
              driver
                .getCachedTaskSnapshot(parentId)
                ?.tasks.find((t) => t.nativeTaskId === childId)?.state ===
              "running",
          );
          const startedAt1 = driver
            .getCachedTaskSnapshot(parentId)
            ?.tasks.find((t) => t.nativeTaskId === childId)?.startedAt;

          liveTransport.emitNotification(t1Interrupted.method, {
            ...t1Interrupted.params,
            parentThreadId: parentId,
          });
          liveTransport.emitNotification("thread/status/changed", {
            threadId: childId,
            parentThreadId: parentId,
            status: { type: "idle" },
          });
          await waitFor(
            () =>
              driver
                .getCachedTaskSnapshot(parentId)
                ?.tasks.find((t) => t.nativeTaskId === childId)?.state ===
              "cancelled",
          );

          // Failure followed by `thread/status/changed: idle` MUST stay `failed`!
          liveTransport.emitNotification("turn/completed", {
            threadId: childId,
            parentThreadId: parentId,
            turn: {
              id: "turn-child-fail",
              status: "failed",
              completedAt: 1798715625,
            },
          });
          liveTransport.emitNotification("thread/status/changed", {
            threadId: childId,
            parentThreadId: parentId,
            status: { type: "idle" },
          });
          await waitFor(
            () =>
              driver
                .getCachedTaskSnapshot(parentId)
                ?.tasks.find((t) => t.nativeTaskId === childId)?.state ===
              "failed",
          );

          // Resumed Turn 2 resets `startedAt` and clears stale terminal fields, then completes.
          liveTransport.emitNotification(t2Start.method, {
            ...t2Start.params,
            parentThreadId: parentId,
          });
          await waitFor(() => {
            const c = driver
              .getCachedTaskSnapshot(parentId)
              ?.tasks.find((t) => t.nativeTaskId === childId);
            return c?.state === "running" && c.endedAt === undefined;
          });
          const startedAt2 = driver
            .getCachedTaskSnapshot(parentId)
            ?.tasks.find((t) => t.nativeTaskId === childId)?.startedAt;
          assert.notEqual(
            startedAt2,
            startedAt1,
            "resumed child turn must refresh startedAt instead of inflating elapsed time",
          );

          liveTransport.emitNotification(t2Completed.method, {
            ...t2Completed.params,
            parentThreadId: parentId,
          });
          await waitFor(
            () =>
              driver
                .getCachedTaskSnapshot(parentId)
                ?.tasks.find((t) => t.nativeTaskId === childId)?.state ===
              "completed",
          );
        } finally {
          driver.dispose();
        }
      });
    });

    test("Codex live shell completion restarts full idle window, ignores in-flight poll resurrection, and preserves child resultSummary under IPC receipt latency", async () => {
      await withTempDir("podium-p1-codex-r2-", async (codexHome) => {
        const parentId = CODEX_BACKGROUND_TASK_FIXTURES.parentThreadId;
        const childId = CODEX_BACKGROUND_TASK_FIXTURES.childThreadId;
        const shellId = "exec-11111111-1111-4111-8111-111111111111";
        const rolloutPath = await writeCodexRollout(codexHome, parentId, {
          cwd: "/workspace/demo",
          includeTurn: false,
          extraRecords: [],
        });

        let holdNextPoll = false;
        let pollDeferred:
          { resolve: (val: { result: unknown }) => void } | undefined;
        let returnEmptyAfterRelease = false;
        let fakeNowMs = Date.parse("2026-12-31T11:13:50.000Z");

        const { driver, transports } = makeCodexDriver(codexHome, {
          managedIdleTimeoutMs: 140,
          now: () => fakeNowMs,
          handler: codexRpcRoutes({
            "thread/resume": () => IDLE_THREAD_RESUME,
            "thread/queue/list": () => EMPTY_QUEUE_LIST,
            "turn/start": (_params, transport) => {
              queueMicrotask(() => {
                transport.emitNotification("turn/completed", {
                  threadId: parentId,
                  turn: { id: "turn-p1", status: "completed" },
                });
              });
              return {
                result: { turn: { id: "turn-p1", status: "inProgress" } },
              };
            },
            "thread/backgroundTerminals/list": () => {
              if (holdNextPoll) {
                holdNextPoll = false;
                // Hold this poll open so live `item/completed` fires while the RPC is in flight!
                return new Promise<{ result: unknown }>((resolve) => {
                  pollDeferred = { resolve };
                });
              }
              if (returnEmptyAfterRelease) {
                return { result: { data: [] } };
              }
              return {
                result: {
                  data: [
                    CODEX_BACKGROUND_TASK_FIXTURES.backgroundTerminalsListBefore
                      .data[0],
                  ],
                },
              };
            },
          }),
        });

        try {
          await driver.sendMessage(parentId, { text: "Idle & poll race" });
          const transport = transports[0];
          assert.ok(transport);

          // Initial poll confirms `shellId` is running.
          const snap1 = await driver.refreshTaskSnapshot(parentId);
          assert.equal(
            snap1?.tasks.find((t) => t.nativeTaskId === shellId)?.state,
            "running",
          );

          // Start a second poll that blocks mid-flight; emit live `item/completed` BEFORE it resolves.
          holdNextPoll = true;
          const inFlightPoll = driver.refreshTaskSnapshot(parentId);
          await waitFor(() => pollDeferred !== undefined);
          // Wait ~100ms into the 140ms idle window so completing the last shell MUST restart the full 140ms timer!
          await sleep(100);
          returnEmptyAfterRelease = true;
          transport.emitNotification("item/completed", {
            threadId: parentId,
            item: { type: "commandExecution", id: shellId },
          });
          // Now resolve the stale in-flight poll that still listed `shellId`.
          pollDeferred!.resolve({
            result: {
              data: [
                CODEX_BACKGROUND_TASK_FIXTURES.backgroundTerminalsListBefore
                  .data[0],
              ],
            },
          });
          const snapAfterInFlight = await inFlightPoll;
          assert.equal(
            snapAfterInFlight?.tasks.some(
              (t) => t.nativeTaskId === shellId && t.state === "running",
            ),
            false,
            "in-flight backgroundTerminals/list response must not resurrect a shell completed during the RPC",
          );
          assert.equal(snapAfterInFlight?.counts.backgroundRunning, 0);

          // Because live `item/completed` restarted the full 140ms idle window (`becameEmpty`),
          // the managed runtime must STILL be open 75ms later (well past the original 140ms tick!).
          await sleep(75);
          assert.equal(
            transport.closed,
            false,
            "completing the last background shell via live item/completed must restart the full idle window",
          );

          // Verify child `SubAgentActivity` live completion whose receipt `now()` is slightly later
          // than disk `completed_at_ms` preserves disk `agent_message` `resultSummary`, while a
          // confirmed newer invocation (`startedAt > prior endedAt`) invalidates the old summary.
          const run1StartMs = Date.parse("2026-12-31T11:13:55.000Z");
          const run1DiskEndIso = "2026-12-31T11:14:00.000Z";
          fakeNowMs = run1StartMs;
          transport.emitNotification("turn/started", {
            threadId: childId,
            parentThreadId: parentId,
            turn: { id: "turn-c1", status: "inProgress" },
          });
          // Disk records the real Codex `SubAgentActivity` (started + completed) and
          // `response_item.agent_message` at 11:14:00.000Z.
          const run1DiskEndMs = Date.parse(run1DiskEndIso);
          await fs.appendFile(
            rolloutPath,
            jsonl(
              {
                timestamp: "2026-12-31T11:13:55.000Z",
                type: "event_msg",
                payload: {
                  type: "item_completed",
                  thread_id: parentId,
                  turn_id: "turn-p1",
                  item: {
                    type: "SubAgentActivity",
                    id: "call_spawn_c1",
                    kind: "started",
                    agent_thread_id: childId,
                    agent_path: "/root/worker",
                  },
                  started_at_ms: run1StartMs,
                  completed_at_ms: run1StartMs,
                },
              },
              {
                timestamp: run1DiskEndIso,
                type: "event_msg",
                payload: {
                  type: "item_completed",
                  thread_id: parentId,
                  turn_id: "turn-p1",
                  item: {
                    type: "SubAgentActivity",
                    id: "subagent-completed-c1",
                    kind: "completed",
                    agent_thread_id: childId,
                    agent_path: "/root/worker",
                  },
                  started_at_ms: run1DiskEndMs,
                  completed_at_ms: run1DiskEndMs,
                },
              },
              {
                timestamp: run1DiskEndIso,
                type: "response_item",
                payload: {
                  type: "agent_message",
                  id: "amsg_c1",
                  author: "/root/worker",
                  recipient: "/root",
                  content: [
                    {
                      type: "input_text",
                      text: "Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/worker\nPayload:\nFound 3 matching files",
                    },
                  ],
                },
              },
            ),
            "utf8",
          );
          // Live `SubAgentActivity` completion arrives 50ms AFTER disk timestamp (normal IPC latency).
          fakeNowMs = Date.parse(run1DiskEndIso) + 50;
          transport.emitNotification("item/completed", {
            threadId: parentId,
            item: {
              type: "SubAgentActivity",
              agentThreadId: childId,
              kind: "completed",
            },
          });
          await driver.getEvents(parentId);
          const snapSameRun = driver.getCachedTaskSnapshot(parentId);
          const childSameRun = snapSameRun?.tasks.find(
            (t) => t.nativeTaskId === childId,
          );
          assert.equal(childSameRun?.state, "completed");
          assert.equal(
            childSameRun?.resultSummary,
            "Found 3 matching files",
            "live completion receipt latency must not drop disk agent_message resultSummary for the same run",
          );

          // Now a confirmed NEW invocation starts strictly AFTER run1's disk endedAt and completes
          // before disk writes the new resultSummary -> stale Run 1 summary MUST be cleared!
          fakeNowMs = Date.parse(run1DiskEndIso) + 5_000;
          transport.emitNotification("turn/started", {
            threadId: childId,
            parentThreadId: parentId,
            turn: { id: "turn-c2", status: "inProgress" },
          });
          fakeNowMs = Date.parse(run1DiskEndIso) + 8_000;
          transport.emitNotification("turn/completed", {
            threadId: childId,
            parentThreadId: parentId,
            turn: {
              id: "turn-c2",
              status: "completed",
              completedAt: Math.floor(fakeNowMs / 1000),
            },
          });
          await waitFor(() => {
            const c = driver
              .getCachedTaskSnapshot(parentId)
              ?.tasks.find((t) => t.nativeTaskId === childId);
            return c?.state === "completed" && c.resultSummary === undefined;
          });

          // Disk records a distinct terminal `SubAgentActivity` (`failed`) for the resumed child
          // turn WITHOUT a preceding `started` line on disk (and with identical started_at_ms ===
          // completed_at_ms as in real Codex completion records) -> must clear Run 1's summary AND
          // omit bogus 0ms / prior-run duration!
          const run2DiskEndMs = Date.parse(run1DiskEndIso) + 9_000;
          const run2DiskEndIso = new Date(run2DiskEndMs).toISOString();
          await fs.appendFile(
            rolloutPath,
            jsonl({
              timestamp: run2DiskEndIso,
              type: "event_msg",
              payload: {
                type: "item_completed",
                thread_id: parentId,
                turn_id: "turn-p2",
                item: {
                  type: "SubAgentActivity",
                  id: "subagent-failed-c2",
                  kind: "failed",
                  agent_thread_id: childId,
                  agent_path: "/root/worker",
                },
                started_at_ms: run2DiskEndMs,
                completed_at_ms: run2DiskEndMs,
              },
            }),
            "utf8",
          );
          const snapAfterRun2Disk = await driver.refreshTaskSnapshot(parentId);
          const childAfterRun2Disk = snapAfterRun2Disk?.tasks.find(
            (t) => t.nativeTaskId === childId,
          );
          assert.equal(childAfterRun2Disk?.state, "failed");
          assert.equal(
            childAfterRun2Disk?.resultSummary,
            undefined,
            "distinct terminal SubAgentActivity without a disk started line must clear prior run's resultSummary",
          );
          assert.equal(
            childAfterRun2Disk?.durationMs,
            undefined,
            "distinct terminal SubAgentActivity with started_at_ms === completed_at_ms must not report bogus 0ms duration",
          );
        } finally {
          driver.dispose();
        }
      });
    });
  });

  suite("Claude Code task projection", () => {
    test("projects disk background Bash/Agent toolUseResult, task refs, and <task-notification> completions", () => {
      const normalizer = new ClaudeTranscriptNormalizer(
        CLAUDE_BACKGROUND_TASK_FIXTURES.sessionId,
        "2026-12-31T11:13:29.000Z",
      );
      const allRecords: unknown[] = [
        {
          type: "assistant",
          uuid: "asst-launch",
          timestamp: "2026-12-31T11:13:29.000Z",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "toolu_01DemoBashDone000000001",
                name: "Bash",
                input: {
                  command: "sleep 6 && touch done.txt",
                  description: "Sleep briefly, then write done marker file",
                  run_in_background: true,
                },
              },
              {
                type: "tool_use",
                id: "toolu_01DemoAgentDone00000001",
                name: "Agent",
                input: {
                  description: "List workspace directory",
                  prompt: "List /workspace/demo",
                  run_in_background: true,
                },
              },
            ],
          },
        },
        ...CLAUDE_BACKGROUND_TASK_FIXTURES.parentDiskJsonlRecords,
      ];
      const events = allRecords.flatMap((rec) =>
        normalizer.feedLine(JSON.stringify(rec)),
      );

      const bashResult = events.find(
        (e): e is Extract<UnifiedEvent, { type: "tool_result" }> =>
          e.type === "tool_result" &&
          e.callId === "toolu_01DemoBashDone000000001",
      );
      assert.equal(bashResult?.backgrounded, true);
      assert.deepEqual(bashResult?.task, {
        taskId: "shell-b5ijwduy9",
        kind: "shell",
      });

      const agentResult = events.find(
        (e): e is Extract<UnifiedEvent, { type: "tool_result" }> =>
          e.type === "tool_result" &&
          e.callId === "toolu_01DemoAgentDone00000001",
      );
      assert.equal(agentResult?.backgrounded, true);
      assert.deepEqual(agentResult?.task, {
        taskId: "sub-a396abf9aa182fd72",
        kind: "subagent",
        openTranscript: true,
      });

      const diskTasks = normalizer.getProjectedDiskTasks();
      const bashTask = diskTasks.find((t) => t.id === "shell-b5ijwduy9");
      assert.ok(bashTask);
      assert.equal(bashTask.state, "completed");
      assert.equal(bashTask.exitCode, 0);
      assert.equal(bashTask.originCallId, "toolu_01DemoBashDone000000001");

      // Agent launched without a completion notification stays `unknown` on disk.
      const subTask = diskTasks.find((t) => t.id === "sub-a396abf9aa182fd72");
      assert.ok(subTask);
      assert.equal(subTask.state, "unknown");
      assert.equal(subTask.originCallId, "toolu_01DemoAgentDone00000001");
    });

    test("enriches labels from .meta.json while ignoring meta.finished, overlays live frames, and downgrades on close", async () => {
      await withTempDir("podium-p1-claude-", async (tmpDir) => {
        const claudeHome = path.join(tmpDir, "claude");
        const workspaceDir = path.join(tmpDir, "workspace-demo");
        await fs.mkdir(workspaceDir, { recursive: true });
        const sid = CLAUDE_BACKGROUND_TASK_FIXTURES.sessionId;
        const sessionFile = await writeClaudeSession(claudeHome, sid, {
          cwd: workspaceDir,
          title: "Start background work",
        });
        const projDir = path.dirname(sessionFile);
        await fs.appendFile(
          sessionFile,
          jsonl(...CLAUDE_BACKGROUND_TASK_FIXTURES.parentDiskJsonlRecords),
          "utf8",
        );

        // Write `.meta.json` with `finished: true` — driver must read metadata ONLY
        // and MUST NOT treat `finished: true` as completion proof.
        const subagentsDir = path.join(projDir, sid, "subagents");
        await fs.mkdir(subagentsDir, { recursive: true });
        await fs.writeFile(
          path.join(subagentsDir, "agent-a396abf9aa182fd72.meta.json"),
          JSON.stringify(CLAUDE_BACKGROUND_TASK_FIXTURES.subagentMeta),
          "utf8",
        );

        const { driver, transports } = makeClaudeDriver(claudeHome, {
          createTransport: () => new ScriptedClaudeTransport(),
        });

        try {
          const cold = await driver.refreshTaskSnapshot(sid);
          assert.ok(cold);
          const coldSub = cold.tasks.find(
            (t) => t.id === "sub-a396abf9aa182fd72",
          );
          assert.ok(coldSub, "expected disk subagent task");
          assert.equal(
            coldSub.state,
            "unknown",
            "meta.finished must NOT turn an uncompleted disk subagent into completed",
          );
          assert.equal(coldSub.label, "List workspace directory");
          assert.ok(coldSub.detail?.includes("claude-haiku-5-5"));

          // Start managed runtime and emit live `task_started` + `task_progress`.
          await driver.sendMessage(sid, { text: "Check live tasks" });
          const liveTransport = transports[0];
          assert.ok(liveTransport);
          liveTransport.emit({
            type: "system",
            subtype: "task_started",
            task_id: "b_live_001",
            tool_use_id: "toolu_live_bash",
            task_type: "local_bash",
            description: "Run live dev server",
            timestamp: "2026-12-31T11:14:00.000Z",
          });
          liveTransport.emit({
            type: "system",
            subtype: "task_progress",
            task_id: "b_live_001",
            last_tool_name: "Bash",
            summary: "Listening on :5173",
            usage: { tool_uses: 3, total_tokens: 1500 },
          });

          await waitFor(() => {
            const snap = driver.getCachedTaskSnapshot(sid);
            return snap?.counts.backgroundRunning === 1;
          });
          const liveSnap = driver.getCachedTaskSnapshot(sid);
          assert.ok(liveSnap);
          const liveBash = liveSnap.tasks.find(
            (t) => t.id === "shell-b_live_001",
          );
          assert.ok(liveBash);
          assert.equal(liveBash.state, "running");
          assert.equal(liveBash.stateEvidence, "runtime");
          assert.deepEqual(liveBash.usage, { toolCalls: 3, tokens: 1500 });

          // Close runtime -> running live task must no longer claim runtime running.
          liveTransport.simulateCrash("exited");
          await waitFor(() => {
            const snap = driver.getCachedTaskSnapshot(sid);
            return snap?.counts.backgroundRunning === 0;
          });
          const afterClose = driver.getCachedTaskSnapshot(sid);
          assert.ok(afterClose);
          assert.equal(afterClose.counts.backgroundRunning, 0);
          assert.equal(
            afterClose.tasks.some((t) => t.state === "running"),
            false,
          );
        } finally {
          driver.dispose();
        }
      });
    });

    test("Claude preserves timer-* identity for CronCreate, resets terminal fields on relaunched agentId, skips foreground task_notification, and rejects symlinked subagents dir", async () => {
      const normalizer = new ClaudeTranscriptNormalizer(
        "claude-r1-regressions",
        "2026-12-31T12:00:00.000Z",
      );
      const recordsBeforeRelaunch: unknown[] = [
        // 1. CronCreate creates `timer-cron42`; a completion notification whose summary
        //    mentions "agent" MUST still reconcile onto `timer-cron42` (no stray `sub-cron42`/`shell-cron42`)
        //    and emit canonical `taskId: "timer-cron42"` on `agent_notice`.
        {
          type: "assistant",
          uuid: "a-cron",
          timestamp: "2026-12-31T12:00:01.000Z",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "call_cron_1",
                name: "CronCreate",
                input: { prompt: "Ping build", cron: "*/5 * * * *" },
              },
            ],
          },
        },
        {
          type: "user",
          uuid: "u-cron",
          timestamp: "2026-12-31T12:00:01.500Z",
          toolUseResult: { id: "cron42", status: "scheduled" },
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "call_cron_1",
                content: "Scheduled cron42",
              },
            ],
          },
        },
        {
          type: "user",
          uuid: "u-cron-done",
          timestamp: "2026-12-31T12:05:00.000Z",
          message: {
            role: "user",
            content:
              "<task-notification><task-id>cron42</task-id><status>completed</status><summary>Scheduled agent check finished</summary></task-notification>",
          },
        },
        // 2. Non-`a*` Agent `reused99` completes on call_sub_1; known launch identity must
        //    classify run 1's completion onto `sub-reused99` (NOT `shell-reused99`)!
        {
          type: "assistant",
          uuid: "a-sub-1",
          timestamp: "2026-12-31T12:06:00.000Z",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "call_sub_1",
                name: "Agent",
                input: { description: "First pass", run_in_background: true },
              },
            ],
          },
        },
        {
          type: "user",
          uuid: "u-sub-1",
          timestamp: "2026-12-31T12:06:01.000Z",
          toolUseResult: { status: "async_launched", agentId: "reused99" },
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "call_sub_1",
                content: "launched",
              },
            ],
          },
        },
        {
          type: "user",
          uuid: "u-sub-1-done",
          timestamp: "2026-12-31T12:06:10.000Z",
          message: {
            role: "user",
            content:
              "<task-notification><task-id>reused99</task-id><status>completed</status><result>Run 1 ok</result></task-notification>",
          },
        },
      ];
      const beforeEvents = recordsBeforeRelaunch.flatMap((r) =>
        normalizer.feedLine(JSON.stringify(r)),
      );
      const cronNotice = beforeEvents.find(
        (e) => e.type === "agent_notice" && e.id === "u-cron-done",
      );
      assert.equal(cronNotice?.type, "agent_notice");
      if (cronNotice?.type === "agent_notice") {
        assert.equal(cronNotice.taskId, "timer-cron42");
        assert.equal(cronNotice.origin, "background_task");
      }
      const run1Notice = beforeEvents.find(
        (e) => e.type === "agent_notice" && e.id === "u-sub-1-done",
      );
      assert.equal(run1Notice?.type, "agent_notice");
      if (run1Notice?.type === "agent_notice") {
        assert.equal(run1Notice.taskId, "sub-reused99");
        assert.equal(run1Notice.origin, "subagent");
      }
      // Assert Run 1 ACTUALLY reached terminal state on `sub-reused99` before relaunching!
      const beforeRelaunchTasks = normalizer.getProjectedDiskTasks();
      const run1Sub = beforeRelaunchTasks.find((t) => t.id === "sub-reused99");
      assert.ok(run1Sub, "expected sub-reused99 after run 1");
      assert.equal(run1Sub.state, "completed");
      assert.equal(run1Sub.resultSummary, "Run 1 ok");
      assert.ok(run1Sub.endedAt);
      assert.equal(
        beforeRelaunchTasks.some((t) => t.id === "shell-reused99"),
        false,
        "non-a* known subagent completion must not create a stray shell-reused99",
      );

      // Now relaunch `reused99` on call_sub_2 -> must reset terminal fields!
      const relaunchRecords: unknown[] = [
        {
          type: "assistant",
          uuid: "a-sub-2",
          timestamp: "2026-12-31T12:07:00.000Z",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "call_sub_2",
                name: "Agent",
                input: { description: "Second pass", run_in_background: true },
              },
            ],
          },
        },
        {
          type: "user",
          uuid: "u-sub-2",
          timestamp: "2026-12-31T12:07:01.000Z",
          toolUseResult: { status: "async_launched", agentId: "reused99" },
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "call_sub_2",
                content: "launched again",
              },
            ],
          },
        },
      ];
      for (const r of relaunchRecords) {
        normalizer.feedLine(JSON.stringify(r));
      }
      const diskTasks = normalizer.getProjectedDiskTasks();
      const timer = diskTasks.find((t) => t.id === "timer-cron42");
      assert.ok(timer, "expected timer-cron42");
      assert.equal(timer.kind, "timer");
      assert.equal(timer.state, "completed");
      assert.equal(
        diskTasks.some((t) => t.id === "shell-cron42" || t.id === "sub-cron42"),
        false,
        "must not split CronCreate timer into a stray shell-cron42 or sub-cron42",
      );
      const relaunched = diskTasks.find((t) => t.id === "sub-reused99");
      assert.ok(relaunched);
      assert.equal(relaunched.originCallId, "call_sub_2");
      assert.equal(relaunched.state, "unknown");
      assert.equal(relaunched.endedAt, undefined);
      assert.equal(relaunched.resultSummary, undefined);

      // Delayed disk `<task-notification>` for superseded `call_sub_1` MUST NOT
      // overwrite Run 2 (`call_sub_2`)!
      normalizer.feedLine(
        JSON.stringify({
          type: "user",
          uuid: "u-sub-1-delayed",
          timestamp: "2026-12-31T12:07:05.000Z",
          message: {
            role: "user",
            content:
              "<task-notification><task-id>reused99</task-id><tool-use-id>call_sub_1</tool-use-id><status>failed</status><result>Stale run 1 failure</result></task-notification>",
          },
        }),
      );
      const afterDelayedRun1Disk = normalizer
        .getProjectedDiskTasks()
        .find((t) => t.id === "sub-reused99");
      assert.equal(
        afterDelayedRun1Disk?.state,
        "unknown",
        "delayed disk <task-notification> for superseded call_sub_1 must not mark Run 2 failed",
      );
      assert.equal(afterDelayedRun1Disk?.originCallId, "call_sub_2");
      assert.equal(afterDelayedRun1Disk?.resultSummary, undefined);

      // Completion-before-launch on disk for a brand-new invocation (`call_sub_3`)
      // must preserve its terminal outcome when its launch `tool_result` arrives later.
      normalizer.feedLine(
        JSON.stringify({
          type: "user",
          uuid: "u-sub-2-done",
          timestamp: "2026-12-31T12:07:10.000Z",
          message: {
            role: "user",
            content:
              "<task-notification><task-id>reused99</task-id><tool-use-id>call_sub_2</tool-use-id><status>completed</status><result>Run 2 ok</result></task-notification>",
          },
        }),
      );
      normalizer.feedLine(
        JSON.stringify({
          type: "assistant",
          uuid: "a-sub-3",
          timestamp: "2026-12-31T12:08:00.000Z",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "call_sub_3",
                name: "Agent",
                input: { description: "Third pass", run_in_background: true },
              },
            ],
          },
        }),
      );
      normalizer.feedLine(
        JSON.stringify({
          type: "user",
          uuid: "u-sub-3-done-early",
          timestamp: "2026-12-31T12:08:05.000Z",
          message: {
            role: "user",
            content:
              "<task-notification><task-id>reused99</task-id><tool-use-id>call_sub_3</tool-use-id><status>completed</status><result>Run 3 early result</result></task-notification>",
          },
        }),
      );
      normalizer.feedLine(
        JSON.stringify({
          type: "user",
          uuid: "u-sub-3-launch-late",
          timestamp: "2026-12-31T12:08:06.000Z",
          toolUseResult: { status: "async_launched", agentId: "reused99" },
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "call_sub_3",
                content: "launched run 3",
              },
            ],
          },
        }),
      );
      const afterEarlyRun3 = normalizer
        .getProjectedDiskTasks()
        .find((t) => t.id === "sub-reused99");
      assert.equal(afterEarlyRun3?.originCallId, "call_sub_3");
      assert.equal(afterEarlyRun3?.state, "completed");
      assert.equal(afterEarlyRun3?.label, "Third pass");
      assert.equal(afterEarlyRun3?.resultSummary, "Run 3 early result");
      assert.equal(afterEarlyRun3?.durationMs, 5_000);
      assert.equal(
        afterEarlyRun3?.endedAtProducerMs,
        Date.parse("2026-12-31T12:08:05.000Z"),
        "delayed launch toolUseResult must preserve endedAtProducerMs on terminal task",
      );

      // A later non-terminal (`running`) notice on an already-terminal task must
      // preserve the original completion timestamps (`endedAt`, `endedAtProducerMs`,
      // `durationMs`) rather than overwriting them with the later notice's timestamp.
      normalizer.feedLine(
        JSON.stringify({
          type: "user",
          uuid: "u-sub-3-late-running",
          timestamp: "2026-12-31T12:09:30.000Z",
          message: {
            role: "user",
            content:
              "<task-notification><task-id>reused99</task-id><status>running</status><summary>Late progress notice</summary></task-notification>",
          },
        }),
      );
      const afterLateRunningNotice = normalizer
        .getProjectedDiskTasks()
        .find((t) => t.id === "sub-reused99");
      assert.equal(afterLateRunningNotice?.state, "completed");
      assert.equal(
        afterLateRunningNotice?.endedAt,
        "2026-12-31T12:08:05.000Z",
        "non-terminal notice must not overwrite endedAt of an already-completed task",
      );
      assert.equal(
        afterLateRunningNotice?.endedAtProducerMs,
        Date.parse("2026-12-31T12:08:05.000Z"),
        "non-terminal notice must not overwrite endedAtProducerMs of an already-completed task",
      );
      assert.equal(
        afterLateRunningNotice?.durationMs,
        5_000,
        "non-terminal notice must not overwrite durationMs of an already-completed task",
      );

      // Delayed shell launch toolUseResult after early terminal notice must also
      // preserve endedAtProducerMs (and clear it on relaunch).
      normalizer.feedLine(
        JSON.stringify({
          type: "assistant",
          uuid: "a-sh-early",
          timestamp: "2026-12-31T12:10:00.000Z",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "call_sh_early_1",
                name: "Bash",
                input: { command: "echo hi", run_in_background: true },
              },
            ],
          },
        }),
      );
      normalizer.feedLine(
        JSON.stringify({
          type: "user",
          uuid: "u-sh-early-done",
          timestamp: "2026-12-31T12:10:04.000Z",
          message: {
            role: "user",
            content:
              "<task-notification><task-id>bsh_early</task-id><tool-use-id>call_sh_early_1</tool-use-id><status>completed</status><summary>echo done</summary></task-notification>",
          },
        }),
      );
      normalizer.feedLine(
        JSON.stringify({
          type: "user",
          uuid: "u-sh-early-launch-late",
          timestamp: "2026-12-31T12:10:05.000Z",
          toolUseResult: { backgroundTaskId: "bsh_early" },
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "call_sh_early_1",
                content: "launched",
              },
            ],
          },
        }),
      );
      const afterEarlyShell = normalizer
        .getProjectedDiskTasks()
        .find((t) => t.id === "shell-bsh_early");
      assert.equal(afterEarlyShell?.state, "completed");
      assert.equal(
        afterEarlyShell?.endedAtProducerMs,
        Date.parse("2026-12-31T12:10:04.000Z"),
        "delayed shell launch must preserve endedAtProducerMs",
      );
      normalizer.feedLine(
        JSON.stringify({
          type: "user",
          uuid: "u-sh-early-relaunch",
          timestamp: "2026-12-31T12:11:00.000Z",
          toolUseResult: { backgroundTaskId: "bsh_early" },
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "call_sh_early_2",
                content: "relaunched",
              },
            ],
          },
        }),
      );
      const afterShellRelaunch = normalizer
        .getProjectedDiskTasks()
        .find((t) => t.id === "shell-bsh_early");
      assert.equal(afterShellRelaunch?.state, "unknown");
      assert.equal(
        afterShellRelaunch?.endedAtProducerMs,
        undefined,
        "relaunch must clear endedAtProducerMs",
      );

      // 3. Positive + negative subagent metadata guard (fallback-only "Subagent" label):
      //    (a) works from a normal directory EVEN when `~/.claude` itself is a symlink,
      //    (b) rejects a symlinked `subagents/` pointing outside the projects root,
      //    (c) live `user` tool_use_result relaunch clears terminal fields & does not leak disk metrics.
      await withTempDir("podium-p1-claude-sec-", async (tmpDir) => {
        const realClaudeHome = path.join(tmpDir, "real-claude");
        const linkedClaudeHome = path.join(tmpDir, "linked-claude");
        const outsideDir = path.join(tmpDir, "outside-secret");
        const workspaceDir = path.join(tmpDir, "ws");
        await fs.mkdir(realClaudeHome, { recursive: true });
        await fs.mkdir(outsideDir, { recursive: true });
        await fs.mkdir(workspaceDir, { recursive: true });
        await fs.symlink(realClaudeHome, linkedClaudeHome);

        const fallbackAgentId = "a0000000000000011";
        const makeFallbackRecords = (sessionId: string) => [
          {
            type: "assistant",
            uuid: "a-fb",
            timestamp: "2026-12-31T12:10:00.000Z",
            sessionId,
            message: {
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: "call_fb_1",
                  name: "Agent",
                  input: { run_in_background: true },
                },
              ],
            },
          },
          {
            type: "user",
            uuid: "u-fb",
            timestamp: "2026-12-31T12:10:01.000Z",
            sessionId,
            toolUseResult: {
              status: "async_launched",
              agentId: fallbackAgentId,
            },
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "call_fb_1",
                  content: "launched",
                },
              ],
            },
          },
          {
            type: "user",
            uuid: "u-fb-done",
            timestamp: "2026-12-31T12:10:15.000Z",
            sessionId,
            message: {
              role: "user",
              content: `<task-notification><task-id>${fallbackAgentId}</task-id><status>completed</status><result>Disk run 1 summary</result></task-notification>`,
            },
          },
        ];

        // (a) Real `subagents/` under a symlinked `~/.claude` home MUST enrich the fallback "Subagent" label!
        const okSid = "aaaaaaaa-1111-4111-8111-111111111111";
        const okFile = await writeClaudeSession(realClaudeHome, okSid, {
          cwd: workspaceDir,
          title: "Symlinked home ok",
        });
        await fs.appendFile(
          okFile,
          jsonl(...makeFallbackRecords(okSid)),
          "utf8",
        );
        const okSubDir = path.join(path.dirname(okFile), okSid, "subagents");
        await fs.mkdir(okSubDir, { recursive: true });
        await fs.writeFile(
          path.join(okSubDir, `agent-${fallbackAgentId}.meta.json`),
          JSON.stringify({
            description: "Enriched From Meta",
            model: "claude-sonnet-4",
          }),
          "utf8",
        );

        // (b) Symlinked `subagents/` pointing outside MUST be rejected (label stays fallback "Subagent").
        const badSid = "bbbbbbbb-2222-4222-8222-222222222222";
        const badFile = await writeClaudeSession(realClaudeHome, badSid, {
          cwd: workspaceDir,
          title: "Symlinked subagents rejected",
        });
        await fs.appendFile(
          badFile,
          jsonl(...makeFallbackRecords(badSid)),
          "utf8",
        );
        await fs.writeFile(
          path.join(outsideDir, `agent-${fallbackAgentId}.meta.json`),
          JSON.stringify({ description: "SECRET_SHOULD_NOT_BE_READ" }),
          "utf8",
        );
        const badSubRoot = path.join(path.dirname(badFile), badSid);
        await fs.mkdir(badSubRoot, { recursive: true });
        await fs.symlink(outsideDir, path.join(badSubRoot, "subagents"));

        const { driver, transports } = makeClaudeDriver(linkedClaudeHome, {
          createTransport: () => new ScriptedClaudeTransport(),
        });
        try {
          const okSnap = await driver.refreshTaskSnapshot(okSid);
          const okSub = okSnap?.tasks.find(
            (t) => t.id === `sub-${fallbackAgentId}`,
          );
          assert.equal(
            okSub?.label,
            "Enriched From Meta",
            "metadata enrichment must succeed when ~/.claude itself is a symlink",
          );

          const badSnap = await driver.refreshTaskSnapshot(badSid);
          const badSub = badSnap?.tasks.find(
            (t) => t.id === `sub-${fallbackAgentId}`,
          );
          assert.equal(
            badSub?.label,
            "Subagent",
            "symlinked subagents/ dir must be rejected so fallback label stays Subagent",
          );

          // (c) Foreground task_notification is ignored, and live `user` relaunch clears prior
          //     terminal fields + suppresses stale disk durationMs/resultSummary while running!
          await driver.sendMessage(okSid, { text: "fg & relaunch test" });
          const transport = transports[0];
          transport.emit({
            type: "system",
            subtype: "task_notification",
            task_id: "fg_only_1",
            status: "completed",
            is_backgrounded: false,
            summary: "Foreground step",
          });
          // Live completion for run 1 on `fallbackAgentId` with originCallId `call_fb_1`,
          // then live `user` relaunch on `call_fb_2`.
          transport.emit({
            type: "system",
            subtype: "task_notification",
            task_id: fallbackAgentId,
            tool_use_id: "call_fb_1",
            status: "completed",
            summary: "Live run 1 done",
            duration_ms: 9_000,
          });
          transport.emit({
            type: "user",
            tool_use_result: {
              status: "async_launched",
              agentId: fallbackAgentId,
              description: "Second live run",
              resolvedModel: "claude-opus-4",
            },
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "call_fb_2",
                  content: "relaunched",
                },
              ],
            },
          });
          await waitFor(() => {
            const s = driver.getCachedTaskSnapshot(okSid);
            const t = s?.tasks.find((x) => x.id === `sub-${fallbackAgentId}`);
            return t?.state === "running" && t.originCallId === "call_fb_2";
          });
          const liveSnap = driver.getCachedTaskSnapshot(okSid);
          assert.equal(
            liveSnap?.tasks.some((t) => t.nativeTaskId === "fg_only_1"),
            false,
            "foreground task_notification must not create a background task",
          );
          const relaunchedLive = liveSnap?.tasks.find(
            (t) => t.id === `sub-${fallbackAgentId}`,
          );
          assert.equal(relaunchedLive?.state, "running");
          assert.equal(relaunchedLive?.originCallId, "call_fb_2");
          assert.equal(relaunchedLive?.endedAt, undefined);
          assert.equal(relaunchedLive?.durationMs, undefined);
          assert.equal(relaunchedLive?.resultSummary, undefined);
          assert.equal(relaunchedLive?.detail, "claude-opus-4");

          // When the relaunched run finishes via `task_updated` (which carries no resultSummary
          // or duration_ms) BEFORE its new disk records arrive, it MUST NOT resurrect Run 1's
          // stale disk `resultSummary` ("Disk run 1 summary") or `durationMs`!
          transport.emit({
            type: "system",
            subtype: "task_updated",
            task_id: fallbackAgentId,
            patch: {
              status: "completed",
              end_time: Date.parse("2026-12-31T12:12:00.000Z"),
            },
          });
          await waitFor(() => {
            const s = driver.getCachedTaskSnapshot(okSid);
            const t = s?.tasks.find((x) => x.id === `sub-${fallbackAgentId}`);
            return t?.state === "completed" && t.originCallId === "call_fb_2";
          });
          const finishedRun2 = driver
            .getCachedTaskSnapshot(okSid)
            ?.tasks.find((t) => t.id === `sub-${fallbackAgentId}`);
          assert.equal(finishedRun2?.state, "completed");
          assert.equal(finishedRun2?.originCallId, "call_fb_2");
          assert.equal(
            finishedRun2?.resultSummary,
            undefined,
            "terminal task_updated on a relaunched invocation must not inherit prior disk run's resultSummary",
          );
          assert.equal(
            finishedRun2?.durationMs,
            undefined,
            "terminal task_updated on a relaunched invocation must not inherit prior disk run's durationMs",
          );

          // When a matching terminal disk `<task-notification>` arrives for a live
          // `running` invocation whose stdout completion frame was dropped/delayed,
          // the matching terminal disk record MUST supersede the stale live running state!
          transport.emit({
            type: "user",
            tool_use_result: {
              status: "async_launched",
              agentId: fallbackAgentId,
              description: "Third live run",
            },
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "call_fb_3",
                  content: "launched run 3",
                },
              ],
            },
          });
          await waitFor(() => {
            const t = driver
              .getCachedTaskSnapshot(okSid)
              ?.tasks.find((x) => x.id === `sub-${fallbackAgentId}`);
            return t?.state === "running" && t.originCallId === "call_fb_3";
          });
          await fs.appendFile(
            okFile,
            jsonl(
              {
                type: "assistant",
                uuid: "a-fb-3",
                timestamp: "2026-12-31T12:15:00.000Z",
                sessionId: okSid,
                message: {
                  role: "assistant",
                  content: [
                    {
                      type: "tool_use",
                      id: "call_fb_3",
                      name: "Agent",
                      input: {
                        description: "Third live run",
                        run_in_background: true,
                      },
                    },
                  ],
                },
              },
              {
                type: "user",
                uuid: "u-fb-3",
                timestamp: "2026-12-31T12:15:01.000Z",
                sessionId: okSid,
                toolUseResult: {
                  status: "async_launched",
                  agentId: fallbackAgentId,
                },
                message: {
                  role: "user",
                  content: [
                    {
                      type: "tool_result",
                      tool_use_id: "call_fb_3",
                      content: "launched run 3",
                    },
                  ],
                },
              },
              {
                type: "user",
                uuid: "u-fb-3-done",
                timestamp: "2026-12-31T12:15:10.000Z",
                sessionId: okSid,
                message: {
                  role: "user",
                  content: `<task-notification><task-id>${fallbackAgentId}</task-id><status>failed</status><result>Disk run 3 failed</result></task-notification>`,
                },
              },
            ),
            "utf8",
          );
          const snapAfterDiskSupersede =
            await driver.refreshTaskSnapshot(okSid);
          const supersededRun3 = snapAfterDiskSupersede?.tasks.find(
            (x) => x.id === `sub-${fallbackAgentId}`,
          );
          assert.equal(
            supersededRun3?.state,
            "failed",
            "matching terminal disk notification must supersede stale live running state",
          );
          assert.equal(supersededRun3?.resultSummary, "Disk run 3 failed");
          assert.equal(snapAfterDiskSupersede?.counts.subagentsRunning, 0);
          const sessionAfterDiskSupersede = await driver.getSession(okSid);
          assert.equal(
            sessionAfterDiskSupersede?.activity,
            undefined,
            "session.activity must reconcile terminal disk supersede instead of reporting stale running subagent",
          );
          // Reconciled disk completion MUST persist even after `stopWatching()` drops `activeTails`!
          driver.stopWatching();
          const coldListAfterSupersede = await driver.listSessions();
          const coldRowAfterSupersede = coldListAfterSupersede.find(
            (s) => s.nativeId === okSid,
          );
          assert.equal(
            coldRowAfterSupersede?.activity,
            undefined,
            "disk-reconciled completion must persist across stopWatching() and cold listSessions()",
          );

          // Live invocation ownership: after `fallbackAgentId` is relaunched on `call_fb_4`,
          // a delayed live `task_notification` for superseded `call_fb_3` MUST NOT complete
          // the active tracker entry or overwrite `call_fb_4`'s running state!
          transport.emit({
            type: "system",
            subtype: "task_started",
            task_id: fallbackAgentId,
            tool_use_id: "call_fb_4",
            task_type: "local_agent",
            description: "Fourth live run",
          });
          await waitFor(() => {
            const s = driver.getCachedTaskSnapshot(okSid);
            const t = s?.tasks.find((x) => x.id === `sub-${fallbackAgentId}`);
            return (
              t?.state === "running" &&
              t.originCallId === "call_fb_4" &&
              s?.counts.subagentsRunning === 1
            );
          });
          transport.emit({
            type: "system",
            subtype: "task_notification",
            task_id: fallbackAgentId,
            tool_use_id: "call_fb_3",
            status: "failed",
            summary: "Stale live run 3 failure",
          });
          await sleep(25);
          const snapAfterStaleLive = driver.getCachedTaskSnapshot(okSid);
          const run4AfterStale = snapAfterStaleLive?.tasks.find(
            (x) => x.id === `sub-${fallbackAgentId}`,
          );
          assert.equal(
            run4AfterStale?.state,
            "running",
            "delayed live task_notification for superseded call_fb_3 must not complete active run 4",
          );
          assert.equal(run4AfterStale?.originCallId, "call_fb_4");
          assert.equal(
            snapAfterStaleLive?.counts.subagentsRunning,
            1,
            "delayed live task_notification must not remove active run 4 from backgroundTasks tracker",
          );

          // Complete run 4, then test live completion-before-launch for run 5 (`call_fb_5`):
          // `task_notification` arrives before `task_started` -> `task_started` must enrich
          // label without reviving the task back to `running`!
          transport.emit({
            type: "system",
            subtype: "task_notification",
            task_id: fallbackAgentId,
            tool_use_id: "call_fb_4",
            status: "completed",
            summary: "Run 4 done",
          });
          await waitFor(
            () =>
              driver.getCachedTaskSnapshot(okSid)?.counts.subagentsRunning ===
              0,
          );
          transport.emit({
            type: "system",
            subtype: "task_notification",
            task_id: fallbackAgentId,
            tool_use_id: "call_fb_5",
            status: "completed",
            summary: "Run 5 completed before launch frame",
            duration_ms: 1_200,
          });
          transport.emit({
            type: "system",
            subtype: "task_started",
            task_id: fallbackAgentId,
            tool_use_id: "call_fb_5",
            task_type: "local_agent",
            description: "Fifth live run",
          });
          await sleep(25);
          const snapAfterEarlyLive = driver.getCachedTaskSnapshot(okSid);
          const run5Early = snapAfterEarlyLive?.tasks.find(
            (x) => x.id === `sub-${fallbackAgentId}`,
          );
          assert.equal(run5Early?.originCallId, "call_fb_5");
          assert.equal(
            run5Early?.state,
            "completed",
            "live completion-before-launch must not be reverted to running by delayed task_started",
          );
          assert.equal(run5Early?.label, "Fifth live run");
          assert.equal(
            run5Early?.resultSummary,
            "Run 5 completed before launch frame",
          );
          assert.equal(snapAfterEarlyLive?.counts.subagentsRunning, 0);
        } finally {
          driver.dispose();
        }
      });
    });
  });

  suite("Copilot task projection & subagent isolation", () => {
    test("groups inline agentId subagent activity into task cards while leaking zero child events to parent transcript", () => {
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
          type: "tool.execution_start",
          id: "ev-shell-start",
          timestamp: "2026-12-31T11:13:32.740Z",
          data: {
            toolCallId: COPILOT_BACKGROUND_TASK_FIXTURES.shellToolCallId,
            toolName: "bash",
            arguments: {
              command: "echo TICK1 && sleep 15",
              description: "Start attached tick command",
              mode: "async",
            },
          },
        },
        {
          type: "tool.execution_complete",
          id: "ev-shell-complete",
          timestamp: "2026-12-31T11:13:32.750Z",
          data: {
            toolCallId: COPILOT_BACKGROUND_TASK_FIXTURES.shellToolCallId,
            success: true,
            result: { content: "Started async shell (shellId: 0)" },
          },
        },
        {
          type: "tool.execution_start",
          id: "ev-task-start",
          timestamp: "2026-12-31T11:13:52.100Z",
          data: {
            toolCallId: COPILOT_BACKGROUND_TASK_FIXTURES.parentTaskToolCallId,
            toolName: "task",
            arguments: {
              agent_type: "explore",
              description: "Read workspace README text",
              mode: "background",
            },
          },
        },
        ...COPILOT_BACKGROUND_TASK_FIXTURES.diskEventsRecords,
      ];

      const emittedEvents = records.flatMap((rec) =>
        normalizeCopilotEventLine(JSON.stringify(rec), state),
      );

      // Zero child tool calls or child assistant_text leaked into parent transcript!
      assert.equal(
        emittedEvents.some(
          (e) =>
            e.type === "tool_call" &&
            e.callId ===
              COPILOT_BACKGROUND_TASK_FIXTURES.subagentViewToolCallId,
        ),
        false,
        "child view tool_call must not leak into parent transcript",
      );
      assert.equal(
        emittedEvents.some(
          (e) =>
            e.type === "assistant_text" && e.text.includes("hello phase0a"),
        ),
        false,
        "child assistant final answer must not leak into parent transcript",
      );

      // Parent shell tool_result carries task ref.
      const shellResult = emittedEvents.find(
        (e): e is Extract<UnifiedEvent, { type: "tool_result" }> =>
          e.type === "tool_result" &&
          e.callId === COPILOT_BACKGROUND_TASK_FIXTURES.shellToolCallId,
      );
      assert.equal(shellResult?.backgrounded, true);
      assert.deepEqual(shellResult?.task, {
        taskId: "shell-0",
        kind: "shell",
      });

      // Projected disk tasks capture both completed shell and completed subagent with summary & stats.
      const diskTasks = Array.from(
        (
          state as {
            diskTasks?: Map<
              string,
              {
                id: string;
                kind: string;
                state: string;
                exitCode?: number;
                originCallId?: string;
                resultSummary?: string;
                toolCalls?: number;
                tokens?: number;
                durationMs?: number;
              }
            >;
          }
        ).diskTasks?.values() ?? [],
      );
      const shellTask = diskTasks.find((t) => t.id === "shell-0");
      assert.ok(shellTask);
      assert.equal(shellTask.state, "completed");
      assert.equal(shellTask.exitCode, 0);
      assert.equal(
        shellTask.originCallId,
        COPILOT_BACKGROUND_TASK_FIXTURES.shellToolCallId,
      );

      const subTask = diskTasks.find((t) => t.kind === "subagent");
      assert.ok(subTask);
      assert.equal(subTask.state, "completed");
      assert.equal(
        subTask.originCallId,
        COPILOT_BACKGROUND_TASK_FIXTURES.parentTaskToolCallId,
      );
      assert.equal(subTask.resultSummary, "hello phase0a");
      assert.equal(subTask.toolCalls, 1);
      assert.equal(subTask.tokens, 9257);
      assert.equal(subTask.durationMs, 2180);

      // Resumable subagent re-invocation resets stale terminal fields.
      normalizeCopilotEventLine(
        JSON.stringify({
          type: "subagent.started",
          agentId: COPILOT_BACKGROUND_TASK_FIXTURES.agentId,
          id: "sub-resume-2",
          timestamp: "2026-12-31T11:15:00.000Z",
          data: {
            toolCallId: "call_copilot_task_02",
            agentName: "explore",
            agentDisplayName: "read-readme",
            executionMode: "background",
          },
        }),
        state,
      );
      const resumed = Array.from(
        (
          state as {
            diskTasks?: Map<
              string,
              {
                id: string;
                kind: string;
                state: string;
                endedAt?: string;
                durationMs?: number;
              }
            >;
          }
        ).diskTasks?.values() ?? [],
      ).find((t) => t.kind === "subagent");
      assert.equal(resumed?.state, "unknown");
      assert.equal(resumed?.endedAt, undefined);
      assert.equal(resumed?.durationMs, undefined);

      // Delayed disk `subagent.failed` for superseded Run 1 (`parentTaskToolCallId`)
      // arriving AFTER Run 2 (`call_copilot_task_02`) started MUST NOT overwrite Run 2!
      normalizeCopilotEventLine(
        JSON.stringify({
          type: "subagent.failed",
          agentId: COPILOT_BACKGROUND_TASK_FIXTURES.agentId,
          id: "sub-delayed-fail-run1",
          timestamp: "2026-12-31T11:15:05.000Z",
          data: {
            toolCallId: COPILOT_BACKGROUND_TASK_FIXTURES.parentTaskToolCallId,
            error: "Delayed Run 1 timeout",
            durationMs: 9_999,
            totalToolCalls: 99,
            totalTokens: 99_999,
          },
        }),
        state,
      );
      const afterDelayedRun1 = Array.from(
        (
          state as {
            diskTasks?: Map<
              string,
              {
                id: string;
                kind: string;
                originCallId?: string;
                state: string;
                endedAt?: string;
                durationMs?: number;
                resultSummary?: string;
                toolCalls?: number;
                tokens?: number;
              }
            >;
          }
        ).diskTasks?.values() ?? [],
      ).find((t) => t.kind === "subagent");
      assert.equal(
        afterDelayedRun1?.state,
        "unknown",
        "delayed disk subagent.failed for superseded Run 1 must not overwrite Run 2",
      );
      assert.equal(afterDelayedRun1?.originCallId, "call_copilot_task_02");
      assert.equal(afterDelayedRun1?.durationMs, undefined);
      assert.equal(afterDelayedRun1?.resultSummary, undefined);
      assert.equal(afterDelayedRun1?.tokens, undefined);

      // Complete Run 2, then verify disk completion-before-start for Run 3
      // (`call_copilot_task_03`): `subagent.completed` (even without agentId, creating a
      // placeholder) followed by `subagent.started` with `agentId` reconciles onto
      // canonical `sub-<agentId>` without reverting state back to `unknown`!
      normalizeCopilotEventLine(
        JSON.stringify({
          type: "subagent.completed",
          agentId: COPILOT_BACKGROUND_TASK_FIXTURES.agentId,
          id: "sub-run2-done",
          timestamp: "2026-12-31T11:15:20.000Z",
          data: {
            toolCallId: "call_copilot_task_02",
            durationMs: 2_000,
            totalToolCalls: 2,
            totalTokens: 400,
          },
        }),
        state,
      );
      normalizeCopilotEventLine(
        JSON.stringify({
          type: "subagent.completed",
          id: "sub-run3-early-done",
          timestamp: "2026-12-31T11:16:05.000Z",
          data: {
            toolCallId: "call_copilot_task_03",
            durationMs: 1_500,
            totalToolCalls: 3,
            totalTokens: 750,
          },
        }),
        state,
      );
      normalizeCopilotEventLine(
        JSON.stringify({
          type: "subagent.started",
          agentId: COPILOT_BACKGROUND_TASK_FIXTURES.agentId,
          id: "sub-run3-late-start",
          timestamp: "2026-12-31T11:16:00.000Z",
          data: {
            toolCallId: "call_copilot_task_03",
            agentName: "explore",
            agentDisplayName: "read-readme-v3",
            executionMode: "background",
          },
        }),
        state,
      );
      const afterEarlyRun3Copilot = Array.from(
        (
          state as {
            diskTasks?: Map<
              string,
              {
                id: string;
                kind: string;
                label?: string;
                originCallId?: string;
                state: string;
                startedAt?: string;
                endedAt?: string;
                durationMs?: number;
                toolCalls?: number;
                tokens?: number;
              }
            >;
          }
        ).diskTasks?.values() ?? [],
      );
      assert.equal(
        afterEarlyRun3Copilot.some((t) => t.id.startsWith("sub-call-")),
        false,
        "completion-before-start placeholder must reconcile onto canonical sub-<agentId>",
      );
      const run3Copilot = afterEarlyRun3Copilot.find(
        (t) => t.kind === "subagent",
      );
      assert.equal(run3Copilot?.originCallId, "call_copilot_task_03");
      assert.equal(run3Copilot?.state, "completed");
      assert.equal(run3Copilot?.durationMs, 1_500);
      assert.equal(run3Copilot?.toolCalls, 3);
      assert.equal(run3Copilot?.tokens, 750);
      assert.equal(run3Copilot?.startedAt, "2026-12-31T11:16:00.000Z");
    });

    test("CopilotDriver refreshes disk snapshot and overlays live vendor subagent notifications", async () => {
      await withTempDir("podium-p1-copilot-", async (tmpDir) => {
        const copilotHome = path.join(tmpDir, "copilot");
        const workspaceDir = path.join(tmpDir, "workspace");
        await fs.mkdir(workspaceDir, { recursive: true });
        const sid = COPILOT_BACKGROUND_TASK_FIXTURES.sessionId;
        const sessionDir = await seedCopilotSession(
          copilotHome,
          sid,
          workspaceDir,
        );
        await fs.appendFile(
          path.join(sessionDir, "events.jsonl"),
          jsonl(...COPILOT_BACKGROUND_TASK_FIXTURES.diskEventsRecords),
          "utf8",
        );

        const { driver, transports } = makeCopilotDriver(copilotHome, {
          createTransport: () =>
            new ScriptedAcpTransport({
              onSend(msg, transport) {
                if (msg.method === "session/load") {
                  transport.replyResult(msg.id as number, {
                    configOptions: [],
                  });
                  return true;
                }
                if (msg.method === "session/prompt") {
                  transport.pendingPromptId = msg.id as number;
                  return true;
                }
                return false;
              },
            }),
        });

        try {
          const cold = await driver.refreshTaskSnapshot(sid);
          assert.ok(cold);
          assert.equal(cold.counts.backgroundRunning, 0);
          assert.equal(cold.counts.subagentsRunning, 0);
          assert.ok(cold.tasks.some((t) => t.kind === "subagent"));
          assert.ok(cold.tasks.some((t) => t.kind === "shell"));

          // Launch managed prompt and send live vendor subagent.started notification.
          await driver.sendMessage(sid, { text: "Run background explore" });
          const liveTransport = transports[0];
          assert.ok(liveTransport);
          liveTransport.emit({
            jsonrpc: "2.0",
            method: "github.com/copilot/sessionEvent",
            params: {
              sessionId: sid,
              type: "subagent.started",
              timestamp: "2026-12-31T11:16:00.000Z",
              data: {
                toolCallId: "call_live_sub_99",
                agentName: "explore",
                agentDisplayName: "live-helper",
                agentDescription: "Scan tests",
                executionMode: "background",
              },
            },
          });

          await waitFor(() => {
            const snap = driver.getCachedTaskSnapshot(sid);
            return snap?.counts.subagentsRunning === 1;
          });
          const liveSnap = driver.getCachedTaskSnapshot(sid);
          assert.ok(liveSnap);
          assert.equal(liveSnap.counts.evidence, "runtime");

          // Close transport -> live running state clears cleanly.
          liveTransport.simulateCrash("closed");
          await waitFor(() => {
            const snap = driver.getCachedTaskSnapshot(sid);
            return snap?.counts.subagentsRunning === 0;
          });
        } finally {
          driver.dispose();
        }
      });
    });

    test("Copilot resets reused shellId terminal fields, cleans ghost sub-call-* on out-of-order completion, and keeps fileReplaced replay as unknown/transcript", async () => {
      // 1. Reused shellId resets prior terminal state on new callId.
      const state = {
        seq: 0,
        turnRunning: false,
        pendingPermissionIds: new Set<string>(),
        sawError: false,
        userTurnCount: 0,
        legacyUserTurnCount: 0,
      };
      const reuseLines: unknown[] = [
        {
          type: "tool.execution_start",
          id: "sh1-s",
          timestamp: "2026-12-31T12:00:00Z",
          data: {
            toolCallId: "call-sh-1",
            toolName: "bash",
            arguments: { command: "echo run1", mode: "async" },
          },
        },
        {
          type: "tool.execution_complete",
          id: "sh1-c",
          timestamp: "2026-12-31T12:00:01Z",
          data: {
            toolCallId: "call-sh-1",
            success: true,
            result: { content: "Started async shell (shellId: 0)" },
          },
        },
        {
          type: "system.notification",
          id: "sh1-n",
          timestamp: "2026-12-31T12:00:02Z",
          data: {
            content: "done",
            kind: { type: "shell_completed", shellId: "0", exitCode: 0 },
          },
        },
        {
          type: "tool.execution_start",
          id: "sh2-s",
          timestamp: "2026-12-31T12:01:00Z",
          data: {
            toolCallId: "call-sh-2",
            toolName: "bash",
            arguments: { command: "sleep 60", mode: "async" },
          },
        },
        {
          type: "tool.execution_complete",
          id: "sh2-c",
          timestamp: "2026-12-31T12:01:01Z",
          data: {
            toolCallId: "call-sh-2",
            success: true,
            result: { content: "Started async shell (shellId: 0)" },
          },
        },
      ];
      for (const line of reuseLines) {
        normalizeCopilotEventLine(JSON.stringify(line), state);
      }
      const reusedShell = (
        state as {
          diskTasks?: Map<
            string,
            {
              id: string;
              originCallId?: string;
              state: string;
              exitCode?: number;
              endedAt?: string;
            }
          >;
        }
      ).diskTasks?.get("shell-0");
      assert.ok(reusedShell);
      assert.equal(reusedShell.originCallId, "call-sh-2");
      assert.equal(reusedShell.state, "unknown");
      assert.equal(reusedShell.exitCode, undefined);
      assert.equal(reusedShell.endedAt, undefined);

      // Delayed disk `shell_completed` whose `startedAt` predates the new launch
      // (`call-sh-2`, started at 12:01:00Z) MUST still emit `agent_notice` while
      // leaving `shell-0` untouched (`unknown`, `originCallId: "call-sh-2"`).
      const staleShellEvents = normalizeCopilotEventLine(
        JSON.stringify({
          type: "system.notification",
          id: "sh1-n-delayed",
          timestamp: "2026-12-31T12:01:05Z",
          data: {
            content: "Run 1 late exit",
            kind: {
              type: "shell_completed",
              shellId: "0",
              exitCode: 1,
              startedAt: Date.parse("2026-12-31T12:00:00Z"),
            },
          },
        }),
        state,
      );
      assert.equal(
        staleShellEvents.some((e) => e.type === "agent_notice"),
        true,
        "stale shell_completed must still preserve historical agent_notice",
      );
      assert.equal(
        reusedShell.state,
        "unknown",
        "delayed disk shell_completed predating new launch must not overwrite shell-0",
      );
      assert.equal(reusedShell.originCallId, "call-sh-2");
      assert.equal(reusedShell.exitCode, undefined);

      // Delayed root `tool.execution_complete` for a superseded subagent call (`call-old`)
      // MUST retain its `tool_result` event while NOT overwriting `call-new`'s task!
      const delayedRootLines: unknown[] = [
        {
          type: "tool.execution_start",
          id: "sub-old-s",
          timestamp: "2026-12-31T12:02:00Z",
          data: {
            toolCallId: "call-sub-old",
            toolName: "task",
            arguments: { agent_type: "explore", description: "Old pass" },
          },
        },
        {
          type: "subagent.started",
          id: "sub-old-st",
          timestamp: "2026-12-31T12:02:01Z",
          agentId: "agent-reuse-root",
          data: { toolCallId: "call-sub-old", agentDisplayName: "Reuse Root" },
        },
        {
          type: "tool.execution_start",
          id: "sub-new-s",
          timestamp: "2026-12-31T12:02:10Z",
          data: {
            toolCallId: "call-sub-new",
            toolName: "task",
            arguments: { agent_type: "explore", description: "New pass" },
          },
        },
        {
          type: "subagent.started",
          id: "sub-new-st",
          timestamp: "2026-12-31T12:02:11Z",
          agentId: "agent-reuse-root",
          data: { toolCallId: "call-sub-new", agentDisplayName: "Reuse Root" },
        },
      ];
      for (const line of delayedRootLines) {
        normalizeCopilotEventLine(JSON.stringify(line), state);
      }
      const delayedRootCompleteEvents = normalizeCopilotEventLine(
        JSON.stringify({
          type: "tool.execution_complete",
          id: "sub-old-c",
          timestamp: "2026-12-31T12:02:15Z",
          data: {
            toolCallId: "call-sub-old",
            success: false,
            result: { content: "Old run timed out" },
          },
        }),
        state,
      );
      assert.equal(
        delayedRootCompleteEvents.some(
          (e) => e.type === "tool_result" && e.callId === "call-sub-old",
        ),
        true,
        "delayed root tool.execution_complete must still emit its tool_result",
      );
      const reuseRootTask = (
        state as {
          diskTasks?: Map<
            string,
            { id: string; originCallId?: string; state: string }
          >;
        }
      ).diskTasks?.get("sub-agent-reuse-root");
      assert.equal(
        reuseRootTask?.originCallId,
        "call-sub-new",
        "delayed root tool.execution_complete for superseded call must not overwrite originCallId",
      );
      assert.equal(
        reuseRootTask?.state,
        "unknown",
        "delayed root tool.execution_complete for superseded call must not mark newer run failed",
      );

      // 2. Out-of-order ghost `sub-call-*` cleanup + `fileReplaced` replay stays `unknown`/`transcript`.
      await withTempDir("podium-p1-copilot-r1-", async (tmpDir) => {
        const copilotHome = path.join(tmpDir, "copilot");
        const workspaceDir = path.join(tmpDir, "ws");
        await fs.mkdir(workspaceDir, { recursive: true });
        const sid = "11111111-2222-4333-8444-555555555555";
        const agentId = COPILOT_BACKGROUND_TASK_FIXTURES.agentId;
        const sessionDir = await seedCopilotSession(
          copilotHome,
          sid,
          workspaceDir,
        );
        const eventsPath = path.join(sessionDir, "events.jsonl");

        const { driver, transports } = makeCopilotDriver(copilotHome, {
          createTransport: () =>
            new ScriptedAcpTransport({
              onSend(msg, transport) {
                if (msg.method === "session/load") {
                  transport.replyResult(msg.id as number, {
                    configOptions: [],
                  });
                  return true;
                }
                if (msg.method === "session/prompt") {
                  transport.pendingPromptId = msg.id as number;
                  return true;
                }
                return false;
              },
            }),
        });
        try {
          await driver.sendMessage(sid, { text: "race test" });
          const transport = transports[0];
          // Vendor start (no agentId) -> creates `sub-call-call_r1`, then vendor subagent.completed
          // (only toolCallId, with stats) + vendor agent_idle (only agentId) BEFORE disk correlates them.
          transport.emit({
            jsonrpc: "2.0",
            method: "github.com/copilot/sessionEvent",
            params: {
              sessionId: sid,
              type: "subagent.started",
              timestamp: "2026-12-31T12:00:01Z",
              data: {
                toolCallId: "call_r1",
                agentDisplayName: "Race Helper",
                executionMode: "background",
              },
            },
          });
          transport.emit({
            jsonrpc: "2.0",
            method: "github.com/copilot/sessionEvent",
            params: {
              sessionId: sid,
              type: "subagent.completed",
              timestamp: "2026-12-31T12:00:04Z",
              data: {
                toolCallId: "call_r1",
                durationMs: 3_100,
                totalToolCalls: 4,
                totalTokens: 1_250,
              },
            },
          });
          // Also test an agent-only `agent_idle` arriving BEFORE disk correlates a second subagent.
          const agentId2 = "agent-out-of-order-2";
          transport.emit({
            jsonrpc: "2.0",
            method: "github.com/copilot/sessionEvent",
            params: {
              sessionId: sid,
              type: "subagent.started",
              timestamp: "2026-12-31T12:00:02Z",
              data: {
                toolCallId: "call_r2",
                agentDisplayName: "Race Helper 2",
                executionMode: "background",
              },
            },
          });
          transport.emit({
            jsonrpc: "2.0",
            method: "github.com/copilot/sessionEvent",
            params: {
              sessionId: sid,
              type: "system.notification",
              timestamp: "2026-12-31T12:00:05Z",
              data: { kind: { type: "agent_idle", agentId: agentId2 } },
            },
          });
          // Disk reveals `call_r1 <-> agentId` and `call_r2 <-> agentId2`.
          await fs.appendFile(
            eventsPath,
            jsonl(
              {
                type: "subagent.started",
                id: "disk-sub-1",
                timestamp: "2026-12-31T12:00:01Z",
                agentId,
                data: {
                  toolCallId: "call_r1",
                  agentDisplayName: "Race Helper",
                },
              },
              {
                type: "subagent.started",
                id: "disk-sub-2",
                timestamp: "2026-12-31T12:00:02Z",
                agentId: agentId2,
                data: {
                  toolCallId: "call_r2",
                  agentDisplayName: "Race Helper 2",
                },
              },
            ),
            "utf8",
          );
          const snapAfterRace = await driver.refreshTaskSnapshot(sid);
          assert.ok(snapAfterRace);
          assert.equal(
            snapAfterRace.tasks.some((t) => t.id.startsWith("sub-call-")),
            false,
            "reconciled out-of-order completion must remove ghost sub-call-* from liveTaskMeta",
          );
          const migrated1 = snapAfterRace.tasks.find(
            (t) => t.id === sanitizeTaskId("sub", agentId),
          );
          assert.ok(migrated1, "expected canonical subagent 1 entry");
          assert.equal(
            migrated1.state,
            "completed",
            "placeholder terminal state must migrate onto canonical sub-<agentId>",
          );
          assert.equal(migrated1.durationMs, 3_100);
          assert.deepEqual(migrated1.usage, { toolCalls: 4, tokens: 1_250 });

          const migrated2 = snapAfterRace.tasks.find(
            (t) => t.id === sanitizeTaskId("sub", agentId2),
          );
          assert.ok(migrated2, "expected canonical subagent 2 entry");
          assert.equal(
            migrated2.state,
            "completed",
            "unmatched agent_idle completion must survive placeholder retirement on canonical sub-<agentId2>",
          );

          // Fast resumed rerun of the SAME `agentId`: Run 1 (`call_fail_1`) fails, then Run 2
          // (`call_retry_2`) starts AND succeeds over vendor notifications BEFORE disk
          // `subagent.started` correlates `call_retry_2 <-> agentId`. Canonical `sub-<agentId>`
          // MUST replace Run 1's failed state and `originCallId` rather than staying stuck as
          // failed / attributed to `call_fail_1`!
          const retryAgentId = "agent-fast-retry-1";
          transport.emit({
            jsonrpc: "2.0",
            method: "github.com/copilot/sessionEvent",
            params: {
              sessionId: sid,
              type: "subagent.started",
              timestamp: "2026-12-31T12:00:50Z",
              agentId: retryAgentId,
              data: {
                toolCallId: "call_fail_1",
                agentDisplayName: "Retry Helper",
                executionMode: "background",
              },
            },
          });
          transport.emit({
            jsonrpc: "2.0",
            method: "github.com/copilot/sessionEvent",
            params: {
              sessionId: sid,
              type: "subagent.failed",
              timestamp: "2026-12-31T12:00:55Z",
              agentId: retryAgentId,
              data: { toolCallId: "call_fail_1", agentId: retryAgentId },
            },
          });
          await waitFor(
            () =>
              driver
                .getCachedTaskSnapshot(sid)
                ?.tasks.find(
                  (t) => t.id === sanitizeTaskId("sub", retryAgentId),
                )?.state === "failed",
          );
          transport.emit({
            jsonrpc: "2.0",
            method: "github.com/copilot/sessionEvent",
            params: {
              sessionId: sid,
              type: "subagent.started",
              timestamp: "2026-12-31T12:01:00Z",
              data: {
                toolCallId: "call_retry_2",
                agentDisplayName: "Retry Helper Run 2",
                executionMode: "background",
              },
            },
          });
          transport.emit({
            jsonrpc: "2.0",
            method: "github.com/copilot/sessionEvent",
            params: {
              sessionId: sid,
              type: "subagent.completed",
              timestamp: "2026-12-31T12:01:02Z",
              data: {
                toolCallId: "call_retry_2",
                durationMs: 2_000,
                totalToolCalls: 2,
                totalTokens: 500,
              },
            },
          });
          await fs.appendFile(
            eventsPath,
            jsonl({
              type: "subagent.started",
              id: "disk-sub-retry-2",
              timestamp: "2026-12-31T12:01:00Z",
              agentId: retryAgentId,
              data: {
                toolCallId: "call_retry_2",
                agentDisplayName: "Retry Helper Run 2",
              },
            }),
            "utf8",
          );
          const snapAfterRetry = await driver.refreshTaskSnapshot(sid);
          const retriedSub = snapAfterRetry?.tasks.find(
            (t) => t.id === sanitizeTaskId("sub", retryAgentId),
          );
          assert.ok(retriedSub);
          assert.equal(
            retriedSub.originCallId,
            "call_retry_2",
            "fast resumed rerun must replace previous invocation's originCallId",
          );
          assert.equal(
            retriedSub.state,
            "completed",
            "successful fast resumed rerun must not inherit previous run's failed state",
          );
          assert.equal(retriedSub.durationMs, 2_000);
          assert.deepEqual(retriedSub.usage, { toolCalls: 2, tokens: 500 });

          // A delayed duplicate `subagent.failed` for Run 1 (`call_fail_1`) arriving AFTER
          // Run 2 (`call_retry_2`) has already finished MUST NOT overwrite Run 2 as `failed`!
          transport.emit({
            jsonrpc: "2.0",
            method: "github.com/copilot/sessionEvent",
            params: {
              sessionId: sid,
              type: "subagent.failed",
              timestamp: "2026-12-31T12:01:05Z",
              agentId: retryAgentId,
              data: { toolCallId: "call_fail_1", agentId: retryAgentId },
            },
          });
          await sleep(25);
          const afterDelayedRun1Fail = driver
            .getCachedTaskSnapshot(sid)
            ?.tasks.find((t) => t.id === sanitizeTaskId("sub", retryAgentId));
          assert.equal(
            afterDelayedRun1Fail?.state,
            "completed",
            "delayed duplicate failure from Run 1 must not overwrite completed Run 2",
          );
          assert.equal(afterDelayedRun1Fail?.originCallId, "call_retry_2");

          // If `agent_idle` arrives BEFORE `subagent.failed` for the SAME invocation
          // (`call_idle_fail`), `alreadyCompleted` must NOT block the failure update on
          // canonical `sub-<agentId>`!
          const idleThenFailAgentId = "agent-idle-then-fail";
          transport.emit({
            jsonrpc: "2.0",
            method: "github.com/copilot/sessionEvent",
            params: {
              sessionId: sid,
              type: "subagent.started",
              timestamp: "2026-12-31T12:02:00Z",
              agentId: idleThenFailAgentId,
              data: {
                toolCallId: "call_idle_fail",
                agentDisplayName: "Idle Then Fail",
                executionMode: "background",
              },
            },
          });
          transport.emit({
            jsonrpc: "2.0",
            method: "github.com/copilot/sessionEvent",
            params: {
              sessionId: sid,
              type: "system.notification",
              timestamp: "2026-12-31T12:02:04Z",
              data: {
                kind: { type: "agent_idle", agentId: idleThenFailAgentId },
              },
            },
          });
          await waitFor(
            () =>
              driver
                .getCachedTaskSnapshot(sid)
                ?.tasks.find(
                  (t) => t.id === sanitizeTaskId("sub", idleThenFailAgentId),
                )?.state === "completed",
          );
          transport.emit({
            jsonrpc: "2.0",
            method: "github.com/copilot/sessionEvent",
            params: {
              sessionId: sid,
              type: "subagent.failed",
              timestamp: "2026-12-31T12:02:05Z",
              agentId: idleThenFailAgentId,
              data: {
                toolCallId: "call_idle_fail",
                agentId: idleThenFailAgentId,
                durationMs: 5_000,
              },
            },
          });
          await waitFor(
            () =>
              driver
                .getCachedTaskSnapshot(sid)
                ?.tasks.find(
                  (t) => t.id === sanitizeTaskId("sub", idleThenFailAgentId),
                )?.state === "failed",
          );
          const correctedFail = driver
            .getCachedTaskSnapshot(sid)
            ?.tasks.find(
              (t) => t.id === sanitizeTaskId("sub", idleThenFailAgentId),
            );
          assert.equal(correctedFail?.state, "failed");
          assert.equal(correctedFail?.originCallId, "call_idle_fail");
          assert.equal(correctedFail?.durationMs, 5_000);

          // Simulate `events.jsonl` atomic replacement (new inode) whose historical async shell
          // spans TWO polls (start line on replacement poll + partial buffered completion line
          // finishing on the NEXT poll) -> must STILL stay `unknown`/`transcript`!
          const tmpReplacePath = path.join(sessionDir, "events.jsonl.tmp");
          const completionLine = JSON.stringify({
            type: "tool.execution_complete",
            id: "hist-2",
            timestamp: "2026-12-31T12:05:02Z",
            data: {
              toolCallId: "call-hist-sh",
              success: true,
              result: { content: "Started async shell (shellId: 77)" },
            },
          });
          const splitAt = Math.floor(completionLine.length / 2);
          await fs.writeFile(
            tmpReplacePath,
            jsonl(
              {
                type: "session.start",
                id: "s-rep",
                timestamp: "2026-12-31T12:05:00Z",
                data: { sessionId: sid, context: { cwd: workspaceDir } },
              },
              {
                type: "tool.execution_start",
                id: "hist-1",
                timestamp: "2026-12-31T12:05:01Z",
                data: {
                  toolCallId: "call-hist-sh",
                  toolName: "bash",
                  arguments: { command: "sleep 999", mode: "async" },
                },
              },
            ) + completionLine.slice(0, splitAt),
            "utf8",
          );
          await fs.rename(tmpReplacePath, eventsPath);
          // First poll observes file replacement + start line + partial completion line.
          await driver.refreshTaskSnapshot(sid);
          // Second poll finishes the partial completion line + adds another historical shell
          // whose start was also buffered from the replacement poll.
          await fs.appendFile(
            eventsPath,
            `${completionLine.slice(splitAt)}\n`,
            "utf8",
          );
          const snapAfterReplace = await driver.refreshTaskSnapshot(sid);
          assert.ok(snapAfterReplace);
          const histShell = snapAfterReplace.tasks.find(
            (t) => t.id === "shell-77",
          );
          assert.ok(histShell);
          assert.equal(
            histShell.state,
            "unknown",
            "replayed historical shell completing on a later poll after file replacement must NOT be promoted to running",
          );
          assert.equal(histShell.stateEvidence, "transcript");
          assert.equal(snapAfterReplace.counts.backgroundRunning, 0);
          const sessionAfterReplace = await driver.getSession(sid);
          assert.deepEqual(
            sessionAfterReplace?.activity,
            {
              backgroundRunning: 0,
              subagentsRunning: 0,
              unknown: 1,
              evidence: "transcript",
            },
            "session.activity must exclude unverifiedReplayIds from runtime counts after replacement",
          );

          // Truncate-to-zero followed by repopulation on the NEXT poll MUST also preserve
          // unverified replay provenance instead of promoting replayed launches to `running`!
          await fs.writeFile(eventsPath, "", "utf8");
          await driver.refreshTaskSnapshot(sid);
          await fs.writeFile(
            eventsPath,
            jsonl(
              {
                type: "session.start",
                id: "s-trunc-rep",
                timestamp: "2026-12-31T12:06:00Z",
                data: { sessionId: sid, context: { cwd: workspaceDir } },
              },
              {
                type: "tool.execution_start",
                id: "hist-trunc-1",
                timestamp: "2026-12-31T12:06:01Z",
                data: {
                  toolCallId: "call-hist-trunc-sh",
                  toolName: "bash",
                  arguments: { command: "sleep 888", mode: "async" },
                },
              },
              {
                type: "tool.execution_complete",
                id: "hist-trunc-2",
                timestamp: "2026-12-31T12:06:02Z",
                data: {
                  toolCallId: "call-hist-trunc-sh",
                  success: true,
                  result: { content: "Started async shell (shellId: 88)" },
                },
              },
            ),
            "utf8",
          );
          const snapAfterTruncRepop = await driver.refreshTaskSnapshot(sid);
          const truncShell = snapAfterTruncRepop?.tasks.find(
            (t) => t.id === "shell-88",
          );
          assert.ok(truncShell);
          assert.equal(
            truncShell.state,
            "unknown",
            "repopulated historical shell after empty truncate poll must NOT be promoted to running",
          );
          assert.equal(truncShell.stateEvidence, "transcript");
          assert.equal(snapAfterTruncRepop?.counts.backgroundRunning, 0);

          // Replaying a rewritten `events.jsonl` where `shell-0` completes AND is then reused
          // by a second unfinished launch MUST retire the earlier terminal runtime metadata so
          // the second unfinished `shell-0` projects as `unknown`/`transcript`, NOT `completed`!
          const tmpReusePath = path.join(sessionDir, "events.jsonl.reuse");
          await fs.writeFile(
            tmpReusePath,
            jsonl(
              {
                type: "session.start",
                id: "s-reuse-rep",
                timestamp: "2026-12-31T12:07:00Z",
                data: { sessionId: sid, context: { cwd: workspaceDir } },
              },
              {
                type: "tool.execution_start",
                id: "re-1",
                timestamp: "2026-12-31T12:07:01Z",
                data: {
                  toolCallId: "call-re-1",
                  toolName: "bash",
                  arguments: { command: "echo run1", mode: "async" },
                },
              },
              {
                type: "tool.execution_complete",
                id: "re-2",
                timestamp: "2026-12-31T12:07:02Z",
                data: {
                  toolCallId: "call-re-1",
                  success: true,
                  result: { content: "Started async shell (shellId: 0)" },
                },
              },
              {
                type: "system.notification",
                id: "re-3",
                timestamp: "2026-12-31T12:07:05Z",
                data: {
                  kind: { type: "shell_completed", shellId: "0", exitCode: 0 },
                },
              },
              {
                type: "tool.execution_start",
                id: "re-4",
                timestamp: "2026-12-31T12:07:10Z",
                data: {
                  toolCallId: "call-re-2",
                  toolName: "bash",
                  arguments: { command: "sleep 600", mode: "async" },
                },
              },
              {
                type: "tool.execution_complete",
                id: "re-5",
                timestamp: "2026-12-31T12:07:11Z",
                data: {
                  toolCallId: "call-re-2",
                  success: true,
                  result: { content: "Started async shell (shellId: 0)" },
                },
              },
            ),
            "utf8",
          );
          await fs.rename(tmpReusePath, eventsPath);
          const snapAfterReuseReplay = await driver.refreshTaskSnapshot(sid);
          const replayedReusedShell = snapAfterReuseReplay?.tasks.find(
            (t) => t.id === "shell-0",
          );
          assert.ok(replayedReusedShell);
          assert.equal(replayedReusedShell.originCallId, "call-re-2");
          assert.equal(
            replayedReusedShell.state,
            "unknown",
            "replayed second unfinished shell reusing shell-0 must not inherit earlier shell_completed liveTaskMeta",
          );
          assert.equal(replayedReusedShell.stateEvidence, "transcript");
          assert.equal(replayedReusedShell.exitCode, undefined);

          // Replay-to-live promotion: an unverified replayed `subagent.started` followed
          // by an identical live vendor `subagent.started` MUST promote both the cached
          // snapshot and `session.activity` from `unknown` to `running` without double-counting!
          const promoAgentId = "agent-promo-live";
          const tmpPromoPath = path.join(sessionDir, "events.jsonl.promo");
          await fs.writeFile(
            tmpPromoPath,
            jsonl(
              {
                type: "session.start",
                id: "s-promo-rep",
                timestamp: "2026-12-31T12:07:20Z",
                data: { sessionId: sid, context: { cwd: workspaceDir } },
              },
              {
                type: "subagent.started",
                id: "promo-disk-1",
                timestamp: "2026-12-31T12:07:21Z",
                agentId: promoAgentId,
                data: {
                  toolCallId: "call-promo-1",
                  agentDisplayName: "Promo Explorer",
                  executionMode: "background",
                },
              },
            ),
            "utf8",
          );
          await fs.rename(tmpPromoPath, eventsPath);
          const snapAfterPromoReplay = await driver.refreshTaskSnapshot(sid);
          const promoBeforeLive = snapAfterPromoReplay?.tasks.find(
            (t) => t.id === sanitizeTaskId("sub", promoAgentId),
          );
          assert.equal(promoBeforeLive?.state, "unknown");
          assert.equal(snapAfterPromoReplay?.counts.subagentsRunning, 0);
          const sessBeforeLivePromo = await driver.getSession(sid);
          assert.deepEqual(sessBeforeLivePromo?.activity, {
            backgroundRunning: 0,
            subagentsRunning: 0,
            unknown: 1,
            evidence: "transcript",
          });

          transport.emit({
            jsonrpc: "2.0",
            method: "github.com/copilot/sessionEvent",
            params: {
              sessionId: sid,
              type: "subagent.started",
              timestamp: "2026-12-31T12:07:21Z",
              agentId: promoAgentId,
              data: {
                toolCallId: "call-promo-1",
                agentDisplayName: "Promo Explorer",
                executionMode: "background",
              },
            },
          });
          await waitFor(
            () =>
              driver
                .getCachedTaskSnapshot(sid)
                ?.tasks.find(
                  (t) => t.id === sanitizeTaskId("sub", promoAgentId),
                )?.state === "running",
          );
          const snapAfterPromoLive = driver.getCachedTaskSnapshot(sid);
          assert.equal(snapAfterPromoLive?.counts.subagentsRunning, 1);
          assert.equal(snapAfterPromoLive?.counts.unknown, 0);
          const sessAfterPromoLive = await driver.getSession(sid);
          assert.deepEqual(sessAfterPromoLive?.activity, {
            backgroundRunning: 0,
            subagentsRunning: 1,
            unknown: 0,
            evidence: "runtime",
          });
          // Clean up promo agent so subsequent shell-0 assertions start from clean state.
          transport.emit({
            jsonrpc: "2.0",
            method: "github.com/copilot/sessionEvent",
            params: {
              sessionId: sid,
              type: "subagent.completed",
              timestamp: "2026-12-31T12:07:25Z",
              agentId: promoAgentId,
              data: { toolCallId: "call-promo-1", agentId: promoAgentId },
            },
          });
          await waitFor(
            () =>
              driver.getCachedTaskSnapshot(sid)?.counts.subagentsRunning === 0,
          );

          // Live runtime guard: launch a fresh live `shell-0` at 12:08:00Z, then
          // deliver a delayed `shell_completed` whose `startedAt` is 12:07:01Z ->
          // MUST keep `shell-0` running in both liveTaskMeta and backgroundTasks!
          await fs.appendFile(
            eventsPath,
            jsonl(
              {
                type: "tool.execution_start",
                id: "live-sh-new-1",
                timestamp: "2026-12-31T12:08:00Z",
                data: {
                  toolCallId: "call-live-sh-new",
                  toolName: "bash",
                  arguments: { command: "sleep 300", mode: "async" },
                },
              },
              {
                type: "tool.execution_complete",
                id: "live-sh-new-2",
                timestamp: "2026-12-31T12:08:01Z",
                data: {
                  toolCallId: "call-live-sh-new",
                  success: true,
                  result: { content: "Started async shell (shellId: 0)" },
                },
              },
            ),
            "utf8",
          );
          const snapLiveShell = await driver.refreshTaskSnapshot(sid);
          assert.equal(
            snapLiveShell?.tasks.find((t) => t.id === "shell-0")?.state,
            "running",
          );
          assert.equal(snapLiveShell?.counts.backgroundRunning, 1);

          transport.emit({
            jsonrpc: "2.0",
            method: "github.com/copilot/sessionEvent",
            params: {
              sessionId: sid,
              type: "system.notification",
              timestamp: "2026-12-31T12:08:05Z",
              data: {
                kind: {
                  type: "shell_completed",
                  shellId: "0",
                  exitCode: 0,
                  startedAt: Date.parse("2026-12-31T12:07:01Z"),
                },
              },
            },
          });
          await sleep(25);
          const snapAfterStaleLiveShell = driver.getCachedTaskSnapshot(sid);
          const liveShellAfterStale = snapAfterStaleLiveShell?.tasks.find(
            (t) => t.id === "shell-0",
          );
          assert.equal(
            liveShellAfterStale?.state,
            "running",
            "delayed live shell_completed predating current shell launch must not mark it completed",
          );
          assert.equal(
            snapAfterStaleLiveShell?.counts.backgroundRunning,
            1,
            "delayed live shell_completed must not remove active shell from tracker",
          );
        } finally {
          driver.dispose();
        }
      });
    });
  });

  suite("Antigravity task projection", () => {
    test("projects background shell, subagent reply, stop-all cancel, and schedule timer from transcript records", () => {
      const state = {
        seq: 0,
        nextSyntheticCallId: 0,
        pendingToolCallIds: [],
        conversationId:
          ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.parentConversationId,
      };
      const records: unknown[] = [
        {
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-31T11:13:37Z",
          tool_calls: [
            {
              name: "run_command",
              args: {
                CommandLine: "sleep 60",
                toolSummary: "Sleep briefly",
              },
            },
          ],
        },
        ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.transcriptRecords[0],
        ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.transcriptRecords[1],
        {
          step_index: 10,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-31T11:14:54Z",
          tool_calls: [
            {
              name: "invoke_subagent",
              args: {
                TypeName: "self",
                Role: "Probe Helper",
                Prompt: "Echo AGY_SUB_OK",
              },
            },
          ],
        },
        ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.transcriptRecords[2],
        ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.transcriptRecords[3],
        {
          step_index: 14,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-31T11:15:20Z",
          tool_calls: [
            {
              name: "schedule",
              args: {
                CronExpression: "*/5 * * * *",
                Prompt: "Check build status",
              },
            },
          ],
        },
        {
          step_index: 15,
          source: "MODEL",
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-31T11:15:21Z",
          content: "Scheduled task id: sched-42",
        },
      ];

      const events = records.flatMap((rec) =>
        normalizeAgyTranscriptLine(JSON.stringify(rec), state),
      );
      const shellResult = events.find(
        (e): e is Extract<UnifiedEvent, { type: "tool_result" }> =>
          e.type === "tool_result" && e.task?.taskId === "shell-task-2",
      );
      assert.ok(shellResult, "expected shell-task-2 ref on tool_result");
      assert.equal(shellResult.backgrounded, true);

      const subResult = events.find(
        (e): e is Extract<UnifiedEvent, { type: "tool_result" }> =>
          e.type === "tool_result" &&
          e.task?.taskId ===
            `sub-${ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.childConversationId}`,
      );
      assert.ok(subResult, "expected sub-<childId> ref on tool_result");
      assert.equal(
        subResult.task?.childSessionId,
        `antigravity:${ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.childConversationId}`,
      );

      const diskTasks = Array.from(
        (
          state as {
            diskTasks?: Map<
              string,
              {
                id: string;
                kind: string;
                state: string;
                exitCode?: number;
                durationMs?: number;
                resultSummary?: string;
                label: string;
              }
            >;
          }
        ).diskTasks?.values() ?? [],
      );
      const shellTask = diskTasks.find((t) => t.id === "shell-task-2");
      assert.ok(shellTask);
      assert.equal(shellTask.state, "completed");
      assert.equal(shellTask.exitCode, 0);
      assert.equal(shellTask.durationMs, 60_000);

      const subTask = diskTasks.find((t) => t.kind === "subagent");
      assert.ok(subTask);
      assert.equal(subTask.state, "completed");
      assert.equal(subTask.label, "Probe Helper");
      assert.equal(subTask.resultSummary, "AGY_SUB_OK");

      const timerTask = diskTasks.find((t) => t.kind === "timer");
      assert.ok(timerTask);
      assert.equal(timerTask.state, "unknown");

      // Reconcile RUNNING schedule timer + SYSTEM_MESSAGE notice into ONE `timer-task-16` (no stray `shell-task-16`),
      // and reset subagent terminal state on `send_message` wake-up.
      const extraRecords: unknown[] = [
        {
          step_index: 16,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-31T11:16:00Z",
          tool_calls: [
            {
              name: "schedule",
              args: { DurationSeconds: 30, Prompt: "Remind me" },
            },
          ],
        },
        {
          step_index: 17,
          source: "MODEL",
          type: "GENERIC",
          status: "RUNNING",
          created_at: "2026-12-31T11:16:01Z",
          content: `Tool is running as a background task with task id: ${ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.parentConversationId}/task-17`,
        },
        {
          step_index: 18,
          source: "SYSTEM",
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: "2026-12-31T11:16:31Z",
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.parentConversationId}/task-17 content=Timer fired: Remind me\n</SYSTEM_MESSAGE>`,
        },
        {
          step_index: 19,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-31T11:17:00Z",
          tool_calls: [
            {
              name: "send_message",
              args: {
                Recipient:
                  ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.childConversationId,
                Message: "Failed delivery attempt",
              },
            },
          ],
        },
        {
          step_index: 20,
          source: "MODEL",
          type: "GENERIC",
          status: "ERROR",
          created_at: "2026-12-31T11:17:01Z",
          content: "Child conversation unreachable",
        },
      ];
      for (const rec of extraRecords) {
        normalizeAgyTranscriptLine(JSON.stringify(rec), state);
      }
      const afterFailedSendTasks = Array.from(
        (
          state as {
            diskTasks?: Map<
              string,
              {
                id: string;
                kind: string;
                state: string;
                endedAt?: string;
                resultSummary?: string;
              }
            >;
          }
        ).diskTasks?.values() ?? [],
      );
      const runningTimer = afterFailedSendTasks.find(
        (t) => t.id === "timer-task-17",
      );
      assert.ok(runningTimer, "expected timer-task-17");
      assert.equal(runningTimer.kind, "timer");
      assert.equal(runningTimer.state, "completed");
      assert.equal(
        afterFailedSendTasks.some((t) => t.id === "shell-task-17"),
        false,
        "must not create duplicate shell-task-17 for scheduled timer notice",
      );
      const subAfterFailedSend = afterFailedSendTasks.find(
        (t) =>
          t.id ===
          `sub-${ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.childConversationId}`,
      );
      assert.ok(subAfterFailedSend);
      assert.equal(
        subAfterFailedSend.state,
        "completed",
        "failed send_message must NOT erase prior confirmed subagent completion",
      );
      assert.ok(
        subAfterFailedSend.resultSummary?.includes("AGY_SUB_OK"),
        "failed send_message must preserve prior subagent resultSummary",
      );

      // Now a succeeding `send_message` (GENERIC DONE) resets prior terminal outcome.
      for (const rec of [
        {
          step_index: 21,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-31T11:17:10Z",
          tool_calls: [
            {
              name: "send_message",
              args: {
                Recipient:
                  ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.childConversationId,
                Message: "Do a follow-up pass",
              },
            },
          ],
        },
        {
          step_index: 22,
          source: "MODEL",
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-31T11:17:11Z",
          content: "Delivered message to subagent",
        },
      ]) {
        normalizeAgyTranscriptLine(JSON.stringify(rec), state);
      }
      const wokenSub = Array.from(
        (
          state as {
            diskTasks?: Map<
              string,
              {
                id: string;
                kind: string;
                state: string;
                endedAt?: string;
                resultSummary?: string;
              }
            >;
          }
        ).diskTasks?.values() ?? [],
      ).find(
        (t) =>
          t.id ===
          `sub-${ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.childConversationId}`,
      );
      assert.ok(wokenSub);
      assert.equal(wokenSub.state, "unknown");
      assert.equal(wokenSub.endedAt, undefined);
      assert.equal(wokenSub.resultSummary, undefined);
    });

    test("AgyDriver enriches subagent role from descriptor while strictly ignoring stale SUBAGENT_STATE_ALIVE", async () => {
      await withTempDir("podium-p1-agy-", async (tmpDir) => {
        const agyHome = path.join(tmpDir, "agy");
        const workspaceDir = path.join(tmpDir, "workspace");
        await fs.mkdir(workspaceDir, { recursive: true });
        const parentId =
          ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.parentConversationId;
        const childId =
          ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.childConversationId;

        // Seed only the GENERIC spawn record (no planner tool_call role, no reply)
        // so label comes from `.system_generated/subagents/<childId>.json`, while
        // `state: "SUBAGENT_STATE_ALIVE"` MUST remain `unknown` on disk.
        await seedAgyManagedSession(agyHome, parentId);
        const transcriptPath = path.join(
          agyHome,
          "brain",
          parentId,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        );
        await fs.appendFile(
          transcriptPath,
          jsonl(
            ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.transcriptRecords[0],
            ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.transcriptRecords[2],
          ),
          "utf8",
        );
        const subDir = path.join(
          agyHome,
          "brain",
          parentId,
          ".system_generated",
          "subagents",
        );
        await fs.mkdir(subDir, { recursive: true });
        await fs.writeFile(
          path.join(subDir, `${childId}.json`),
          JSON.stringify(
            ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.subagentDescriptor,
          ),
          "utf8",
        );

        const { driver } = makeAgyDriver(agyHome);
        try {
          const snapshot = await driver.refreshTaskSnapshot(parentId);
          assert.ok(snapshot);
          assert.equal(snapshot.counts.backgroundRunning, 0);
          assert.equal(snapshot.counts.subagentsRunning, 0);
          assert.equal(snapshot.counts.unknown, 2);
          assert.equal(snapshot.counts.evidence, "transcript");

          const subTask = snapshot.tasks.find((t) => t.kind === "subagent");
          assert.ok(subTask);
          assert.equal(subTask.label, "Probe Helper");
          assert.equal(
            subTask.state,
            "unknown",
            "stale SUBAGENT_STATE_ALIVE must NEVER project as running",
          );
          assert.equal(subTask.childSessionId, `antigravity:${childId}`);
        } finally {
          driver.dispose();
        }
      });
    });
  });

  suite("SSE replay ordering, reset re-emit & mixed-version federation", () => {
    test("emits cached task_state before replay_complete, async refresh after replay_complete, and re-emits on reset", async () => {
      const sess = makeSession({ id: "codex:sse-demo", nativeId: "sse-demo" });
      let cachedSnapshot: SessionTaskSnapshot = {
        sessionId: "codex:sse-demo",
        generation: "gen-a",
        revision: 1,
        counts: {
          backgroundRunning: 0,
          subagentsRunning: 0,
          unknown: 1,
          evidence: "transcript",
        },
        tasks: [
          makeTask({
            id: "shell-1",
            state: "unknown",
            stateEvidence: "transcript",
          }),
        ],
      };
      const freshSnapshot: SessionTaskSnapshot = {
        sessionId: "codex:sse-demo",
        generation: "gen-a",
        revision: 2,
        counts: {
          backgroundRunning: 1,
          subagentsRunning: 0,
          unknown: 0,
          evidence: "runtime",
        },
        tasks: [
          makeTask({
            id: "shell-1",
            state: "running",
            stateEvidence: "runtime",
          }),
        ],
      };

      let resolveRefresh!: (snap: SessionTaskSnapshot | undefined) => void;
      const refreshGate = new Promise<SessionTaskSnapshot | undefined>(
        (resolve) => {
          resolveRefresh = resolve;
        },
      );
      let emitDriverEvent:
        ((nativeId: string, ev: SessionStreamEvent) => void) | undefined;

      const driver: AgentDriver = {
        id: "codex",
        async probe() {
          return {
            id: "codex",
            displayName: "Codex",
            installed: true,
            storageReadable: true,
            sessionCount: 1,
            capabilities: sess.capabilities,
            warnings: [],
          };
        },
        async listSessions() {
          return [sess];
        },
        async getSession(nativeId) {
          return nativeId === "sse-demo" ? sess : undefined;
        },
        async getEvents() {
          return [
            {
              seq: 1,
              ts: TS,
              type: "user_message",
              id: "u1",
              text: "Hello",
            },
          ];
        },
        getCachedTaskSnapshot(nativeId) {
          return nativeId === "sse-demo" ? cachedSnapshot : undefined;
        },
        refreshTaskSnapshot(nativeId) {
          if (nativeId !== "sse-demo") {
            return Promise.resolve(undefined);
          }
          return refreshGate;
        },
        startWatching(_onSession, onEvent) {
          emitDriverEvent = onEvent;
        },
        stopWatching() {
          emitDriverEvent = undefined;
        },
      };

      const hub = new SessionHub([driver], { idleGraceMs: 0 });
      const app = new OpenAPIHono();
      registerPodiumRoutes(app, { hub });

      try {
        const res = await localRequest(
          app,
          "/sessions/codex%3Asse-demo/events?stream=1&includeNotices=1",
        );
        assert.equal(res.status, 200);

        // Trigger async refresh shortly after replay starts; replay_complete must
        // NOT have waited for refreshGate, and once resolved the updated snapshot
        // arrives after replay_complete. Then trigger a reset and expect re-emit.
        setTimeout(() => {
          cachedSnapshot = freshSnapshot;
          resolveRefresh(freshSnapshot);
          setTimeout(() => {
            emitDriverEvent?.("sse-demo", { kind: "reset" });
          }, 40);
        }, 40);

        const raw = await readSseUntil(
          res,
          (text) =>
            text.includes("event: reset") &&
            (text.match(/event: task_state/g)?.length ?? 0) >= 3,
          2_500,
        );
        const frames = parseSseFrames(raw);
        const firstTaskIdx = frames.findIndex((f) => f.event === "task_state");
        const replayIdx = frames.findIndex(
          (f) => f.event === "replay_complete",
        );
        const resetIdx = frames.findIndex((f) => f.event === "reset");

        assert.ok(firstTaskIdx >= 0, "expected cached task_state frame");
        assert.ok(
          replayIdx > firstTaskIdx,
          "cached task_state must precede replay_complete",
        );
        assert.equal(
          (frames[firstTaskIdx].data as SessionTaskSnapshot).revision,
          1,
        );

        const postReplayTasks = frames
          .slice(replayIdx + 1)
          .filter((f) => f.event === "task_state");
        assert.ok(
          postReplayTasks.length >= 1,
          "expected async refreshed task_state after replay_complete",
        );
        assert.equal(
          (postReplayTasks[0].data as SessionTaskSnapshot).revision,
          2,
        );

        assert.ok(resetIdx > replayIdx, "expected reset frame");
        const postResetTasks = frames
          .slice(resetIdx + 1)
          .filter((f) => f.event === "task_state");
        assert.ok(
          postResetTasks.length >= 1,
          "expected task_state re-emitted after reset",
        );
      } finally {
        hub.dispose();
      }
    });

    test("re-emits task_state after live reset for non-Codex drivers (Claude) and deduplicates identical (generation, revision)", async () => {
      const sess = makeSession({
        id: "claude:reset-demo",
        agentId: "claude",
        nativeId: "reset-demo",
      });
      const snapV1: SessionTaskSnapshot = {
        sessionId: "claude:reset-demo",
        generation: "claude-g1",
        revision: 1,
        counts: {
          backgroundRunning: 0,
          subagentsRunning: 0,
          unknown: 1,
          evidence: "transcript",
        },
        tasks: [
          makeTask({
            id: "shell-c1",
            state: "unknown",
            stateEvidence: "transcript",
          }),
        ],
      };
      let emitDriverEvent:
        ((nativeId: string, ev: SessionStreamEvent) => void) | undefined;
      let emitTaskChanged:
        ((nativeId: string, snap: SessionTaskSnapshot) => void) | undefined;

      const driver: AgentDriver = {
        id: "claude",
        async probe() {
          return {
            id: "claude",
            displayName: "Claude Code",
            installed: true,
            storageReadable: true,
            sessionCount: 1,
            capabilities: sess.capabilities,
            warnings: [],
          };
        },
        async listSessions() {
          return [sess];
        },
        async getSession(nativeId) {
          return nativeId === "reset-demo" ? sess : undefined;
        },
        async getEvents() {
          return [
            {
              seq: 1,
              ts: TS,
              type: "user_message",
              id: "u1",
              text: "Hello Claude",
            },
          ];
        },
        getCachedTaskSnapshot(nativeId) {
          return nativeId === "reset-demo" ? snapV1 : undefined;
        },
        async refreshTaskSnapshot(nativeId) {
          if (nativeId !== "reset-demo") {
            return undefined;
          }
          // Simulate refresh emitting via callback AND returning the same (gen, rev):
          // route must deduplicate so the client only receives one frame before reset!
          emitTaskChanged?.(nativeId, snapV1);
          return snapV1;
        },
        setOnTaskStateChanged(cb) {
          emitTaskChanged = cb;
        },
        startWatching(_onSession, onEvent) {
          emitDriverEvent = onEvent;
        },
        stopWatching() {
          emitDriverEvent = undefined;
        },
      };

      const hub = new SessionHub([driver], { idleGraceMs: 0 });
      const app = new OpenAPIHono();
      registerPodiumRoutes(app, { hub });

      try {
        const res = await localRequest(
          app,
          "/sessions/claude%3Areset-demo/events?stream=1&includeNotices=1",
        );
        assert.equal(res.status, 200);
        setTimeout(() => {
          emitDriverEvent?.("reset-demo", { kind: "reset" });
        }, 60);

        const raw = await readSseUntil(
          res,
          (text) =>
            text.includes("event: reset") &&
            (text.match(/event: task_state/g)?.length ?? 0) >= 2,
          2_500,
        );
        const frames = parseSseFrames(raw);
        const resetIdx = frames.findIndex((f) => f.event === "reset");
        assert.ok(resetIdx > 0, "expected reset frame");
        const beforeResetTasks = frames
          .slice(0, resetIdx)
          .filter((f) => f.event === "task_state");
        assert.equal(
          beforeResetTasks.length,
          1,
          "duplicate (generation, revision) task_state before reset must be deduplicated",
        );
        const afterResetTasks = frames
          .slice(resetIdx + 1)
          .filter((f) => f.event === "task_state");
        assert.equal(
          afterResetTasks.length,
          1,
          "Claude live reset must re-emit task_state even when (gen, rev) was unchanged",
        );
      } finally {
        hub.dispose();
      }
    });

    test("lenient UnifiedEventSchema drops only unknown future task.kind, and EndpointManager rewrites JSON + SSE task IDs (1-hop)", async () => {
      // Unknown future `task.kind` on tool_call/tool_result drops only `.task`, never the event.
      const parsedUnknownTask = UnifiedEventSchema.safeParse({
        seq: 5,
        ts: TS,
        type: "tool_result",
        callId: "c-future",
        output: "ok",
        backgrounded: true,
        task: {
          taskId: "cron-9",
          kind: "future_workflow_v9",
          childSessionId: "codex:child-9",
        },
      });
      assert.equal(parsedUnknownTask.success, true);
      if (
        parsedUnknownTask.success &&
        parsedUnknownTask.data.type === "tool_result"
      ) {
        assert.equal(parsedUnknownTask.data.task, undefined);
        assert.equal(parsedUnknownTask.data.backgrounded, true);
      }

      // Valid SessionTaskSnapshotSchema parses cleanly and drops only malformed/future-kind tasks.
      const validSnap = SessionTaskSnapshotSchema.safeParse({
        sessionId: "codex:demo",
        generation: "g-1",
        revision: 3,
        counts: {
          backgroundRunning: 1,
          subagentsRunning: 1,
          unknown: 0,
          evidence: "runtime",
        },
        tasks: [
          makeTask({
            id: "sub-child1",
            kind: "subagent",
            childSessionId: "codex:child-1",
          }),
          {
            id: "future-1",
            kind: "future_kind_v9",
            nativeTaskId: "f1",
            label: "Future",
            state: "running",
            stateEvidence: "runtime",
            capabilities: {
              stop: false,
              readOutput: false,
              openTranscript: false,
            },
          },
        ],
      });
      assert.equal(validSnap.success, true);
      if (validSnap.success) {
        assert.equal(validSnap.data.tasks.length, 1);
        assert.equal(validSnap.data.tasks[0].id, "sub-child1");
        assert.equal(validSnap.data.counts.backgroundRunning, 1);
      }

      // Verify EndpointManager federation rewriting on both JSON snapshot and SSE frames
      // (including 1-hop anti-loop guard stripping already-prefixed `ep:` childSessionIds).
      const peerNodeId = "22222222-2222-4222-8222-222222222222";
      const globalStateMap = new Map<string, unknown>([
        ["agent-maestro.podiumNodeId", "11111111-1111-4111-8111-111111111111"],
        [
          PODIUM_ENDPOINTS_STATE_KEY,
          [
            {
              id: "peer1234",
              name: "Remote Box",
              baseUrl: "http://127.0.0.1:24444",
              nodeId: peerNodeId,
              enabled: true,
              hasApiKey: true,
              secretRef: "sec1",
            },
          ],
        ],
      ]);
      const secretsMap = new Map<string, string>([
        [
          "agent-maestro.endpointApiKey.peer1234.sec1",
          JSON.stringify({
            v: 1,
            baseUrl: "http://127.0.0.1:24444",
            apiKey: "test-remote-admin-key-0123456789",
          }),
        ],
      ]);

      const context = {
        extensionPath: process.cwd(),
        extension: { packageJSON: { version: "3.0.0-test" } },
        subscriptions: [],
        globalState: {
          get: <T>(key: string, def?: T) =>
            (globalStateMap.has(key) ? globalStateMap.get(key) : def) as T,
          update: async (key: string, value: unknown) => {
            globalStateMap.set(key, value);
          },
          keys: () => Array.from(globalStateMap.keys()),
        },
        secrets: {
          get: async (key: string) => secretsMap.get(key),
          store: async (key: string, val: string) => {
            secretsMap.set(key, val);
          },
          delete: async (key: string) => {
            secretsMap.delete(key);
          },
          onDidChange: () => ({ dispose: () => undefined }),
        },
      } as unknown as vscode.ExtensionContext;

      const jsonMock = mock.method(
        transport,
        "safePeerJsonRequest",
        async (input: transport.PeerJsonRequestInput) => {
          const target = normalizeAndValidateEndpointUrl(input.baseUrl);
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
                nodeId: peerNodeId,
                hostname: "remote-box",
                version: "3.0.0",
                platform: "linux",
                pathSeparator: "/",
                protocolVersion: 1,
                authRequired: true,
                features: [...LOCAL_PODIUM_NODE_FEATURES],
              }),
            };
          }
          if (input.path.startsWith("/api/v1/sessions/codex%3Ademo/events")) {
            return {
              target,
              status: 200,
              headers: { "content-type": "application/json" },
              bodyText: JSON.stringify([
                {
                  seq: 1,
                  ts: TS,
                  type: "tool_result",
                  callId: "c-sub",
                  output: "launched",
                  backgrounded: true,
                  task: {
                    taskId: "sub-child1",
                    kind: "subagent",
                    childSessionId: "codex:child-1",
                  },
                },
                {
                  seq: 2,
                  ts: TS,
                  type: "tool_result",
                  callId: "c-loop",
                  output: "nested",
                  task: {
                    taskId: "sub-loop",
                    kind: "subagent",
                    childSessionId: "ep:other:codex:child-2",
                  },
                },
              ]),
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
        async (req: { onFrame: (frame: transport.ParsedSseFrame) => void }) => {
          req.onFrame({
            event: "event",
            id: "1",
            data: JSON.stringify({
              seq: 1,
              ts: TS,
              type: "tool_call",
              callId: "c-sub",
              name: "spawn_agent",
              kind: "subagent",
              status: "running",
              task: {
                taskId: "sub-child1",
                kind: "subagent",
                childSessionId: "codex:child-1",
              },
            }),
          });
          req.onFrame({
            event: "task_state",
            data: JSON.stringify({
              sessionId: "codex:demo",
              generation: "remote-gen",
              revision: 4,
              counts: {
                backgroundRunning: 0,
                subagentsRunning: 1,
                unknown: 0,
                evidence: "runtime",
              },
              tasks: [
                makeTask({
                  id: "sub-child1",
                  kind: "subagent",
                  childSessionId: "codex:child-1",
                }),
                makeTask({
                  id: "sub-loop",
                  kind: "subagent",
                  childSessionId: "ep:nested:codex:child-2",
                }),
              ],
            }),
          });
          req.onFrame({
            event: "replay_complete",
            data: JSON.stringify({ sessionId: "codex:demo", headSeq: 1 }),
          });
        },
      );

      const mgr = new EndpointManager({
        context,
        getAuthRequired: () => true,
        probeErrorFloorMs: 0,
      });
      mgr.resume();

      try {
        // Verify JSON history page rewrites `tool_result.task.childSessionId` and strips nested `ep:`.
        const events = await mgr.proxyGetSessionEventsSnapshot(
          "peer1234",
          "codex:demo",
          0,
          undefined,
          { includeNotices: true },
        );
        assert.equal(Array.isArray(events), true);
        const list = events as UnifiedEvent[];
        const first = list[0] as Extract<UnifiedEvent, { type: "tool_result" }>;
        assert.equal(first.task?.childSessionId, "ep:peer1234:codex:child-1");
        const second = list[1] as Extract<
          UnifiedEvent,
          { type: "tool_result" }
        >;
        assert.equal(
          second.task?.childSessionId,
          undefined,
          "1-hop anti-loop guard must strip already-federated childSessionId",
        );

        // Verify remote SSE rewrites `event.task.childSessionId` AND `task_state`.
        const prepared = await mgr.prepareRemoteSessionStream(
          "peer1234",
          "codex:demo",
        );
        const frames: Array<{ event: string; data: unknown }> = [];
        await mgr.runRemoteSessionStream({
          prepared,
          remoteSessionId: "codex:demo",
          afterSeq: 0,
          includeNotices: true,
          includeSubagentInteractions: true,
          signal: new AbortController().signal,
          emitFrame: (event, data) => frames.push({ event, data }),
        });

        const evFrame = frames.find((f) => f.event === "event");
        assert.ok(evFrame);
        assert.equal(
          (evFrame.data as Extract<UnifiedEvent, { type: "tool_call" }>).task
            ?.childSessionId,
          "ep:peer1234:codex:child-1",
        );

        const taskFrame = frames.find((f) => f.event === "task_state");
        assert.ok(taskFrame, "expected forwarded task_state frame");
        const snap = taskFrame.data as SessionTaskSnapshot;
        assert.equal(snap.sessionId, "ep:peer1234:codex:demo");
        assert.equal(
          snap.tasks.find((t) => t.id === "sub-child1")?.childSessionId,
          "ep:peer1234:codex:child-1",
        );
        assert.equal(
          snap.tasks.find((t) => t.id === "sub-loop")?.childSessionId,
          undefined,
        );
        assert.equal(
          LOCAL_PODIUM_NODE_FEATURES.includes(BACKGROUND_TASKS_V1_FEATURE),
          true,
        );
      } finally {
        await mgr.stop();
        streamMock.mock.restore();
        jsonMock.mock.restore();
      }
    });
  });

  suite(
    "Phase 2 SessionActivitySummary projection & coalesced session_upsert",
    () => {
      test("deriveSessionActivitySummary enforces runtime vs transcript evidence honesty and ignores stale cached runtime counts", () => {
        // Zero everything -> undefined.
        assert.equal(
          deriveSessionActivitySummary(undefined, undefined, 0),
          undefined,
        );
        assert.equal(
          deriveSessionActivitySummary(
            undefined,
            {
              backgroundRunning: 0,
              subagentsRunning: 0,
              unknown: 0,
              evidence: "transcript",
            },
            3,
          ),
          undefined,
          "authoritative projectedCounts with 0 unknown must supersede fallbackDiskUnknown",
        );

        // Disk-only unknown -> transcript evidence, never runtime.
        assert.deepEqual(
          deriveSessionActivitySummary(undefined, undefined, 2),
          {
            backgroundRunning: 0,
            subagentsRunning: 0,
            unknown: 2,
            evidence: "transcript",
          },
        );

        // No live managed runtime -> stale projected runtime counts are ignored.
        assert.deepEqual(
          deriveSessionActivitySummary(undefined, {
            backgroundRunning: 2,
            subagentsRunning: 1,
            unknown: 1,
            evidence: "runtime",
          }),
          {
            backgroundRunning: 0,
            subagentsRunning: 0,
            unknown: 1,
            evidence: "transcript",
          },
        );

        // Live managed runtime counts are authoritative even if projectedCounts lags higher.
        assert.deepEqual(
          deriveSessionActivitySummary(
            {
              backgroundRunning: 1,
              subagentsRunning: 0,
              unknown: 0,
              evidence: "runtime",
            },
            {
              backgroundRunning: 2,
              subagentsRunning: 1,
              unknown: 1,
              evidence: "runtime",
            },
          ),
          {
            backgroundRunning: 1,
            subagentsRunning: 0,
            unknown: 1,
            evidence: "runtime",
          },
        );

        // When live runtime work exists and no cached projection exists yet, ignore
        // fallbackDiskUnknown so a single running task is not double-counted as unknown.
        assert.deepEqual(
          deriveSessionActivitySummary(
            {
              backgroundRunning: 1,
              subagentsRunning: 0,
              unknown: 0,
              evidence: "runtime",
            },
            undefined,
            1,
          ),
          {
            backgroundRunning: 1,
            subagentsRunning: 0,
            unknown: 0,
            evidence: "runtime",
          },
        );
      });

      test("Codex cold listSessions/getSession surfaces disk unknown activity and emits coalesced session_upsert when unknown resolves", async () => {
        await withTempDir("podium-p2-codex-", async (codexHome) => {
          const threadId = "019a0000-0000-7000-8000-000000000201";
          const childId = "019a0000-0000-7000-8000-000000000202";
          const filePath = await writeCodexRollout(codexHome, threadId, {
            title: "Spawn helper",
            cwd: "/workspace/codex-p2",
            extraRecords: [
              {
                timestamp: TS,
                type: "event_msg",
                payload: {
                  type: "item_completed",
                  item: {
                    type: "SubAgentActivity",
                    id: "spawn-1",
                    kind: "started",
                    agent_thread_id: childId,
                    agent_path: "/root/helper",
                  },
                },
              },
            ],
          });

          const { driver } = makeCodexDriver(codexHome);
          const upserts: UnifiedSession[] = [];
          try {
            const coldList = await driver.listSessions();
            const coldRow = coldList.find((s) => s.nativeId === threadId);
            assert.ok(coldRow, "expected cold Codex session in listSessions");
            assert.deepEqual(coldRow.activity, {
              backgroundRunning: 0,
              subagentsRunning: 0,
              unknown: 1,
              evidence: "transcript",
            });

            const coldDetail = await driver.getSession(threadId);
            assert.deepEqual(coldDetail?.activity, {
              backgroundRunning: 0,
              subagentsRunning: 0,
              unknown: 1,
              evidence: "transcript",
            });

            // Watch and append terminal SubAgentActivity -> activity clears via session_upsert.
            driver.startWatching(
              (ev) => {
                if (ev.type === "session_upsert" && ev.session) {
                  upserts.push(ev.session);
                }
              },
              () => undefined,
            );
            // Seed initial watcher state via watchSession + getEvents so the
            // driver emits the initial unknown activity and then clears it when
            // the terminal SubAgentActivity record arrives.
            driver.watchSession(threadId);
            await driver.getEvents(threadId, 0);
            upserts.length = 0;

            await fs.appendFile(
              filePath,
              jsonl({
                timestamp: "2026-12-31T11:14:00.000Z",
                type: "event_msg",
                payload: {
                  type: "item_completed",
                  item: {
                    type: "SubAgentActivity",
                    id: "done-1",
                    kind: "completed",
                    agent_thread_id: childId,
                    agent_path: "/root/helper",
                  },
                },
              }),
              "utf8",
            );
            await driver.getEvents(threadId, 0);
            await waitFor(
              () =>
                upserts.some(
                  (s) => s.nativeId === threadId && s.activity === undefined,
                ),
              1_500,
            );
          } finally {
            driver.stopWatching();
            await driver.dispose();
          }
        });
      });

      test("Claude cold listSessions/getSession surfaces disk unknown activity and clears it after task-notification", async () => {
        await withTempDir("podium-p2-claude-", async (claudeHome) => {
          const sessionId = "claude-p2-cold-1";
          const launchRecords = [
            {
              type: "user",
              uuid: "u-1",
              sessionId,
              cwd: "/workspace/claude-p2",
              timestamp: TS,
              message: { role: "user", content: "Start dev server" },
            },
            {
              type: "assistant",
              uuid: "a-1",
              sessionId,
              cwd: "/workspace/claude-p2",
              timestamp: TS,
              message: {
                role: "assistant",
                content: [
                  {
                    type: "tool_use",
                    id: "toolu_bg1",
                    name: "Bash",
                    input: {
                      command: "npm run dev",
                      run_in_background: true,
                    },
                  },
                ],
              },
            },
            {
              type: "user",
              uuid: "u-2",
              sessionId,
              cwd: "/workspace/claude-p2",
              timestamp: TS,
              message: {
                role: "user",
                content: [
                  {
                    type: "tool_result",
                    tool_use_id: "toolu_bg1",
                    content: "Command running in background with ID: bbg001",
                  },
                ],
              },
              toolUseResult: {
                backgrounded: true,
                backgroundTaskId: "bbg001",
              },
            },
          ];
          const workspaceDir = path.join(claudeHome, "workspace-claude-p2");
          await fs.mkdir(workspaceDir, { recursive: true });
          const filePath = await writeClaudeSession(claudeHome, sessionId, {
            cwd: workspaceDir,
            title: "Start dev server",
          });
          await fs.appendFile(
            filePath,
            jsonl(...launchRecords.slice(1)),
            "utf8",
          );

          const { driver } = makeClaudeDriver(claudeHome);
          const upserts: UnifiedSession[] = [];
          try {
            const coldList = await driver.listSessions();
            const coldRow = coldList.find((s) => s.nativeId === sessionId);
            assert.ok(coldRow, "expected cold Claude session in listSessions");
            assert.deepEqual(coldRow.activity, {
              backgroundRunning: 0,
              subagentsRunning: 0,
              unknown: 1,
              evidence: "transcript",
            });

            const coldDetail = await driver.getSession(sessionId);
            assert.deepEqual(coldDetail?.activity, {
              backgroundRunning: 0,
              subagentsRunning: 0,
              unknown: 1,
              evidence: "transcript",
            });

            driver.startWatching(
              (ev) => {
                if (ev.type === "session_upsert" && ev.session) {
                  upserts.push(ev.session);
                }
              },
              () => undefined,
            );
            await driver.getEvents(sessionId, 0);
            upserts.length = 0;

            await fs.appendFile(
              filePath,
              jsonl({
                type: "user",
                uuid: "u-3",
                sessionId,
                cwd: "/workspace/claude-p2",
                timestamp: "2026-12-31T11:14:00.000Z",
                message: {
                  role: "user",
                  content:
                    "<task-notification><task-id>bbg001</task-id><status>completed</status><summary>dev server stopped</summary></task-notification>",
                },
              }),
              "utf8",
            );
            await driver.getEvents(sessionId, 0);
            await waitFor(
              () =>
                upserts.some(
                  (s) => s.nativeId === sessionId && s.activity === undefined,
                ),
              2_000,
            );
          } finally {
            driver.stopWatching();
            await driver.dispose();
          }
        });
      });

      test("Claude cold bounded-tail scan handles attachment completions, CronCreate timers, non-terminal notices, and isMeta filtering", async () => {
        await withTempDir("podium-p2-claude-scan-", async (claudeHome) => {
          const sid = "claude-p2-cold-scan-1";
          const workspaceDir = path.join(claudeHome, "ws-scan");
          await fs.mkdir(workspaceDir, { recursive: true });
          const filePath = await writeClaudeSession(claudeHome, sid, {
            cwd: workspaceDir,
            title: "Cold scan parity",
          });
          await fs.appendFile(
            filePath,
            jsonl(
              // 1. Background shell completed via mid-turn `type: "attachment"` notice -> resolved (0 unknown).
              {
                type: "assistant",
                uuid: "a-att-1",
                sessionId: sid,
                timestamp: TS,
                message: {
                  role: "assistant",
                  content: [
                    {
                      type: "tool_use",
                      id: "call_att_1",
                      name: "Bash",
                      input: { command: "echo hi", run_in_background: true },
                    },
                  ],
                },
              },
              {
                type: "user",
                uuid: "u-att-1",
                sessionId: sid,
                timestamp: TS,
                toolUseResult: {
                  backgrounded: true,
                  backgroundTaskId: "batt01",
                },
                message: {
                  role: "user",
                  content: [
                    {
                      type: "tool_result",
                      tool_use_id: "call_att_1",
                      content: "Launched batt01",
                    },
                  ],
                },
              },
              {
                type: "attachment",
                uuid: "att-done-1",
                sessionId: sid,
                timestamp: TS,
                attachment: {
                  commandMode: "task-notification",
                  content:
                    "<task-notification><task-id>batt01</task-id><status>completed</status><summary>echo done</summary></task-notification>",
                },
              },
              // 2. CronCreate timer without completion -> counts as 1 unknown.
              {
                type: "assistant",
                uuid: "a-cron-1",
                sessionId: sid,
                timestamp: TS,
                message: {
                  role: "assistant",
                  content: [
                    {
                      type: "tool_use",
                      id: "call_cron_cold",
                      name: "CronCreate",
                      input: { prompt: "Check build", cron: "*/5 * * * *" },
                    },
                  ],
                },
              },
              {
                type: "user",
                uuid: "u-cron-1",
                sessionId: sid,
                timestamp: TS,
                toolUseResult: { id: "cron_cold_1", status: "scheduled" },
                message: {
                  role: "user",
                  content: [
                    {
                      type: "tool_result",
                      tool_use_id: "call_cron_cold",
                      content: "Scheduled cron_cold_1",
                    },
                  ],
                },
              },
              // 3. Background shell that receives a NON-terminal `<task-notification>` -> stays unknown (total 2).
              {
                type: "user",
                uuid: "u-nonterm-1",
                sessionId: sid,
                timestamp: TS,
                toolUseResult: {
                  backgrounded: true,
                  backgroundTaskId: "bnonterm1",
                },
                message: {
                  role: "user",
                  content: [
                    {
                      type: "tool_result",
                      tool_use_id: "call_nonterm_1",
                      content: "Launched bnonterm1",
                    },
                  ],
                },
              },
              {
                type: "user",
                uuid: "u-nonterm-notice",
                sessionId: sid,
                timestamp: TS,
                message: {
                  role: "user",
                  content:
                    "<task-notification><task-id>bnonterm1</task-id><status>running</status><summary>still running</summary></task-notification>",
                },
              },
              // 4. Synthetic isMeta & isCompactSummary user records must be ignored (not added to unknown).
              {
                type: "user",
                uuid: "u-meta-ignored",
                sessionId: sid,
                isMeta: true,
                timestamp: TS,
                toolUseResult: {
                  backgrounded: true,
                  backgroundTaskId: "bmeta99",
                },
                message: {
                  role: "user",
                  content: [
                    {
                      type: "tool_result",
                      tool_use_id: "call_meta_1",
                      content: "Synthetic echo",
                    },
                  ],
                },
              },
              {
                type: "user",
                uuid: "u-compact-ignored",
                sessionId: sid,
                isCompactSummary: true,
                timestamp: TS,
                toolUseResult: {
                  backgrounded: true,
                  backgroundTaskId: "bcomp99",
                },
                message: {
                  role: "user",
                  content: [
                    {
                      type: "tool_result",
                      tool_use_id: "call_comp_1",
                      content: "Compact summary echo",
                    },
                  ],
                },
              },
            ),
            "utf8",
          );

          const { driver } = makeClaudeDriver(claudeHome);
          try {
            const list = await driver.listSessions();
            const row = list.find((s) => s.nativeId === sid);
            assert.deepEqual(row?.activity, {
              backgroundRunning: 0,
              subagentsRunning: 0,
              unknown: 2,
              evidence: "transcript",
            });

            // Delayed `<task-notification>` for a superseded invocation (`call_reused_1`)
            // must NOT clear the newer invocation (`call_reused_2`) from cold `diskUnknownCount`!
            await fs.appendFile(
              filePath,
              jsonl(
                {
                  type: "assistant",
                  uuid: "a-reused-1",
                  sessionId: sid,
                  timestamp: TS,
                  message: {
                    role: "assistant",
                    content: [
                      {
                        type: "tool_use",
                        id: "call_reused_1",
                        name: "Agent",
                        input: {
                          description: "Run 1",
                          run_in_background: true,
                        },
                      },
                    ],
                  },
                },
                {
                  type: "user",
                  uuid: "u-reused-1",
                  sessionId: sid,
                  timestamp: TS,
                  toolUseResult: {
                    status: "async_launched",
                    agentId: "areused01",
                  },
                  message: {
                    role: "user",
                    content: [
                      {
                        type: "tool_result",
                        tool_use_id: "call_reused_1",
                        content: "launched run 1",
                      },
                    ],
                  },
                },
                {
                  type: "assistant",
                  uuid: "a-reused-2",
                  sessionId: sid,
                  timestamp: TS,
                  message: {
                    role: "assistant",
                    content: [
                      {
                        type: "tool_use",
                        id: "call_reused_2",
                        name: "Agent",
                        input: {
                          description: "Run 2",
                          run_in_background: true,
                        },
                      },
                    ],
                  },
                },
                {
                  type: "user",
                  uuid: "u-reused-2",
                  sessionId: sid,
                  timestamp: TS,
                  toolUseResult: {
                    status: "async_launched",
                    agentId: "areused01",
                  },
                  message: {
                    role: "user",
                    content: [
                      {
                        type: "tool_result",
                        tool_use_id: "call_reused_2",
                        content: "launched run 2",
                      },
                    ],
                  },
                },
                {
                  type: "user",
                  uuid: "u-reused-1-delayed",
                  sessionId: sid,
                  timestamp: TS,
                  message: {
                    role: "user",
                    content:
                      "<task-notification><task-id>areused01</task-id><tool-use-id>call_reused_1</tool-use-id><status>completed</status><result>Stale run 1 done</result></task-notification>",
                  },
                },
              ),
              "utf8",
            );
            const listAfterDelayed = await driver.listSessions();
            const rowAfterDelayed = listAfterDelayed.find(
              (s) => s.nativeId === sid,
            );
            assert.deepEqual(rowAfterDelayed?.activity, {
              backgroundRunning: 0,
              subagentsRunning: 0,
              unknown: 3,
              evidence: "transcript",
            });

            // Untargeted (no `<tool-use-id>`) terminal notification followed by
            // its delayed launch `toolUseResult` must stay completed in cold scan
            // (no phantom `unknown` increment), while a genuine subsequent relaunch
            // on a second `callId` must still count as `unknown`.
            await fs.appendFile(
              filePath,
              jsonl(
                {
                  type: "user",
                  uuid: "u-early-notag-done",
                  sessionId: sid,
                  timestamp: TS,
                  message: {
                    role: "user",
                    content:
                      "<task-notification><task-id>aearly01</task-id><status>completed</status><result>Done before toolUseResult</result></task-notification>",
                  },
                },
                {
                  type: "user",
                  uuid: "u-early-notag-launch",
                  sessionId: sid,
                  timestamp: TS,
                  toolUseResult: {
                    status: "async_launched",
                    agentId: "aearly01",
                  },
                  message: {
                    role: "user",
                    content: [
                      {
                        type: "tool_result",
                        tool_use_id: "call_early_1",
                        content: "delayed launch",
                      },
                    ],
                  },
                },
              ),
              "utf8",
            );
            const listAfterEarlyNoTag = await driver.listSessions();
            const rowAfterEarlyNoTag = listAfterEarlyNoTag.find(
              (s) => s.nativeId === sid,
            );
            assert.deepEqual(
              rowAfterEarlyNoTag?.activity,
              {
                backgroundRunning: 0,
                subagentsRunning: 0,
                unknown: 3,
                evidence: "transcript",
              },
              "cold scan must not resurrect a task completed by an untagged notice before its delayed toolUseResult",
            );

            await fs.appendFile(
              filePath,
              jsonl({
                type: "user",
                uuid: "u-early-notag-relaunch",
                sessionId: sid,
                timestamp: TS,
                toolUseResult: {
                  status: "async_launched",
                  agentId: "aearly01",
                },
                message: {
                  role: "user",
                  content: [
                    {
                      type: "tool_result",
                      tool_use_id: "call_early_2",
                      content: "relaunch on new callId",
                    },
                  ],
                },
              }),
              "utf8",
            );
            const listAfterEarlyRelaunch = await driver.listSessions();
            const rowAfterEarlyRelaunch = listAfterEarlyRelaunch.find(
              (s) => s.nativeId === sid,
            );
            assert.deepEqual(
              rowAfterEarlyRelaunch?.activity,
              {
                backgroundRunning: 0,
                subagentsRunning: 0,
                unknown: 4,
                evidence: "transcript",
              },
              "cold scan must still track a genuine relaunch on a distinct callId",
            );

            // Standalone non-terminal `<task-notification>` (both user record and
            // attachment) without an in-window launch record must still surface as
            // `unknown`, while a later non-terminal notice on an already-completed
            // task must NOT reopen it.
            await fs.appendFile(
              filePath,
              jsonl(
                {
                  type: "user",
                  uuid: "u-nonterm-only",
                  sessionId: sid,
                  timestamp: TS,
                  message: {
                    role: "user",
                    content:
                      "<task-notification><task-id>borphan_user</task-id><status>running</status><summary>started before tail window</summary></task-notification>",
                  },
                },
                {
                  type: "attachment",
                  uuid: "att-nonterm-only",
                  sessionId: sid,
                  timestamp: TS,
                  attachment: {
                    commandMode: "task-notification",
                    content:
                      "<task-notification><task-id>borphan_att</task-id><status>running</status><summary>attachment running</summary></task-notification>",
                  },
                },
                {
                  type: "user",
                  uuid: "u-batt01-late-running",
                  sessionId: sid,
                  timestamp: TS,
                  message: {
                    role: "user",
                    content:
                      "<task-notification><task-id>batt01</task-id><status>running</status><summary>late progress on finished task</summary></task-notification>",
                  },
                },
              ),
              "utf8",
            );
            const listAfterOrphanNonterm = await driver.listSessions();
            const rowAfterOrphanNonterm = listAfterOrphanNonterm.find(
              (s) => s.nativeId === sid,
            );
            assert.deepEqual(
              rowAfterOrphanNonterm?.activity,
              {
                backgroundRunning: 0,
                subagentsRunning: 0,
                unknown: 6,
                evidence: "transcript",
              },
              "cold scan must track standalone non-terminal notices while preserving already-completed tasks",
            );
          } finally {
            await driver.dispose();
          }
        });
      });

      test("Claude disk supersede preserves unrelated count-only subagents and reused-ID background_tasks_changed Delete guard", async () => {
        await withTempDir("podium-p2-claude-del-guard-", async (claudeHome) => {
          const sid = "claude-p2-del-guard-1";
          const workspaceDir = path.join(claudeHome, "ws-del-guard");
          await fs.mkdir(workspaceDir, { recursive: true });
          const sessionFile = await writeClaudeSession(claudeHome, sid, {
            cwd: workspaceDir,
            title: "Delete guard safety",
          });

          const { driver, transports } = makeClaudeDriver(claudeHome, {
            createTransport: () => new ScriptedClaudeTransport(),
          });
          try {
            // Turn 1: launch tracked subagent A (`a100001`), then turn finishes idle.
            // Use future-safe timestamps anchored to `now + 10s` so disk `turn_duration`
            // is strictly newer than `sendMessage`'s `liveBgEvidenceWatermarkMs`.
            const t0 = Date.now() + 10_000;
            const iso = (offsetMs: number) =>
              new Date(t0 + offsetMs).toISOString();
            await driver.sendMessage(sid, { text: "Launch agent A" });
            const transport = transports[0];
            assert.ok(transport);
            transport.emit({
              type: "system",
              subtype: "task_started",
              task_id: "a100001",
              tool_use_id: "call_agent_a",
              task_type: "local_agent",
              description: "Agent A",
              start_time: t0,
            });
            transport.emit({
              type: "result",
              subtype: "success",
              is_error: false,
            });
            await waitFor(
              () =>
                driver.getCachedTaskSnapshot(sid)?.counts.subagentsRunning ===
                1,
            );

            // Disk records: Agent A completed at t0 + 5s (stdout completion missed),
            // and a newer turn_duration at t0 + 10s reports pendingBackgroundAgentCount: 1
            // for an unrelated untracked subagent B.
            await fs.appendFile(
              sessionFile,
              jsonl(
                {
                  type: "assistant",
                  uuid: "a-guard-1",
                  sessionId: sid,
                  timestamp: iso(0),
                  message: {
                    role: "assistant",
                    content: [
                      {
                        type: "tool_use",
                        id: "call_agent_a",
                        name: "Agent",
                        input: {
                          description: "Agent A",
                          run_in_background: true,
                        },
                      },
                    ],
                  },
                },
                {
                  type: "user",
                  uuid: "u-guard-1",
                  sessionId: sid,
                  timestamp: iso(1_000),
                  toolUseResult: {
                    status: "async_launched",
                    agentId: "a100001",
                  },
                  message: {
                    role: "user",
                    content: [
                      {
                        type: "tool_result",
                        tool_use_id: "call_agent_a",
                        content: "launched A",
                      },
                    ],
                  },
                },
                {
                  type: "user",
                  uuid: "u-guard-a-done",
                  sessionId: sid,
                  timestamp: iso(5_000),
                  message: {
                    role: "user",
                    content:
                      "<task-notification><task-id>a100001</task-id><tool-use-id>call_agent_a</tool-use-id><status>completed</status><result>A finished</result></task-notification>",
                  },
                },
                {
                  type: "system",
                  subtype: "turn_duration",
                  uuid: "td-guard-b",
                  sessionId: sid,
                  timestamp: iso(10_000),
                  durationMs: 1000,
                  pendingBackgroundAgentCount: 1,
                },
              ),
              "utf8",
            );
            const snapWithB = await driver.refreshTaskSnapshot(sid);
            assert.equal(
              snapWithB?.tasks.find((t) => t.id === "sub-a100001")?.state,
              "completed",
            );
            assert.equal(
              snapWithB?.counts.subagentsRunning,
              1,
              "Agent B's newer pendingBackgroundAgentCount must survive Agent A's earlier disk completion",
            );
            const sessionWithB = await driver.getSession(sid);
            assert.equal(sessionWithB?.activity?.subagentsRunning, 1);
            await assert.rejects(
              () => driver.deleteSession(sid),
              (err: unknown) =>
                err instanceof AgentControlError &&
                err.code === "background_tasks_running",
              "unconfirmed deleteSession must still block while count-only Agent B is active",
            );

            // Now clear Agent B via empty `background_tasks_changed`, then relaunch the
            // SAME finished ID `a100001` via `background_tasks_changed` (no `task_started` yet).
            transport.emit({
              type: "system",
              subtype: "background_tasks_changed",
              tasks: [],
              timestamp: iso(20_000),
            });
            await waitFor(
              () =>
                driver.getCachedTaskSnapshot(sid)?.counts.subagentsRunning ===
                0,
            );
            transport.emit({
              type: "system",
              subtype: "background_tasks_changed",
              tasks: [
                {
                  task_id: "a100001",
                  task_type: "local_agent",
                  description: "Agent A relaunch",
                  start_time: t0 + 30_000,
                },
              ],
              timestamp: iso(30_000),
            });
            await waitFor(
              () =>
                driver.getCachedTaskSnapshot(sid)?.counts.subagentsRunning ===
                1,
            );
            const sessionAfterRelaunch = await driver.getSession(sid);
            assert.equal(
              sessionAfterRelaunch?.activity?.subagentsRunning,
              1,
              "reused task ID relaunched via background_tasks_changed must report running",
            );
            // Relaunched task must NOT inherit Run 1's superseded `originCallId`.
            const relaunchedTask = driver
              .getCachedTaskSnapshot(sid)
              ?.tasks.find((t) => t.id === "sub-a100001");
            assert.equal(
              relaunchedTask?.originCallId,
              undefined,
              "relaunched task without task_started must not inherit previous invocation's originCallId",
            );
            // A delayed disk `<task-notification>` for Run 1 (`call_agent_a`) with a
            // later timestamp MUST NOT retire the relaunched task before its new callId arrives!
            await fs.appendFile(
              sessionFile,
              jsonl({
                type: "user",
                uuid: "u-guard-a-delayed-run1",
                sessionId: sid,
                timestamp: iso(35_000),
                message: {
                  role: "user",
                  content:
                    "<task-notification><task-id>a100001</task-id><tool-use-id>call_agent_a</tool-use-id><status>completed</status><result>Delayed Run 1 echo</result></task-notification>",
                },
              }),
              "utf8",
            );
            const snapAfterDelayedRun1 = await driver.refreshTaskSnapshot(sid);
            assert.equal(
              snapAfterDelayedRun1?.counts.subagentsRunning,
              1,
              "delayed disk completion for superseded call_agent_a must not retire relaunched a100001",
            );
            await assert.rejects(
              () => driver.deleteSession(sid),
              (err: unknown) =>
                err instanceof AgentControlError &&
                err.code === "background_tasks_running",
              "unconfirmed deleteSession must block when a finished task ID is relaunched via background_tasks_changed",
            );

            // Late buffered `background_tasks_changed` predating completion must NOT
            // revive a completed task or supersede its own delayed `task_notification`.
            transport.emit({
              type: "system",
              subtype: "task_started",
              task_id: "a100001",
              tool_use_id: "call_agent_a_2",
              task_type: "local_agent",
              description: "Agent A run 2",
              start_time: t0 + 30_000,
            });
            transport.emit({
              type: "system",
              subtype: "task_updated",
              task_id: "a100001",
              patch: { status: "completed", end_time: t0 + 40_000 },
            });
            await waitFor(
              () =>
                driver.getCachedTaskSnapshot(sid)?.counts.subagentsRunning ===
                0,
            );
            // Older buffered list with `start_time <= endedAt` -> ignored (stays completed).
            transport.emit({
              type: "system",
              subtype: "background_tasks_changed",
              tasks: [
                {
                  task_id: "a100001",
                  task_type: "local_agent",
                  description: "Agent A run 2",
                  start_time: t0 + 30_000,
                },
              ],
              timestamp: iso(31_000),
            });
            await sleep(20);
            assert.equal(
              driver.getCachedTaskSnapshot(sid)?.counts.subagentsRunning,
              0,
              "late buffered background_tasks_changed with start_time <= endedAt must not revive completed task",
            );
            // Unstamped late list followed by the run's own `task_notification` -> notification still accepted!
            transport.emit({
              type: "system",
              subtype: "background_tasks_changed",
              tasks: [
                {
                  task_id: "a100001",
                  task_type: "local_agent",
                  description: "Agent A run 2",
                },
              ],
            });
            await waitFor(
              () =>
                driver.getCachedTaskSnapshot(sid)?.counts.subagentsRunning ===
                1,
            );
            transport.emit({
              type: "system",
              subtype: "task_notification",
              task_id: "a100001",
              tool_use_id: "call_agent_a_2",
              status: "completed",
              summary: "Agent A run 2 finished",
            });
            await waitFor(
              () =>
                driver.getCachedTaskSnapshot(sid)?.counts.subagentsRunning ===
                0,
            );

            // Unstamped disk `<task-notification>` right after a newer `turn_duration`
            // must NOT inherit the fallback timestamp to decrement an unrelated count-only subagent C!
            await driver.sendMessage(sid, {
              text: "Turn 2 with unstamped notice",
            });
            transport.emit({
              type: "system",
              subtype: "task_started",
              task_id: "a200002",
              tool_use_id: "call_agent_c_old",
              task_type: "local_agent",
              description: "Agent Old",
              start_time: t0 + 50_000,
            });
            transport.emit({
              type: "result",
              subtype: "success",
              is_error: false,
            });
            await waitFor(
              () =>
                driver.getCachedTaskSnapshot(sid)?.counts.subagentsRunning ===
                1,
            );
            // First append a newer `turn_duration` (pendingBackgroundAgentCount: 1 at t0 + 60s),
            // poll so `pendingBackgroundAgentCount === 1`, then append an UNSTAMPED disk
            // `<task-notification>` for `a200002` (missing `timestamp`, so normalizer falls back to t0 + 60s).
            await fs.appendFile(
              sessionFile,
              jsonl(
                {
                  type: "assistant",
                  uuid: "a-unstamped-1",
                  sessionId: sid,
                  timestamp: iso(50_000),
                  message: {
                    role: "assistant",
                    content: [
                      {
                        type: "tool_use",
                        id: "call_agent_c_old",
                        name: "Agent",
                        input: {
                          description: "Agent Old",
                          run_in_background: true,
                        },
                      },
                    ],
                  },
                },
                {
                  type: "user",
                  uuid: "u-unstamped-1",
                  sessionId: sid,
                  timestamp: iso(51_000),
                  toolUseResult: {
                    status: "async_launched",
                    agentId: "a200002",
                  },
                  message: {
                    role: "user",
                    content: [
                      {
                        type: "tool_result",
                        tool_use_id: "call_agent_c_old",
                        content: "launched old",
                      },
                    ],
                  },
                },
                {
                  type: "system",
                  subtype: "turn_duration",
                  uuid: "td-unstamped-c",
                  sessionId: sid,
                  timestamp: iso(60_000),
                  durationMs: 1000,
                  pendingBackgroundAgentCount: 1,
                },
              ),
              "utf8",
            );
            await driver.refreshTaskSnapshot(sid);
            await fs.appendFile(
              sessionFile,
              jsonl({
                type: "user",
                uuid: "u-unstamped-done",
                sessionId: sid,
                // Intentionally NO `timestamp` field!
                message: {
                  role: "user",
                  content:
                    "<task-notification><task-id>a200002</task-id><tool-use-id>call_agent_c_old</tool-use-id><status>completed</status><result>Old finished without timestamp</result></task-notification>",
                },
              }),
              "utf8",
            );
            const snapAfterUnstamped = await driver.refreshTaskSnapshot(sid);
            assert.equal(
              snapAfterUnstamped?.counts.subagentsRunning,
              1,
              "unstamped disk completion must not use normalizer fallback timestamp to decrement pendingBackgroundAgentCount",
            );
            await assert.rejects(
              () => driver.deleteSession(sid),
              (err: unknown) =>
                err instanceof AgentControlError &&
                err.code === "background_tasks_running",
              "unconfirmed deleteSession must stay blocked after unstamped disk completion when pendingBackgroundAgentCount > 0",
            );
          } finally {
            await driver.dispose();
          }
        });
      });

      test("Claude emits clearing session_upsert after stopWatching -> startWatching reconnect when runtime task completes with no intervening upsert", async () => {
        await withTempDir("podium-p2-claude-reconn-", async (claudeHome) => {
          const sid = "claude-p2-reconn-1";
          const workspaceDir = path.join(claudeHome, "ws-reconn");
          await fs.mkdir(workspaceDir, { recursive: true });
          await writeClaudeSession(claudeHome, sid, {
            cwd: workspaceDir,
            title: "Reconnect clear",
          });

          const { driver, transports } = makeClaudeDriver(claudeHome, {
            createTransport: () => new ScriptedClaudeTransport(),
          });
          const upserts: UnifiedSession[] = [];
          try {
            driver.startWatching(
              (ev) => {
                if (ev.type === "session_upsert" && ev.session) {
                  upserts.push(ev.session);
                }
              },
              () => undefined,
            );
            await driver.sendMessage(sid, { text: "Start long job" });
            const transport = transports[0];
            assert.ok(transport);
            transport.emit({
              type: "system",
              subtype: "task_started",
              task_id: "breconn01",
              tool_use_id: "call_reconn_1",
              task_type: "local_bash",
              description: "sleep 30",
            });
            await waitFor(
              () =>
                driver.getCachedTaskSnapshot(sid)?.counts.backgroundRunning ===
                1,
            );

            // Disconnect watcher (clears lastEmittedActivityBySession) and reconnect.
            driver.stopWatching();
            upserts.length = 0;
            driver.startWatching(
              (ev) => {
                if (ev.type === "session_upsert" && ev.session) {
                  upserts.push(ev.session);
                }
              },
              () => undefined,
            );
            // Initial list returns active runtime count; no upsert has set baseline yet.
            const listed = await driver.listSessions();
            const row = listed.find((s) => s.nativeId === sid);
            assert.equal(row?.activity?.backgroundRunning, 1);

            // Task finishes with no intervening upsert -> clearing session_upsert MUST still fire.
            transport.emit({
              type: "system",
              subtype: "task_notification",
              task_id: "breconn01",
              tool_use_id: "call_reconn_1",
              status: "completed",
              summary: "sleep done",
            });
            await waitFor(
              () =>
                upserts.some(
                  (s) => s.nativeId === sid && s.activity === undefined,
                ),
              2_000,
            );
          } finally {
            driver.stopWatching();
            await driver.dispose();
          }
        });
      });

      test("Antigravity cancelled shell does not leak cancellation onto a reused task ID after transcript reset", async () => {
        await withTempDir("podium-p2-agy-reset-", async (rootDir) => {
          const agyHome = path.join(rootDir, ".gemini", "antigravity-cli");
          const workspaceDir = path.join(rootDir, "workspace");
          await fs.mkdir(workspaceDir, { recursive: true });
          const agyId = "33333333-3333-4333-8333-333333333301";
          await seedAgyManagedSession(agyHome, agyId);
          const transcriptPath = path.join(
            agyHome,
            "brain",
            agyId,
            ".system_generated",
            "logs",
            "transcript.jsonl",
          );
          const { driver, transports } = makeAgyDriver(agyHome, {
            getHomeDir: () => rootDir,
            fetchAcpSessionList: async () => [
              { sessionId: agyId, cwd: workspaceDir, title: "Agy reset test" },
            ],
            createTransport: () => new ScriptedAcpTransport({ pid: 7301 }),
          });
          try {
            await driver.sendMessage(agyId, { text: "Run first shell" });
            assert.equal(transports.length, 1);
            await fs.appendFile(
              transcriptPath,
              jsonl(
                {
                  step_index: 10,
                  source: "MODEL",
                  type: "PLANNER_RESPONSE",
                  status: "DONE",
                  created_at: "2026-12-31T12:00:00Z",
                  tool_calls: [
                    {
                      id: "call-agy-1",
                      name: "run_command",
                      args: { CommandLine: "sleep 60", WaitMsBeforeAsync: 500 },
                    },
                  ],
                },
                {
                  step_index: 11,
                  source: "MODEL",
                  type: "GENERIC",
                  status: "RUNNING",
                  created_at: "2026-12-31T12:00:01Z",
                  tool_call_id: "call-agy-1",
                  content: `Tool is running as a background task with task id: ${agyId}/task-11\nTask Description: first shell`,
                },
              ),
              "utf8",
            );
            await driver.refreshTaskSnapshot(agyId);
            assert.equal(
              driver.getCachedTaskSnapshot(agyId)?.counts.backgroundRunning,
              1,
            );

            // Interrupt kills shell-task-11 -> projected as cancelled.
            const interruptPromise = driver.interruptTurn(agyId);
            transports[0].resolvePrompt("cancelled");
            await interruptPromise;
            const afterCancel = await driver.refreshTaskSnapshot(agyId);
            assert.equal(
              afterCancel?.tasks.find((t) => t.id === "shell-task-11")?.state,
              "cancelled",
            );

            // Switching from compact `transcript.jsonl` to full `transcript_full.jsonl`
            // containing the SAME invocation MUST retain the cancelled state!
            const fullTranscriptPath = path.join(
              path.dirname(transcriptPath),
              "transcript_full.jsonl",
            );
            const compactContent = await fs.readFile(transcriptPath, "utf8");
            await fs.writeFile(fullTranscriptPath, compactContent, "utf8");
            const afterSourceSwitch = await driver.refreshTaskSnapshot(agyId);
            assert.equal(
              afterSourceSwitch?.tasks.find((t) => t.id === "shell-task-11")
                ?.state,
              "cancelled",
              "compact-to-full transcript source switch for the same invocation must retain cancelled state",
            );

            // Replace/truncate transcript reusing task-11 on a brand-new invocation
            // (remove compact fallback so the shorter full transcript is accepted as
            // an authoritative reset) -> MUST NOT inherit prior cancelled state.
            await fs.unlink(transcriptPath);
            await fs.writeFile(
              fullTranscriptPath,
              jsonl(
                {
                  step_index: 10,
                  source: "MODEL",
                  type: "PLANNER_RESPONSE",
                  status: "DONE",
                  created_at: "2026-12-31T12:05:00Z",
                  tool_calls: [
                    {
                      id: "call-agy-2",
                      name: "run_command",
                      args: { CommandLine: "sleep 99", WaitMsBeforeAsync: 500 },
                    },
                  ],
                },
                {
                  step_index: 11,
                  source: "MODEL",
                  type: "GENERIC",
                  status: "RUNNING",
                  created_at: "2026-12-31T12:05:01Z",
                  tool_call_id: "call-agy-2",
                  content: `Tool is running as a background task with task id: ${agyId}/task-11\nTask Description: second shell`,
                },
              ),
              "utf8",
            );
            const afterReset = await driver.refreshTaskSnapshot(agyId);
            const reused = afterReset?.tasks.find(
              (t) => t.id === "shell-task-11",
            );
            assert.ok(reused);
            assert.notEqual(
              reused.state,
              "cancelled",
              "reused task-11 after transcript reset must not inherit earlier cancellation",
            );
          } finally {
            await driver.dispose();
          }
        });
      });

      test("Copilot & Antigravity cold listSessions expose transcript unknown activity without claiming runtime evidence", async () => {
        await withTempDir("podium-p2-acp-", async (root) => {
          const copilotHome = path.join(root, "copilot");
          const agyHome = path.join(root, "agy");
          const copilotId = "11111111-1111-4111-8111-111111111201";
          const agyId = "22222222-2222-4222-8222-222222222201";

          const copilotWs = path.join(root, "ws-copilot-p2");
          await fs.mkdir(copilotWs, { recursive: true });
          const copilotSessionDir = await seedCopilotSession(
            copilotHome,
            copilotId,
            copilotWs,
          );
          await fs.appendFile(
            path.join(copilotSessionDir, "events.jsonl"),
            jsonl({
              type: "subagent.started",
              timestamp: TS,
              data: {
                toolCallId: "tc-sub-1",
                agentName: "explorer",
                agentDisplayName: "Explorer",
              },
            }),
            "utf8",
          );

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
                step_index: 10,
                source: "MODEL",
                type: "PLANNER_RESPONSE",
                status: "DONE",
                created_at: TS,
                tool_calls: [
                  {
                    id: "tc-agy-bg-1",
                    name: "run_command",
                    args: { CommandLine: "sleep 60", WaitMsBeforeAsync: 500 },
                  },
                ],
              },
              {
                step_index: 11,
                source: "MODEL",
                type: "GENERIC",
                status: "RUNNING",
                created_at: TS,
                content: `Tool is running as a background task with task id: ${agyId}/task-12\nTask Description: sleep 60`,
              },
            ),
            "utf8",
          );

          const { driver: copilotDriver } = makeCopilotDriver(copilotHome);
          const { driver: agyDriver } = makeAgyDriver(agyHome);
          try {
            const copilotSessions = await copilotDriver.listSessions();
            const copilotRow = copilotSessions.find(
              (s) => s.nativeId === copilotId,
            );
            assert.deepEqual(copilotRow?.activity, {
              backgroundRunning: 0,
              subagentsRunning: 0,
              unknown: 1,
              evidence: "transcript",
            });

            const agySessions = await agyDriver.listSessions();
            const agyRow = agySessions.find((s) => s.nativeId === agyId);
            assert.deepEqual(agyRow?.activity, {
              backgroundRunning: 0,
              subagentsRunning: 0,
              unknown: 1,
              evidence: "transcript",
            });
          } finally {
            await copilotDriver.dispose();
            await agyDriver.dispose();
          }
        });
      });

      test("EndpointManager federation preserves session.activity on list and session_upsert", async () => {
        const peerNodeId = "33333333-3333-4333-8333-333333333333";
        const globalStateMap = new Map<string, unknown>([
          [
            "agent-maestro.podiumNodeId",
            "11111111-1111-4111-8111-111111111111",
          ],
          [
            PODIUM_ENDPOINTS_STATE_KEY,
            [
              {
                id: "peer5678",
                name: "Workstation",
                baseUrl: "http://127.0.0.1:25555",
                nodeId: peerNodeId,
                enabled: true,
                hasApiKey: true,
                secretRef: "sec2",
              },
            ],
          ],
        ]);
        const secretsMap = new Map<string, string>([
          [
            "agent-maestro.endpointApiKey.peer5678.sec2",
            JSON.stringify({
              v: 1,
              baseUrl: "http://127.0.0.1:25555",
              apiKey: "test-remote-admin-key-9876543210",
            }),
          ],
        ]);
        const context = {
          extensionPath: process.cwd(),
          extension: { packageJSON: { version: "3.0.0-test" } },
          subscriptions: [],
          globalState: {
            get: <T>(key: string, def?: T) =>
              (globalStateMap.has(key) ? globalStateMap.get(key) : def) as T,
            update: async (key: string, value: unknown) => {
              globalStateMap.set(key, value);
            },
            keys: () => Array.from(globalStateMap.keys()),
          },
          secrets: {
            get: async (key: string) => secretsMap.get(key),
            store: async (key: string, val: string) => {
              secretsMap.set(key, val);
            },
            delete: async (key: string) => {
              secretsMap.delete(key);
            },
            onDidChange: () => ({ dispose: () => undefined }),
          },
        } as unknown as vscode.ExtensionContext;

        const remoteSession = makeSession({
          id: "codex:remote-bg",
          nativeId: "remote-bg",
          activity: {
            backgroundRunning: 1,
            subagentsRunning: 2,
            unknown: 1,
            evidence: "runtime",
          },
        });
        const jsonMock = mock.method(
          transport,
          "safePeerJsonRequest",
          async (input: transport.PeerJsonRequestInput) => {
            const target = normalizeAndValidateEndpointUrl(input.baseUrl);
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
                  nodeId: peerNodeId,
                  hostname: "workstation",
                  version: "3.0.0",
                  platform: "linux",
                  pathSeparator: "/",
                  protocolVersion: 1,
                  authRequired: true,
                  features: [...LOCAL_PODIUM_NODE_FEATURES],
                }),
              };
            }
            if (input.path.startsWith("/api/v1/sessions/codex%3Aremote-bg")) {
              return {
                target,
                status: 200,
                headers: { "content-type": "application/json" },
                bodyText: JSON.stringify(remoteSession),
              };
            }
            if (input.path.startsWith("/api/v1/sessions")) {
              return {
                target,
                status: 200,
                headers: { "content-type": "application/json" },
                bodyText: JSON.stringify([remoteSession]),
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
          async () => undefined,
        );

        const mgr = new EndpointManager({
          context,
          getAuthRequired: () => true,
          probeErrorFloorMs: 0,
        });
        mgr.resume();
        try {
          const fetched = await mgr.proxyGetSession(
            "peer5678",
            "codex:remote-bg",
            false,
            { includeSubagentInteractions: true },
          );
          assert.ok(fetched, "expected federated session detail");
          assert.equal(fetched.id, "ep:peer5678:codex:remote-bg");
          assert.deepEqual(fetched.activity, remoteSession.activity);
        } finally {
          await mgr.stop();
          streamMock.mock.restore();
          jsonMock.mock.restore();
        }
      });
    },
  );
});
