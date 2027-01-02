import { OpenAPIHono } from "@hono/zod-openapi";
import * as assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as sqlite from "node:sqlite";
import { mock } from "node:test";
import * as vscode from "vscode";

import {
  READ_ONLY_SUBAGENT_CAPABILITIES,
  SUBAGENT_LIST_LIMIT,
} from "../../agents/backgroundTasks";
import type { AgentDriver } from "../../agents/driver";
import { AgyDriver } from "../../agents/drivers/agyDriver";
import {
  ClaudeDriver,
  ClaudeTranscriptNormalizer,
} from "../../agents/drivers/claudeDriver";
import {
  CodexDriver,
  CodexRolloutNormalizer,
} from "../../agents/drivers/codexDriver";
import {
  CopilotDriver,
  normalizeCopilotChildEventLine,
} from "../../agents/drivers/copilotDriver";
import { SessionHub } from "../../agents/sessionHub";
import { isConfirmedSubagentSession } from "../../agents/sessionSemantics";
import { TurnJournal } from "../../agents/turnJournal";
import {
  AgentControlError,
  type SessionDelta,
  type SessionStreamEvent,
  type UnifiedEvent,
  type UnifiedSession,
} from "../../agents/types";
import {
  BACKGROUND_TASKS_V1_FEATURE,
  EndpointManager,
  LOCAL_PODIUM_NODE_FEATURES,
  SUBAGENT_TRANSCRIPTS_V1_FEATURE,
} from "../../server/endpoints/endpointManager";
import * as transport from "../../server/endpoints/safePeerTransport";
import { normalizeAndValidateEndpointUrl } from "../../server/endpoints/urlSafety";
import { registerPodiumRoutes } from "../../server/routes/podiumRoutes";
import { PODIUM_ENDPOINTS_STATE_KEY } from "../../utils/constant";
import { localRequest } from "../server/localRequest";
import { sleep } from "./acpTestFixtures";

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

function makeParentSession(
  overrides: Partial<UnifiedSession> = {},
): UnifiedSession {
  return {
    id: "codex:parent-1",
    agentId: "codex",
    nativeId: "parent-1",
    title: "Parent session",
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
      forkSession: true,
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
        // Keep raw string when not JSON.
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
      const outcome = await Promise.race([
        reader.read().then((r) => ({ ...r, timedOut: false as const })),
        new Promise<{ value?: Uint8Array; done: boolean; timedOut: true }>(
          (resolve) =>
            setTimeout(
              () => resolve({ done: false, timedOut: true }),
              remaining,
            ),
        ),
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

function createFakeExtensionContext(
  initialNodeId: string,
  extraGlobal?: Record<string, unknown>,
  extraSecrets?: Record<string, string>,
): vscode.ExtensionContext {
  const globalStore = new Map<string, unknown>([
    ["agent-maestro.podiumNodeId", initialNodeId],
    ...Object.entries(extraGlobal ?? {}),
  ]);
  const secretStore = new Map<string, string>(
    Object.entries(extraSecrets ?? {}),
  );
  return {
    extensionPath: process.cwd(),
    extension: { packageJSON: { version: "3.0.0-test" } },
    subscriptions: [],
    globalState: {
      get: <T>(key: string, def?: T) =>
        (globalStore.has(key) ? globalStore.get(key) : def) as T,
      update: async (key: string, value: unknown) => {
        globalStore.set(key, value);
      },
      keys: () => Array.from(globalStore.keys()),
    },
    secrets: {
      get: async (key: string) => secretStore.get(key),
      store: async (key: string, val: string) => {
        secretStore.set(key, val);
      },
      delete: async (key: string) => {
        secretStore.delete(key);
      },
      onDidChange: () => ({ dispose: () => undefined }),
    },
  } as unknown as vscode.ExtensionContext;
}

async function writeRawCodexRollout(
  codexHome: string,
  nativeId: string,
  records: unknown[],
): Promise<string> {
  const dir = path.join(codexHome, "sessions", "2026", "12", "31");
  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(
    dir,
    `rollout-2026-12-31T12-00-00-${nativeId}.jsonl`,
  );
  await fs.writeFile(filePath, jsonl(...records), "utf8");
  return filePath;
}

suite("Phase 3 Subagent Child Drill-Down & Show Subagents", () => {
  suite("CodexDriver child rollout reader & lineage", () => {
    test("skips inherited parent prefix before subagent_history_start_ordinal and supports rollouts without ordinal", async () => {
      await withTempDir("am-p3-codex-", async (tmpDir) => {
        const parentId = "parent-thread-1";
        const childWithOrd = "child-with-ord";
        const childNoOrd = "child-no-ord";

        await writeRawCodexRollout(tmpDir, parentId, [
          {
            timestamp: "2026-12-31T12:00:00.000Z",
            type: "session_meta",
            payload: {
              id: parentId,
              cwd: "/workspace/demo",
              source: "cli",
            },
          },
          {
            timestamp: "2026-12-31T12:00:01.000Z",
            type: "event_msg",
            payload: {
              type: "item_completed",
              item: {
                type: "UserMessage",
                id: "p-u1",
                content: [{ type: "text", text: "Parent prompt" }],
              },
            },
          },
          {
            timestamp: "2026-12-31T12:00:02.000Z",
            type: "event_msg",
            payload: {
              type: "item_completed",
              item: {
                type: "SubAgentActivity",
                id: "spawn-1",
                kind: "started",
                agent_thread_id: childWithOrd,
                agent_path: "/root/reviewer",
              },
            },
          },
        ]);

        await writeRawCodexRollout(tmpDir, childWithOrd, [
          {
            timestamp: "2026-12-31T12:00:02.000Z",
            type: "session_meta",
            payload: {
              id: childWithOrd,
              cwd: "/workspace/demo",
              forked_from_id: parentId,
              subagent_history_start_ordinal: 2,
              source: {
                subagent: {
                  thread_spawn: {
                    parent_thread_id: parentId,
                    depth: 1,
                    agent_nickname: "Hubble",
                    agent_role: "reviewer",
                    agent_path: "/root/reviewer",
                  },
                },
              },
            },
          },
          {
            timestamp: "2026-12-31T12:00:00.500Z",
            ordinal: 0,
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "Inherited parent msg 0" }],
            },
          },
          {
            timestamp: "2026-12-31T12:00:01.000Z",
            ordinal: 1,
            type: "response_item",
            payload: {
              type: "message",
              role: "assistant",
              content: [
                { type: "output_text", text: "Inherited parent reply 1" },
              ],
            },
          },
          {
            timestamp: "2026-12-31T12:00:03.000Z",
            ordinal: 2,
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "Child own prompt" }],
            },
          },
          {
            timestamp: "2026-12-31T12:00:04.000Z",
            ordinal: 3,
            type: "response_item",
            payload: {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "Child own answer" }],
            },
          },
        ]);

        const childNoOrdPath = await writeRawCodexRollout(tmpDir, childNoOrd, [
          {
            timestamp: "2026-12-31T12:00:05.000Z",
            type: "session_meta",
            payload: {
              id: childNoOrd,
              cwd: "/workspace/demo",
              source: {
                subagent: {
                  thread_spawn: {
                    parent_thread_id: parentId,
                    depth: 1,
                    agent_nickname: "Kepler",
                  },
                },
              },
            },
          },
          {
            timestamp: "2026-12-31T12:00:06.000Z",
            type: "event_msg",
            payload: {
              type: "item_completed",
              item: {
                type: "UserMessage",
                id: "c2-u1",
                content: [{ type: "text", text: "Kepler prompt" }],
              },
            },
          },
        ]);

        const driver = new CodexDriver({
          getCodexHome: () => tmpDir,
          checkCliAvailable: async () => true,
        });
        try {
          const parents = await driver.listSessions(20);
          assert.deepEqual(
            parents.map((s) => s.nativeId),
            [parentId],
          );

          const children = await driver.listSubagentSessions(
            new Set([parentId]),
            10,
          );
          assert.equal(children.length, 2);
          const hubble = children.find((c) => c.nativeId === childWithOrd);
          assert.ok(hubble);
          assert.equal(hubble.source, "subagent");
          assert.equal(hubble.forkedFrom, undefined);
          assert.deepEqual(
            hubble.capabilities,
            READ_ONLY_SUBAGENT_CAPABILITIES,
          );
          assert.deepEqual(hubble.lineage, {
            parentSessionId: `codex:${parentId}`,
            relation: "subagent",
            taskId: `sub-${childWithOrd}`,
            label: "Hubble (/root/reviewer)",
            agentPath: "/root/reviewer",
            depth: 1,
          });

          const hubbleEvents = await driver.getTaskEvents(
            parentId,
            `sub-${childWithOrd}`,
          );
          assert.ok(hubbleEvents);
          const texts = hubbleEvents
            .filter(
              (e): e is Extract<UnifiedEvent, { text: string }> =>
                "text" in e && typeof e.text === "string",
            )
            .map((e) => e.text);
          assert.ok(
            !texts.some((t) => t.includes("Inherited parent")),
            `expected inherited prefix skipped, got: ${JSON.stringify(texts)}`,
          );
          assert.deepEqual(texts, ["Child own prompt", "Child own answer"]);

          const keplerEvents = await driver.getTaskEvents(
            parentId,
            `sub-${childNoOrd}`,
          );
          assert.ok(keplerEvents);
          assert.equal(keplerEvents.length, 1);
          assert.equal(keplerEvents[0].type, "user_message");

          // Verify subscribeTaskEvents receives live appended events.
          const liveReceived: SessionStreamEvent[] = [];
          driver.startWatching(
            () => undefined,
            () => undefined,
          );
          const unsub = await driver.subscribeTaskEvents(
            parentId,
            `sub-${childNoOrd}`,
            (ev) => liveReceived.push(ev),
          );
          assert.ok(unsub, "expected child subscription");
          try {
            await fs.appendFile(
              childNoOrdPath,
              jsonl({
                timestamp: "2026-12-31T12:00:08.000Z",
                type: "event_msg",
                payload: {
                  type: "item_completed",
                  item: {
                    type: "AgentMessage",
                    id: "c2-a1",
                    content: [{ type: "text", text: "Kepler live reply" }],
                  },
                },
              }),
              "utf8",
            );
            await driver.getTaskEvents(parentId, `sub-${childNoOrd}`);
            await waitFor(() =>
              liveReceived.some(
                (e) =>
                  e.kind === "event" &&
                  e.event.type === "assistant_text" &&
                  e.event.text === "Kepler live reply",
              ),
            );
            // Regression (P3-M1): startWatching() + subscribeTaskEvents() must deliver each event once.
            assert.equal(
              liveReceived.filter(
                (e) =>
                  e.kind === "event" &&
                  e.event.type === "assistant_text" &&
                  e.event.text === "Kepler live reply",
              ).length,
              1,
            );
          } finally {
            unsub();
          }

          // Direct normalizer check for positional unnumbered records before
          // `subagent_history_start_ordinal` AND v2 `response_item/agent_message`
          // delegated task prompt (P3-02, P3-03).
          const norm = new CodexRolloutNormalizer("norm-child", TS);
          const v2Lines = [
            // ordinal 0: child session_meta (start_ordinal = 3)
            {
              timestamp: TS,
              type: "session_meta",
              payload: {
                id: "norm-child",
                subagent_history_start_ordinal: 3,
                source: {
                  subagent: {
                    thread_spawn: {
                      parent_thread_id: parentId,
                      agent_path: "/root/ui",
                    },
                  },
                },
              },
            },
            // ordinal 1: copied parent session_meta (no explicit ordinal field)
            {
              timestamp: TS,
              type: "session_meta",
              payload: {
                id: parentId,
                source: "cli",
              },
            },
            // ordinal 2: copied parent user message (no explicit ordinal field)
            {
              timestamp: TS,
              type: "response_item",
              payload: {
                type: "message",
                role: "user",
                content: [{ type: "input_text", text: "skip-parent-prefix" }],
              },
            },
            // ordinal 3: child's own v2 delegated task prompt (`response_item/agent_message`)
            {
              timestamp: TS,
              type: "response_item",
              payload: {
                type: "agent_message",
                id: "amsg_1",
                author: "/root",
                recipient: "/root/ui",
                content: [
                  {
                    type: "input_text",
                    text: "Message Type: NEW_TASK\nTask name: /root/ui\nSender: /root\nPayload:\nInspect the sidebar state carefully",
                  },
                ],
              },
            },
            // ordinal 4: outgoing agent_message authored by self -> must NOT become user_message
            {
              timestamp: TS,
              type: "response_item",
              payload: {
                type: "agent_message",
                id: "amsg_2",
                author: "/root/ui",
                recipient: "/root",
                content: [{ type: "input_text", text: "Payload:\nDone" }],
              },
            },
            // ordinal 5: message from unregistered descendant -> must NOT become user_message (P3-R2-M2)
            {
              timestamp: TS,
              type: "response_item",
              payload: {
                type: "agent_message",
                id: "amsg_desc",
                author: "/root/ui/grandchild",
                recipient: "/root/ui",
                content: [
                  {
                    type: "input_text",
                    text: "Payload:\nDescendant status report",
                  },
                ],
              },
            },
            // ordinal 6: child's assistant reply
            {
              timestamp: TS,
              type: "response_item",
              payload: {
                type: "message",
                role: "assistant",
                content: [
                  { type: "output_text", text: "Sidebar looks clean." },
                ],
              },
            },
          ];
          const emitted: UnifiedEvent[] = [];
          for (const rec of v2Lines) {
            emitted.push(...norm.feedLine(JSON.stringify(rec)));
          }
          const flushed = norm.flushFallbackMessages(emitted);
          assert.equal(flushed.length, 2);
          assert.equal(flushed[0].type, "user_message");
          assert.equal(flushed[0].text, "Inspect the sidebar state carefully");
          assert.equal(flushed[1].type, "assistant_text");
          assert.equal(flushed[1].text, "Sidebar looks clean.");

          // Regression (P3-R2-M2): without `agentPath`, plain non-delegated
          // `agent_message` records must NOT be misclassified as `user_message`.
          const normNoPath = new CodexRolloutNormalizer("norm-no-path", TS);
          normNoPath.feedLine(
            JSON.stringify({
              timestamp: TS,
              type: "session_meta",
              payload: {
                id: "norm-no-path",
                source: {
                  subagent: {
                    thread_spawn: { parent_thread_id: parentId },
                  },
                },
              },
            }),
          );
          const outgoingPlain = normNoPath.feedLine(
            JSON.stringify({
              timestamp: TS,
              type: "response_item",
              payload: {
                type: "agent_message",
                id: "amsg_plain",
                author: "worker-1",
                recipient: "root",
                content: [{ type: "input_text", text: "Plain outgoing note" }],
              },
            }),
          );
          assert.deepEqual(outgoingPlain, []);
          const outgoingFinalAnswer = normNoPath.feedLine(
            JSON.stringify({
              timestamp: TS,
              type: "response_item",
              payload: {
                type: "agent_message",
                id: "amsg_final",
                author: "worker-1",
                recipient: "root",
                content: [
                  {
                    type: "input_text",
                    text: "Message Type: FINAL_ANSWER\nTask name: /root\nSender: worker-1\nPayload:\nAll checks passed",
                  },
                ],
              },
            }),
          );
          assert.deepEqual(outgoingFinalAnswer, []);
          const incomingDelegated = normNoPath.feedLine(
            JSON.stringify({
              timestamp: TS,
              type: "response_item",
              payload: {
                type: "agent_message",
                id: "amsg_delegated",
                author: "root",
                recipient: "worker-1",
                content: [
                  {
                    type: "input_text",
                    text: "Message Type: NEW_TASK\nPayload:\nRun security scan",
                  },
                ],
              },
            }),
          );
          assert.equal(incomingDelegated.length, 1);
          assert.equal(incomingDelegated[0].type, "user_message");
          assert.equal(incomingDelegated[0].text, "Run security scan");
        } finally {
          driver.dispose();
        }
      });
    });
  });

  suite("AgyDriver lazy listSubagentSessions & isolated childTaskTails", () => {
    test("lists subagents without parsing child transcripts, preserves getSession===undefined & activeTails isolation, and isolates cross-parent snapshots", async () => {
      await withTempDir("am-p3-agy-", async (tmpDir) => {
        const parentA = "11111111-1111-4111-8111-111111111111";
        const parentB = "22222222-2222-4222-8222-222222222222";
        const childA = "33333333-3333-4333-8333-333333333333";

        const writeTranscript = async (id: string, records: unknown[]) => {
          const logsDir = path.join(
            tmpDir,
            "brain",
            id,
            ".system_generated",
            "logs",
          );
          await fs.mkdir(logsDir, { recursive: true });
          const p = path.join(logsDir, "transcript.jsonl");
          await fs.writeFile(p, jsonl(...records), "utf8");
          const convDir = path.join(tmpDir, "conversations");
          await fs.mkdir(convDir, { recursive: true });
          await fs.writeFile(path.join(convDir, `${id}.db`), "db", "utf8");
          return p;
        };

        await writeTranscript(parentA, [
          {
            step_index: 0,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            status: "DONE",
            created_at: "2026-12-31T12:00:00.000Z",
            content: "<USER_REQUEST>Parent A prompt</USER_REQUEST>",
          },
        ]);
        await writeTranscript(parentB, [
          {
            step_index: 0,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            status: "DONE",
            created_at: "2026-12-31T12:00:00.000Z",
            content: "<USER_REQUEST>Parent B prompt</USER_REQUEST>",
          },
        ]);
        const childTranscriptPath = await writeTranscript(childA, [
          {
            step_index: 0,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            status: "DONE",
            created_at: "2026-12-31T12:00:01.000Z",
            content: "<USER_REQUEST>Inspect the schema</USER_REQUEST>",
          },
          {
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-12-31T12:00:02.000Z",
            content: "Schema looks healthy.",
          },
        ]);

        // Write descriptor with STALE `SUBAGENT_STATE_ALIVE` — must NOT cause `status: "running"`.
        const subDir = path.join(
          tmpDir,
          "brain",
          parentA,
          ".system_generated",
          "subagents",
        );
        await fs.mkdir(subDir, { recursive: true });
        await fs.writeFile(
          path.join(subDir, `${childA}.json`),
          JSON.stringify({
            subagentDescriptor: {
              role: "Schema Reviewer",
              typeName: "research",
            },
            state: "SUBAGENT_STATE_ALIVE",
          }),
          "utf8",
        );

        const db = new sqlite.DatabaseSync(
          path.join(tmpDir, "conversation_summaries.db"),
        );
        try {
          db.exec(`
            CREATE TABLE conversation_summaries (
              conversation_id TEXT PRIMARY KEY,
              non_top_level NUMERIC NOT NULL DEFAULT 0,
              nesting_depth INTEGER NOT NULL DEFAULT 0,
              parent_conversation_id TEXT NOT NULL DEFAULT ''
            );
          `);
          const insert = db.prepare(
            "INSERT INTO conversation_summaries (conversation_id, non_top_level, nesting_depth, parent_conversation_id) VALUES (?, ?, ?, ?)",
          );
          insert.run(parentA, 0, 0, "");
          insert.run(parentB, 0, 0, "");
          insert.run(childA, 1, 1, parentA);
        } finally {
          db.close();
        }

        const driver = new AgyDriver({
          getAgyHome: () => tmpDir,
          checkCliAvailable: async () => true,
          isPresenceLocked: async () => false,
          fetchAcpSessionList: async () => [],
          pollIntervalMs: 40,
        });
        try {
          const parents = await driver.listSessions(20);
          assert.equal(parents.length, 2);
          assert.equal(await driver.getSession(childA), undefined);

          // listSubagentSessions must be lazy (zero child transcript parsing).
          const children = await driver.listSubagentSessions(
            new Set([parentA]),
            10,
          );
          assert.equal(children.length, 1);
          assert.equal(children[0].id, `antigravity:${childA}`);
          assert.equal(children[0].title, "Schema Reviewer");
          assert.equal(
            children[0].status,
            "idle",
            "stale SUBAGENT_STATE_ALIVE descriptor must not mark child running",
          );
          assert.deepEqual(
            children[0].capabilities,
            READ_ONLY_SUBAGENT_CAPABILITIES,
          );
          assert.deepEqual(children[0].lineage, {
            parentSessionId: `antigravity:${parentA}`,
            relation: "subagent",
            taskId: `sub-${childA}`,
            label: "Schema Reviewer",
            depth: 1,
          });
          // Verify `activeTails` and `childTaskTails` remain completely untouched by listing.
          const internal = driver as unknown as {
            activeTails: Map<string, unknown>;
            childTaskTails: Map<string, unknown>;
          };
          assert.equal(internal.activeTails.has(childA), false);
          assert.equal(internal.childTaskTails.has(childA), false);

          // Reading child transcript works for parentA, rejected for unrelated parentB.
          const childEvents = await driver.getTaskEvents(
            parentA,
            `sub-${childA}`,
          );
          assert.ok(childEvents && childEvents.length >= 2);
          assert.equal(
            await driver.getTaskEvents(parentB, `sub-${childA}`),
            undefined,
          );
          // Existing invariant: confirmed nested subagent NEVER enters `activeTails` or `getSession`.
          assert.equal(await driver.getSession(childA), undefined);
          assert.equal(internal.activeTails.has(childA), false);

          // Subscribe & verify cross-parent `getCachedTaskChildSnapshot` isolation + live append.
          const received: SessionStreamEvent[] = [];
          const unsub = await driver.subscribeTaskEvents(
            parentA,
            `sub-${childA}`,
            (ev) => received.push(ev),
          );
          assert.ok(unsub);
          try {
            assert.equal(
              driver.getCachedTaskChildSnapshot(parentB, `sub-${childA}`),
              undefined,
            );
            await fs.appendFile(
              childTranscriptPath,
              jsonl({
                step_index: 2,
                source: "MODEL",
                type: "PLANNER_RESPONSE",
                status: "DONE",
                created_at: "2026-12-31T12:00:05.000Z",
                content: "Follow-up child finding.",
              }),
              "utf8",
            );
            await waitFor(() =>
              received.some(
                (e) =>
                  e.kind === "event" &&
                  e.event.type === "assistant_text" &&
                  e.event.text === "Follow-up child finding.",
              ),
            );
            // Regression (P3-04): calling `getTaskEvents` while subscribed must
            // still emit newly appended records to live SSE listeners.
            await fs.appendFile(
              childTranscriptPath,
              jsonl({
                step_index: 3,
                source: "MODEL",
                type: "PLANNER_RESPONSE",
                status: "DONE",
                created_at: "2026-12-31T12:00:06.000Z",
                content: "Snapshot-read live finding.",
              }),
              "utf8",
            );
            await driver.getTaskEvents(parentA, `sub-${childA}`);
            assert.ok(
              received.some(
                (e) =>
                  e.kind === "event" &&
                  e.event.type === "assistant_text" &&
                  e.event.text === "Snapshot-read live finding.",
              ),
              "getTaskEvents during active subscription must emit new lines to listeners",
            );
            assert.ok(
              driver.getTaskTurnJournal(parentA, `sub-${childA}`),
              "child TurnJournal must be available while child tail is active",
            );
          } finally {
            unsub();
          }
          assert.equal(internal.childTaskTails.has(childA), false);

          // Regression (P3-01): direct deleteSession on an isolated Agy subagent
          // must fail closed with `unsupported` (403) and keep its disk artifacts intact.
          await assert.rejects(
            () => driver.deleteSession(childA),
            (err: unknown) =>
              err instanceof AgentControlError && err.code === "unsupported",
          );
          await fs.stat(childTranscriptPath);

          // Regression (P3-R2-03): descriptor-only Agy child (no `conversation_summaries.db`
          // row) must still be hidden from `getSession()` AND rejected by `deleteSession()`.
          const descOnlyChild = "77777777-7777-4777-8777-777777777777";
          const descOnlyTranscript = await writeTranscript(descOnlyChild, [
            {
              step_index: 0,
              source: "USER_EXPLICIT",
              type: "USER_INPUT",
              status: "DONE",
              created_at: "2026-12-31T12:00:06.500Z",
              content:
                "<USER_REQUEST>Descriptor-only child work</USER_REQUEST>",
            },
          ]);
          const parentSubDir = path.join(
            tmpDir,
            "brain",
            parentA,
            ".system_generated",
            "subagents",
          );
          await fs.mkdir(parentSubDir, { recursive: true });
          await fs.writeFile(
            path.join(parentSubDir, `${descOnlyChild}.json`),
            JSON.stringify({
              subagentDescriptor: {
                role: "Descriptor Reviewer",
                typeName: "research",
              },
            }),
            "utf8",
          );
          assert.equal(
            await driver.getSession(descOnlyChild),
            undefined,
            "descriptor-only child must be excluded from getSession()",
          );
          await assert.rejects(
            () => driver.deleteSession(descOnlyChild),
            (err: unknown) =>
              err instanceof AgentControlError && err.code === "unsupported",
          );
          await fs.stat(descOnlyTranscript);

          // Regression (P3-07, P3-R2-M4): depth-2 child drill-down (childA -> grandChild)
          // where `grandChild` is ONLY referenced inside `childA`'s transcript
          // (no DB row and no descriptor file) must exercise the temporary child
          // reader fallback and NEVER populate `activeTails` with `childA`.
          const grandChild = "66666666-6666-4666-8666-666666666666";
          await fs.appendFile(
            childTranscriptPath,
            jsonl(
              {
                step_index: 4,
                source: "MODEL",
                type: "PLANNER_RESPONSE",
                status: "DONE",
                created_at: "2026-12-31T12:00:06.800Z",
                tool_calls: [
                  {
                    id: "tc-grand-1",
                    name: "invoke_subagent",
                    arguments: JSON.stringify({
                      Role: "Grandchild Helper",
                      TypeName: "research",
                    }),
                  },
                ],
              },
              {
                step_index: 5,
                source: "MODEL",
                type: "GENERIC",
                status: "DONE",
                created_at: "2026-12-31T12:00:06.900Z",
                tool_call_id: "tc-grand-1",
                content: `Created the following subagent: ${JSON.stringify({
                  conversationId: grandChild,
                  status: "started",
                })}`,
              },
            ),
            "utf8",
          );
          await writeTranscript(grandChild, [
            {
              step_index: 0,
              source: "USER_EXPLICIT",
              type: "USER_INPUT",
              status: "DONE",
              created_at: "2026-12-31T12:00:07.000Z",
              content: "<USER_REQUEST>Grandchild work</USER_REQUEST>",
            },
          ]);
          const grandEvents = await driver.getTaskEvents(
            childA,
            `sub-${grandChild}`,
          );
          assert.ok(grandEvents && grandEvents.length >= 1);
          assert.equal(
            internal.activeTails.has(childA),
            false,
            "depth-2 transcript-only drill-down must never insert intermediate subagent into activeTails",
          );
          assert.equal(internal.activeTails.has(grandChild), false);
          // Regression (P3-R3-03): transcript-confirmed grandchild ownership is
          // retained so direct lookup and delete remain isolated even without DB/descriptor.
          assert.equal(
            await driver.getSession(grandChild),
            undefined,
            "transcript-only grandchild must stay excluded from getSession()",
          );
          await assert.rejects(
            () => driver.deleteSession(grandChild),
            (err: unknown) =>
              err instanceof AgentControlError && err.code === "unsupported",
          );

          // Regression (P3-R4-01 & PR #372 Copilot review): a parent-to-child
          // follow-up `<SYSTEM_MESSAGE>[Message] sender=<parentA> content=…`
          // inside `childA`'s transcript must NEVER:
          //   (a) mark `parentA` as an isolated subagent or hide it from
          //       `getSession()` / `listSessions()`,
          //   (b) project `parentA` as an openable nested subagent task in
          //       `childA`'s task snapshot, or
          //   (c) let `getTaskEvents(childA, "sub-" + parentA)` expose the root
          //       parent transcript as a nested child.
          await fs.appendFile(
            childTranscriptPath,
            jsonl({
              step_index: 6,
              source: "SYSTEM",
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              created_at: "2026-12-31T12:00:07.500Z",
              content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-31T12:00:07.500Z sender=${parentA} priority=MESSAGE_PRIORITY_HIGH content=Please double check the index.\n</SYSTEM_MESSAGE>`,
            }),
            "utf8",
          );
          const childAfterParentFollowUp = await driver.getTaskEvents(
            parentA,
            `sub-${childA}`,
          );
          assert.ok(
            childAfterParentFollowUp && childAfterParentFollowUp.length >= 2,
          );
          assert.ok(
            await driver.getSession(parentA),
            "parent conversation must remain visible in getSession() after reading child transcript with [Message] sender=<parentId>",
          );
          const listedAfterChildRead = await driver.listSessions(20);
          assert.ok(
            listedAfterChildRead.some((s) => s.id === `antigravity:${parentA}`),
            "parent conversation must remain visible in listSessions() after reading child transcript with [Message] sender=<parentId>",
          );
          const childTaskSnap = await driver.refreshTaskChildSnapshot(
            parentA,
            `sub-${childA}`,
          );
          assert.equal(
            childTaskSnap?.tasks.some((t) => t.id === `sub-${parentA}`),
            false,
            "parent follow-up SYSTEM_MESSAGE must not project parentA as a child task",
          );
          assert.equal(
            await driver.getTaskEvents(childA, `sub-${parentA}`),
            undefined,
            "getTaskEvents(childA, sub-<parentA>) must refuse unconfirmed UUID sender as an owned child",
          );

          // Regression (P3-R3-02, P3-R4-M2): watcher rescan must neither admit
          // a descriptor-only child into `activeTails` nor emit it as a top-level
          // session, and must retract a previously emitted session once a
          // descriptor later confirms it.
          const retractChild = "88888888-8888-4888-8888-888888888888";
          await writeTranscript(retractChild, [
            {
              step_index: 0,
              source: "USER_EXPLICIT",
              type: "USER_INPUT",
              status: "DONE",
              created_at: "2026-12-31T12:00:08.000Z",
              content: "<USER_REQUEST>Initially visible child</USER_REQUEST>",
            },
          ]);
          const watcherEmitted: SessionDelta[] = [];
          driver.startWatching(
            (delta) => watcherEmitted.push(delta),
            () => undefined,
          );
          try {
            const rescan = (
              driver as unknown as { triggerRescan: () => Promise<void> }
            ).triggerRescan.bind(driver);
            await rescan();
            assert.equal(
              internal.activeTails.has(descOnlyChild),
              false,
              "watcher rescan must not admit descriptor-only child into activeTails",
            );
            assert.equal(
              watcherEmitted.some(
                (d) =>
                  d.type === "session_upsert" &&
                  d.sessionId === `antigravity:${descOnlyChild}`,
              ),
              false,
            );
            assert.equal(
              watcherEmitted.some(
                (d) =>
                  d.type === "session_upsert" &&
                  d.sessionId === `antigravity:${retractChild}`,
              ),
              true,
              "conversation without subagent evidence should initially emit session_upsert",
            );

            // Now confirm `retractChild` via descriptor file and rescan: must
            // evict from `activeTails` and emit exactly one `session_removed`.
            await fs.writeFile(
              path.join(parentSubDir, `${retractChild}.json`),
              JSON.stringify({
                subagentDescriptor: {
                  role: "Late Descriptor Child",
                  typeName: "research",
                },
              }),
              "utf8",
            );
            await rescan();
            const removals = watcherEmitted.filter(
              (d) =>
                d.type === "session_removed" &&
                d.sessionId === `antigravity:${retractChild}`,
            );
            assert.equal(
              removals.length,
              1,
              "late descriptor must retract previously visible session with exactly one session_removed delta",
            );
            assert.equal(
              internal.activeTails.has(retractChild),
              false,
              "retracted session must be evicted from activeTails",
            );
          } finally {
            driver.stopWatching();
          }
        } finally {
          driver.dispose();
        }
      });
    });
  });

  suite(
    "ClaudeDriver isolated sidechain reader & parent Delete non-ambiguity",
    () => {
      test("reads subagents/agent-*.jsonl with isSidechain:true strictly outside metaCache/idToPath/activeTails so parent Delete stays unambiguous", async () => {
        await withTempDir("am-p3-claude-", async (tmpDir) => {
          const parentSid = "44444444-4444-4444-8444-444444444444";
          const agentId = "a7f3c9d0123456789";
          const encProj = "-workspace-claude-p3";
          const projDir = path.join(tmpDir, "projects", encProj);
          await fs.mkdir(projDir, { recursive: true });
          await fs.writeFile(
            path.join(projDir, `${parentSid}.jsonl`),
            jsonl(
              {
                type: "user",
                sessionId: parentSid,
                cwd: "/workspace/claude-p3",
                entrypoint: "cli",
                uuid: "u-p1",
                timestamp: "2026-12-31T12:00:00.000Z",
                message: { role: "user", content: "Spawn a reviewer subagent" },
              },
              {
                type: "assistant",
                sessionId: parentSid,
                cwd: "/workspace/claude-p3",
                uuid: "a-p1",
                timestamp: "2026-12-31T12:00:01.000Z",
                message: {
                  id: "msg_p1",
                  role: "assistant",
                  stop_reason: "tool_use",
                  content: [
                    {
                      type: "tool_use",
                      id: "toolu_agent_1",
                      name: "Agent",
                      input: {
                        description: "Review auth module",
                        prompt: "Audit auth.ts",
                        run_in_background: true,
                      },
                    },
                  ],
                },
              },
              {
                type: "user",
                sessionId: parentSid,
                cwd: "/workspace/claude-p3",
                uuid: "u-p2",
                timestamp: "2026-12-31T12:00:02.000Z",
                message: {
                  role: "user",
                  content: [
                    {
                      type: "tool_result",
                      tool_use_id: "toolu_agent_1",
                      content: `Async agent launched. agentId: ${agentId}`,
                    },
                  ],
                },
                toolUseResult: {
                  isAsync: true,
                  status: "async_launched",
                  agentId,
                },
              },
            ),
            "utf8",
          );

          const subDir = path.join(projDir, parentSid, "subagents");
          await fs.mkdir(subDir, { recursive: true });
          const childFile = path.join(subDir, `agent-${agentId}.jsonl`);
          await fs.writeFile(
            childFile,
            jsonl(
              {
                type: "user",
                isSidechain: true,
                agentId,
                sessionId: parentSid,
                uuid: "c-u1",
                timestamp: "2026-12-31T12:00:02.500Z",
                message: { role: "user", content: "Audit auth.ts" },
              },
              {
                type: "assistant",
                isSidechain: true,
                agentId,
                sessionId: parentSid,
                uuid: "c-a1",
                timestamp: "2026-12-31T12:00:03.500Z",
                message: {
                  id: "msg_c1",
                  role: "assistant",
                  stop_reason: "end_turn",
                  content: [{ type: "text", text: "Auth audit passed." }],
                },
              },
            ),
            "utf8",
          );

          // Default normalizer drops sidechain records; child normalizer accepts them.
          const defaultNorm = new ClaudeTranscriptNormalizer(parentSid, TS);
          assert.deepEqual(
            defaultNorm.feedLine(
              JSON.stringify({
                type: "user",
                isSidechain: true,
                uuid: "s1",
                timestamp: TS,
                message: { role: "user", content: "sidechain" },
              }),
            ),
            [],
          );
          const childNorm = new ClaudeTranscriptNormalizer(agentId, TS, {
            acceptSidechain: true,
          });
          assert.equal(
            childNorm.feedLine(
              JSON.stringify({
                type: "user",
                isSidechain: true,
                uuid: "s1",
                timestamp: TS,
                message: { role: "user", content: "sidechain" },
              }),
            ).length,
            1,
          );
          // Regression (P3-R2-M1): `stop_reason: "max_tokens"` emits failed completion outcome.
          const maxTokensEvents = childNorm.feedLine(
            JSON.stringify({
              type: "assistant",
              isSidechain: true,
              uuid: "s2",
              timestamp: TS,
              message: {
                id: "msg_max",
                role: "assistant",
                stop_reason: "max_tokens",
                content: [{ type: "text", text: "Truncated response..." }],
              },
            }),
          );
          const maxStatus = maxTokensEvents.find(
            (e) => e.type === "turn_status",
          );
          assert.ok(maxStatus && maxStatus.type === "turn_status");
          assert.equal(maxStatus.status, "idle");
          assert.equal(maxStatus.completion?.outcome, "failed");

          // Regression (PR #372 Copilot review): `stop_reason: "max_tokens"` must
          // still emit a failed turn_status even when truncated mid-`tool_use`.
          const maxTokensToolEvents = childNorm.feedLine(
            JSON.stringify({
              type: "assistant",
              isSidechain: true,
              uuid: "s3",
              timestamp: TS,
              message: {
                id: "msg_max_tool",
                role: "assistant",
                stop_reason: "max_tokens",
                content: [
                  {
                    type: "tool_use",
                    id: "toolu_trunc_1",
                    name: "Bash",
                    input: { command: "echo truncated" },
                  },
                ],
              },
            }),
          );
          const maxToolStatus = maxTokensToolEvents.find(
            (e) => e.type === "turn_status",
          );
          assert.ok(maxToolStatus && maxToolStatus.type === "turn_status");
          assert.equal(maxToolStatus.status, "idle");
          assert.equal(maxToolStatus.completion?.outcome, "failed");

          const driver = new ClaudeDriver({
            getClaudeHome: () => tmpDir,
            checkCliAvailable: async () => true,
            isPidAlive: () => false,
            fallbackPollMs: 40,
          });
          try {
            const parents = await driver.listSessions(20);
            assert.equal(parents.length, 1);
            assert.equal(parents[0].nativeId, parentSid);

            // Task snapshot advertises `openTranscript: true`.
            const snap = await driver.refreshTaskSnapshot(parentSid);
            const subTask = snap?.tasks.find((t) => t.id === `sub-${agentId}`);
            assert.ok(subTask, "expected projected Claude subagent task");
            assert.equal(subTask.capabilities.openTranscript, true);

            // Read child transcript via isolated child reader.
            // Regression (P3-13): `stop_reason: "end_turn"` emits terminal `turn_status: idle`.
            const events = await driver.getTaskEvents(
              parentSid,
              `sub-${agentId}`,
            );
            assert.ok(events);
            assert.equal(events.length, 3);
            assert.equal(events[0].type, "user_message");
            assert.equal(events[0].text, "Audit auth.ts");
            assert.equal(events[1].type, "assistant_text");
            assert.equal(events[1].text, "Auth audit passed.");
            assert.equal(events[2].type, "turn_status");
            assert.equal(events[2].status, "idle");

            // Subscribe & verify live append + concurrent subscribe/early-unsub (P3-05)
            // + inode replacement reset detection (P3-08).
            const streamed: SessionStreamEvent[] = [];
            const streamed2: SessionStreamEvent[] = [];
            const [unsub, unsub2] = await Promise.all([
              driver.subscribeTaskEvents(parentSid, `sub-${agentId}`, (ev) =>
                streamed.push(ev),
              ),
              driver.subscribeTaskEvents(parentSid, `sub-${agentId}`, (ev) =>
                streamed2.push(ev),
              ),
            ]);
            assert.ok(unsub && unsub2);
            // Early unsubscribe of one subscriber must keep peer alive with active poller.
            unsub2();
            try {
              await fs.appendFile(
                childFile,
                jsonl({
                  type: "assistant",
                  isSidechain: true,
                  agentId,
                  sessionId: parentSid,
                  uuid: "c-a2",
                  timestamp: "2026-12-31T12:00:05.000Z",
                  message: {
                    id: "msg_c2",
                    role: "assistant",
                    stop_reason: "end_turn",
                    content: [{ type: "text", text: "Live child update." }],
                  },
                }),
                "utf8",
              );
              await waitFor(() =>
                streamed.some(
                  (e) =>
                    e.kind === "event" &&
                    e.event.type === "assistant_text" &&
                    e.event.text === "Live child update.",
                ),
              );

              // Regression (P3-08): atomic rename replacement with larger file (different inode)
              // must emit `reset` and replay from seq 1 without mixing old lines.
              const tmpReplacement = path.join(subDir, `agent-${agentId}.tmp`);
              await fs.writeFile(
                tmpReplacement,
                jsonl(
                  {
                    type: "user",
                    isSidechain: true,
                    agentId,
                    sessionId: parentSid,
                    uuid: "c-u-new",
                    timestamp: "2026-12-31T12:00:06.000Z",
                    message: {
                      role: "user",
                      content:
                        "Replacement prompt with plenty of padding text so the new inode is strictly larger than the replaced file on disk.",
                    },
                  },
                  {
                    type: "assistant",
                    isSidechain: true,
                    agentId,
                    sessionId: parentSid,
                    uuid: "c-a-new",
                    timestamp: "2026-12-31T12:00:07.000Z",
                    message: {
                      id: "msg_c_new",
                      role: "assistant",
                      stop_reason: "end_turn",
                      content: [
                        {
                          type: "text",
                          text: "Fresh inode reply after atomic rename replacement with extra characters to exceed prior file size.",
                        },
                      ],
                    },
                  },
                ),
                "utf8",
              );
              await fs.rename(tmpReplacement, childFile);
              await waitFor(() => streamed.some((e) => e.kind === "reset"));
              const postResetEvents = await driver.getTaskEvents(
                parentSid,
                `sub-${agentId}`,
              );
              assert.ok(postResetEvents);
              assert.equal(postResetEvents[0].seq, 1);
              assert.equal(
                postResetEvents.some(
                  (e) =>
                    e.type === "assistant_text" &&
                    e.text.includes("Fresh inode reply"),
                ),
                true,
              );
              assert.equal(
                postResetEvents.some(
                  (e) =>
                    e.type === "assistant_text" &&
                    e.text === "Auth audit passed.",
                ),
                false,
              );
            } finally {
              unsub();
            }

            // Parent Delete non-ambiguity invariant: subagent JSONL must NEVER
            // enter metaCache, idToPath, or activeTails, and deleting the parent
            // must cleanly remove both parent transcript and subagents directory.
            const internal = driver as unknown as {
              metaCache: Map<string, unknown>;
              idToPath: Map<string, string>;
              activeTails: Map<string, unknown>;
            };
            for (const key of internal.metaCache.keys()) {
              assert.equal(
                key.includes("subagents"),
                false,
                `subagent file leaked into metaCache: ${key}`,
              );
            }
            assert.equal(internal.idToPath.has(agentId), false);
            assert.equal(internal.activeTails.has(agentId), false);

            await driver.deleteSession(parentSid);
            assert.equal(await driver.getSession(parentSid), undefined);
            await assert.rejects(() => fs.stat(childFile), { code: "ENOENT" });
          } finally {
            driver.dispose();
          }
        });
      });

      test("Claude child tail handles JsonlTailLimitError on oversized inode replacement, clears cached state with single reset, and recovers below limit (F2)", async () => {
        await withTempDir("am-p3-claude-child-limit-", async (tmpDir) => {
          const parentSid = "44444444-4444-4444-8444-444444444445";
          const agentId = "a9b8c7d6e5f4";
          const projectDir = path.join(tmpDir, "projects", "-workspace-limit");
          const subDir = path.join(projectDir, parentSid, "subagents");
          await fs.mkdir(subDir, { recursive: true });

          const parentFile = path.join(projectDir, `${parentSid}.jsonl`);
          await fs.writeFile(
            parentFile,
            jsonl(
              {
                type: "user",
                sessionId: parentSid,
                cwd: "/workspace/limit",
                uuid: "p-u1",
                timestamp: "2026-12-31T12:00:00.000Z",
                message: { role: "user", content: "Run child task" },
              },
              {
                type: "assistant",
                sessionId: parentSid,
                uuid: "p-a1",
                timestamp: "2026-12-31T12:00:01.000Z",
                message: {
                  id: "msg_p1",
                  role: "assistant",
                  stop_reason: "tool_use",
                  content: [
                    {
                      type: "tool_use",
                      id: "toolu_child_limit",
                      name: "Agent",
                      input: { description: "Limit Audit" },
                    },
                  ],
                },
              },
              {
                type: "user",
                sessionId: parentSid,
                uuid: "p-tr1",
                timestamp: "2026-12-31T12:00:02.000Z",
                toolUseResult: {
                  agentId,
                  status: "async_launched",
                },
                message: {
                  role: "user",
                  content: [
                    {
                      type: "tool_result",
                      tool_use_id: "toolu_child_limit",
                      content: "Launched",
                    },
                  ],
                },
              },
            ),
            "utf8",
          );

          const childFile = path.join(subDir, `agent-${agentId}.jsonl`);
          await fs.writeFile(
            childFile,
            jsonl(
              {
                type: "user",
                isSidechain: true,
                agentId,
                sessionId: parentSid,
                uuid: "c-u1",
                timestamp: "2026-12-31T12:00:03.000Z",
                message: { role: "user", content: "Audit limits" },
              },
              {
                type: "assistant",
                isSidechain: true,
                agentId,
                sessionId: parentSid,
                uuid: "c-a1",
                timestamp: "2026-12-31T12:00:04.000Z",
                message: {
                  id: "msg_c1",
                  role: "assistant",
                  stop_reason: "tool_use",
                  content: [
                    {
                      type: "text",
                      text: "Initial child analysis",
                    },
                    {
                      type: "tool_use",
                      id: "toolu_child_sh_1",
                      name: "Bash",
                      input: {
                        command: "npm run watch",
                        description: "Child watcher",
                        run_in_background: true,
                      },
                    },
                  ],
                },
              },
              {
                type: "user",
                isSidechain: true,
                agentId,
                sessionId: parentSid,
                uuid: "c-tr1",
                timestamp: "2026-12-31T12:00:05.000Z",
                toolUseResult: {
                  backgroundTaskId: "child-bg-1",
                  status: "running",
                },
                message: {
                  role: "user",
                  content: [
                    {
                      type: "tool_result",
                      tool_use_id: "toolu_child_sh_1",
                      content: "Started background shell",
                    },
                  ],
                },
              },
            ),
            "utf8",
          );

          const driver = new ClaudeDriver({
            getClaudeHome: () => tmpDir,
            checkCliAvailable: async () => true,
            isPidAlive: () => false,
            fallbackPollMs: 30,
            tailerOptions: { maxUnreadBytes: 1200 },
          });
          try {
            await driver.refreshTaskSnapshot(parentSid);
            const streamed: SessionStreamEvent[] = [];
            const unsub = await driver.subscribeTaskEvents(
              parentSid,
              `sub-${agentId}`,
              (ev) => streamed.push(ev),
            );
            assert.ok(unsub);
            try {
              const initialEvents = await driver.getTaskEvents(
                parentSid,
                `sub-${agentId}`,
              );
              assert.ok(
                initialEvents?.some(
                  (e) =>
                    e.type === "assistant_text" &&
                    e.text === "Initial child analysis",
                ),
                "expected initial Claude child transcript event",
              );
              const initialSnap = driver.getCachedTaskChildSnapshot(
                parentSid,
                `sub-${agentId}`,
              );
              assert.ok(
                initialSnap?.tasks.some((t) => t.id === "shell-child-bg-1"),
                "expected initial cached Claude child background task",
              );
              const initialGen = initialSnap!.generation;

              // Atomically replace child JSONL with an oversized inode (> maxUnreadBytes).
              const tmpReplace = path.join(subDir, `agent-${agentId}.tmp`);
              await fs.writeFile(
                tmpReplace,
                jsonl({
                  type: "assistant",
                  isSidechain: true,
                  agentId,
                  sessionId: parentSid,
                  uuid: "c-huge",
                  timestamp: "2026-12-31T12:01:00.000Z",
                  message: {
                    id: "msg_c_huge",
                    role: "assistant",
                    stop_reason: "end_turn",
                    content: [{ type: "text", text: "H".repeat(1600) }],
                  },
                }),
                "utf8",
              );
              await fs.rename(tmpReplace, childFile);

              await waitFor(
                () =>
                  streamed.some((e) => e.kind === "reset") &&
                  streamed.some(
                    (e) =>
                      e.kind === "task_state" &&
                      e.snapshot.tasks.length === 0 &&
                      e.snapshot.generation !== initialGen,
                  ),
              );
              const resetIdx = streamed.findIndex((e) => e.kind === "reset");
              const emptyStateIdx = streamed.findIndex(
                (e) =>
                  e.kind === "task_state" &&
                  e.snapshot.tasks.length === 0 &&
                  e.snapshot.generation !== initialGen,
              );
              assert.ok(
                resetIdx !== -1 && emptyStateIdx > resetIdx,
                "expected reset before cleared child task_state",
              );
              assert.deepEqual(
                await driver.getTaskEvents(parentSid, `sub-${agentId}`),
                [],
                "oversized inode replacement must clear cached Claude child events",
              );
              assert.deepEqual(
                driver.getCachedTaskChildSnapshot(parentSid, `sub-${agentId}`)
                  ?.tasks,
                [],
                "oversized inode replacement must clear cached Claude child tasks",
              );

              const invalidatedGen = driver.getCachedTaskChildSnapshot(
                parentSid,
                `sub-${agentId}`,
              )?.generation;
              const invalidatedJournalGen = driver.getTaskTurnJournal(
                parentSid,
                `sub-${agentId}`,
              )?.generation;
              assert.ok(
                invalidatedGen && invalidatedGen !== initialGen,
                "expected rotated child task generation after oversized replacement",
              );
              assert.ok(
                invalidatedJournalGen,
                "expected child turn journal generation after oversized invalidation",
              );

              // Repeated failed polls (same oversized inode + replacement with another
              // oversized inode) must NOT emit duplicate resets or rotate generation again.
              assert.deepEqual(
                await driver.getTaskEvents(parentSid, `sub-${agentId}`),
                [],
              );
              const tmpReplace2 = path.join(subDir, `agent-${agentId}.tmp2`);
              await fs.writeFile(
                tmpReplace2,
                jsonl({
                  type: "assistant",
                  isSidechain: true,
                  agentId,
                  sessionId: parentSid,
                  uuid: "c-huge-2",
                  timestamp: "2026-12-31T12:01:30.000Z",
                  message: {
                    id: "msg_c_huge_2",
                    role: "assistant",
                    stop_reason: "end_turn",
                    content: [{ type: "text", text: "J".repeat(1650) }],
                  },
                }),
                "utf8",
              );
              await fs.rename(tmpReplace2, childFile);
              assert.deepEqual(
                await driver.getTaskEvents(parentSid, `sub-${agentId}`),
                [],
              );
              assert.equal(
                streamed.filter((e) => e.kind === "reset").length,
                1,
                "repeated/subsequent oversized polls must emit only a single reset",
              );
              assert.equal(
                driver.getCachedTaskChildSnapshot(parentSid, `sub-${agentId}`)
                  ?.generation,
                invalidatedGen,
                "repeated oversized polls must keep child task generation stable",
              );

              // Atomic rename back below maxUnreadBytes -> child stream recovers cleanly
              // without emitting a duplicate reset or rotating generation/journal again.
              const tmpRecover = path.join(subDir, `agent-${agentId}.rec`);
              await fs.writeFile(
                tmpRecover,
                jsonl({
                  type: "assistant",
                  isSidechain: true,
                  agentId,
                  sessionId: parentSid,
                  uuid: "c-recovered",
                  timestamp: "2026-12-31T12:02:00.000Z",
                  message: {
                    id: "msg_c_rec",
                    role: "assistant",
                    stop_reason: "end_turn",
                    content: [
                      { type: "text", text: "Claude child recovered cleanly" },
                    ],
                  },
                }),
                "utf8",
              );
              await fs.rename(tmpRecover, childFile);
              await waitFor(() =>
                streamed.some(
                  (e) =>
                    e.kind === "event" &&
                    e.event.type === "assistant_text" &&
                    e.event.text === "Claude child recovered cleanly",
                ),
              );
              const recovered = await driver.getTaskEvents(
                parentSid,
                `sub-${agentId}`,
              );
              assert.ok(
                recovered?.some(
                  (e) =>
                    e.type === "assistant_text" &&
                    e.text === "Claude child recovered cleanly",
                ),
                "Claude child events must recover once file returns below maxUnreadBytes",
              );
              assert.equal(
                streamed.filter((e) => e.kind === "reset").length,
                1,
                "atomic-rename recovery after oversized invalidation must not emit a duplicate reset",
              );
              assert.equal(
                driver.getCachedTaskChildSnapshot(parentSid, `sub-${agentId}`)
                  ?.generation,
                invalidatedGen,
                "atomic-rename recovery must not rotate child task generation again",
              );
              assert.equal(
                driver.getTaskTurnJournal(parentSid, `sub-${agentId}`)
                  ?.generation,
                invalidatedJournalGen,
                "atomic-rename recovery must preserve child turn journal generation",
              );
            } finally {
              unsub();
            }
          } finally {
            driver.dispose();
          }
        });
      });
    },
  );

  suite("CopilotDriver agentId child projector", () => {
    test("filters parent vs sibling subagent events, binds sub-call-* dynamically, and streams live child appends", async () => {
      await withTempDir("am-p3-copilot-", async (tmpDir) => {
        const parentId = "55555555-5555-4555-8555-555555555555";
        const sessionDir = path.join(tmpDir, "session-state", parentId);
        await fs.mkdir(sessionDir, { recursive: true });
        await fs.writeFile(
          path.join(sessionDir, "workspace.yaml"),
          `id: ${parentId}\ncwd: /workspace/cop\nname: Copilot P3\n`,
          "utf8",
        );
        const eventsPath = path.join(sessionDir, "events.jsonl");
        await fs.writeFile(
          eventsPath,
          jsonl(
            {
              type: "session.start",
              id: "s0",
              timestamp: "2026-12-31T12:00:00.000Z",
              data: {
                sessionId: parentId,
                context: { cwd: "/workspace/cop" },
              },
            },
            {
              type: "user.message",
              id: "u-root",
              timestamp: "2026-12-31T12:00:01.000Z",
              data: { content: "Delegate two tasks" },
            },
            {
              type: "tool.execution_start",
              id: "t-start-1",
              timestamp: "2026-12-31T12:00:02.000Z",
              data: {
                toolCallId: "call-sub-1",
                toolName: "task",
                arguments: { description: "Explore tests" },
              },
            },
            {
              type: "subagent.started",
              id: "sa-1",
              timestamp: "2026-12-31T12:00:02.200Z",
              agentId: "agent-alpha",
              data: {
                toolCallId: "call-sub-1",
                agentName: "explore",
                agentDisplayName: "Explore",
              },
            },
            {
              type: "user.message",
              id: "u-alpha",
              timestamp: "2026-12-31T12:00:02.400Z",
              agentId: "agent-alpha",
              data: {
                source: `agent-${parentId}`,
                content: "Inspect all test files",
              },
            },
            {
              type: "user.message",
              id: "u-beta",
              timestamp: "2026-12-31T12:00:02.500Z",
              agentId: "agent-beta",
              data: {
                source: `agent-${parentId}`,
                content: "Sibling agent prompt (must be excluded)",
              },
            },
            {
              type: "assistant.message",
              id: "a-alpha",
              timestamp: "2026-12-31T12:00:03.000Z",
              agentId: "agent-alpha",
              data: {
                messageId: "m-alpha-1",
                content: "Found 12 test suites.",
                toolRequests: [],
              },
            },
            {
              type: "subagent.completed",
              id: "sa-1-done",
              timestamp: "2026-12-31T12:00:04.000Z",
              agentId: "agent-alpha",
              data: {
                toolCallId: "call-sub-1",
                summary: "All tests located.",
              },
            },
          ),
          "utf8",
        );

        // Direct unit check of dynamic `sub-call-*` binding via `normalizeCopilotChildEventLine`.
        const childState = {
          seq: 0,
          turnRunning: false,
          pendingPermissionIds: new Set<string>(),
          sawError: false,
        };
        const dynamicTarget: { agentId?: string; originCallId?: string } = {
          originCallId: "call-sub-1",
        };
        const startEvs = normalizeCopilotChildEventLine(
          JSON.stringify({
            type: "subagent.started",
            id: "sa-dyn",
            timestamp: TS,
            agentId: "agent-alpha",
            data: { toolCallId: "call-sub-1" },
          }),
          childState,
          dynamicTarget,
        );
        assert.equal(dynamicTarget.agentId, "agent-alpha");
        assert.equal(startEvs[0]?.type, "turn_status");
        assert.equal(startEvs[0]?.status, "running");

        // Regression (PR #372 Copilot review): `started(call1) -> completed(call1)
        // -> started(call2) -> delayed completed(call1)` for the same agentId
        // must reject the stale delayed completion so call2 stays running.
        const done1 = normalizeCopilotChildEventLine(
          JSON.stringify({
            type: "subagent.completed",
            id: "sa-done-1",
            timestamp: TS,
            agentId: "agent-alpha",
            data: { toolCallId: "call-sub-1" },
          }),
          childState,
          dynamicTarget,
        );
        assert.equal(done1.length, 1);
        assert.equal(done1[0]?.type, "turn_status");
        assert.equal(done1[0]?.status, "idle");
        const start2 = normalizeCopilotChildEventLine(
          JSON.stringify({
            type: "subagent.started",
            id: "sa-start-2",
            timestamp: TS,
            agentId: "agent-alpha",
            data: { toolCallId: "call-sub-2" },
          }),
          childState,
          dynamicTarget,
        );
        assert.equal(start2.length, 1);
        assert.equal(start2[0]?.type, "turn_status");
        assert.equal(start2[0]?.status, "running");
        assert.equal(childState.turnRunning, true);
        const staleDone1 = normalizeCopilotChildEventLine(
          JSON.stringify({
            type: "subagent.completed",
            id: "sa-done-1-delayed",
            timestamp: TS,
            agentId: "agent-alpha",
            data: { toolCallId: "call-sub-1" },
          }),
          childState,
          dynamicTarget,
        );
        assert.deepEqual(
          staleDone1,
          [],
          "delayed completion for superseded call-sub-1 must be ignored while call-sub-2 is running",
        );
        const staleStart1 = normalizeCopilotChildEventLine(
          JSON.stringify({
            type: "subagent.started",
            id: "sa-start-1-delayed",
            timestamp: TS,
            agentId: "agent-alpha",
            data: { toolCallId: "call-sub-1" },
          }),
          childState,
          dynamicTarget,
        );
        assert.deepEqual(
          staleStart1,
          [],
          "delayed start for already-completed call-sub-1 must not overwrite active call-sub-2",
        );
        assert.equal(childState.turnRunning, true);
        const done2 = normalizeCopilotChildEventLine(
          JSON.stringify({
            type: "subagent.completed",
            id: "sa-done-2",
            timestamp: TS,
            agentId: "agent-alpha",
            data: { toolCallId: "call-sub-2" },
          }),
          childState,
          dynamicTarget,
        );
        assert.equal(done2.length, 1);
        assert.equal(done2[0]?.type, "turn_status");
        assert.equal(done2[0]?.status, "idle");
        assert.equal(childState.turnRunning, false);
        const staleStart2AfterIdle = normalizeCopilotChildEventLine(
          JSON.stringify({
            type: "subagent.started",
            id: "sa-start-2-delayed",
            timestamp: TS,
            agentId: "agent-alpha",
            data: { toolCallId: "call-sub-2" },
          }),
          childState,
          dynamicTarget,
        );
        assert.deepEqual(
          staleStart2AfterIdle,
          [],
          "delayed start for completed call-sub-2 must not revive idle child",
        );
        assert.equal(childState.turnRunning, false);

        const driver = new CopilotDriver({
          getCopilotHome: () => tmpDir,
          checkCliAvailable: async () => true,
          isPidAlive: () => false,
          pollIntervalMs: 40,
        });
        try {
          const snap = await driver.refreshTaskSnapshot(parentId);
          const alphaTask = snap?.tasks.find((t) => t.id === "sub-agent-alpha");
          assert.ok(alphaTask);
          assert.equal(alphaTask.capabilities.openTranscript, true);

          const alphaEvents = await driver.getTaskEvents(
            parentId,
            "sub-agent-alpha",
          );
          assert.ok(alphaEvents);
          const texts = alphaEvents
            .filter(
              (e): e is Extract<UnifiedEvent, { text: string }> =>
                "text" in e && typeof e.text === "string",
            )
            .map((e) => e.text);
          assert.deepEqual(texts, [
            "Inspect all test files",
            "Found 12 test suites.",
          ]);
          assert.ok(
            alphaEvents.some(
              (e) => e.type === "turn_status" && e.status === "idle",
            ),
            "expected synthesized idle turn_status on subagent.completed",
          );

          // Regression (P3-06): `sub-call-<toolCallId>` URLs opened before
          // `subagent.started` reconciliation remain resolvable after the task
          // reconciles to `sub-<agentId>`.
          const preReconcileEvents = await driver.getTaskEvents(
            parentId,
            "sub-call-call-sub-1",
          );
          assert.ok(preReconcileEvents);
          assert.deepEqual(
            preReconcileEvents
              .filter(
                (e): e is Extract<UnifiedEvent, { text: string }> =>
                  "text" in e && typeof e.text === "string",
              )
              .map((e) => e.text),
            ["Inspect all test files", "Found 12 test suites."],
          );

          // Live subscription receives newly appended child events while ignoring sibling agents.
          const streamed: SessionStreamEvent[] = [];
          const unsub = await driver.subscribeTaskEvents(
            parentId,
            "sub-agent-alpha",
            (ev) => streamed.push(ev),
          );
          assert.ok(unsub);
          try {
            await fs.appendFile(
              eventsPath,
              jsonl(
                {
                  type: "assistant.message",
                  id: "a-beta-live",
                  timestamp: "2026-12-31T12:00:05.000Z",
                  agentId: "agent-beta",
                  data: {
                    messageId: "m-beta-live",
                    content: "Beta noise",
                    toolRequests: [],
                  },
                },
                {
                  type: "assistant.message",
                  id: "a-alpha-live",
                  timestamp: "2026-12-31T12:00:06.000Z",
                  agentId: "agent-alpha",
                  data: {
                    messageId: "m-alpha-live",
                    content: "Alpha live note",
                    toolRequests: [],
                  },
                },
              ),
              "utf8",
            );
            await waitFor(() =>
              streamed.some(
                (e) =>
                  e.kind === "event" &&
                  e.event.type === "assistant_text" &&
                  e.event.text === "Alpha live note",
              ),
            );
            assert.equal(
              streamed.some(
                (e) =>
                  e.kind === "event" &&
                  e.event.type === "assistant_text" &&
                  e.event.text === "Beta noise",
              ),
              false,
            );

            // Regression (PR #372 Copilot review): Copilot child async shell
            // background tasks must publish isolated `task_state` events and
            // surface through `getCachedTaskChildSnapshot` /
            // `refreshTaskChildSnapshot` without leaking parent tasks.
            await fs.appendFile(
              eventsPath,
              jsonl(
                {
                  type: "tool.execution_start",
                  id: "child-sh-start",
                  timestamp: "2026-12-31T12:00:06.200Z",
                  agentId: "agent-alpha",
                  data: {
                    toolCallId: "call-child-sh-1",
                    toolName: "bash",
                    arguments: {
                      command: "npm run watch",
                      description: "Child watcher",
                      mode: "async",
                    },
                  },
                },
                {
                  type: "tool.execution_complete",
                  id: "child-sh-done",
                  timestamp: "2026-12-31T12:00:06.400Z",
                  agentId: "agent-alpha",
                  data: {
                    toolCallId: "call-child-sh-1",
                    success: true,
                    result: {
                      content: "Started async shell (shellId: child-sh-1)",
                      shellId: "child-sh-1",
                    },
                  },
                },
              ),
              "utf8",
            );
            await waitFor(() =>
              streamed.some(
                (e) =>
                  e.kind === "task_state" &&
                  e.snapshot.tasks.some((t) => t.id === "shell-child-sh-1"),
              ),
            );
            const cachedChildSnap = driver.getCachedTaskChildSnapshot(
              parentId,
              "sub-agent-alpha",
            );
            assert.ok(
              cachedChildSnap?.tasks.some((t) => t.id === "shell-child-sh-1"),
              "expected isolated child background shell task in cached child snapshot",
            );
            assert.equal(
              cachedChildSnap?.tasks.some((t) => t.id === "sub-agent-alpha"),
              false,
              "child task snapshot must never include parent's own subagent task",
            );
            const refreshedChildSnap = await driver.refreshTaskChildSnapshot(
              parentId,
              "sub-agent-alpha",
            );
            assert.ok(
              refreshedChildSnap?.tasks.some(
                (t) => t.id === "shell-child-sh-1",
              ),
              "expected isolated child background shell task in refreshed child snapshot",
            );

            // Regression (P3-R2-04): child `abort` record passes through child
            // `TurnJournal` so `turn_outcome` (`interrupted`) is recorded in
            // live SSE AND `getTaskTurnJournal` / JSON `includeOutcomes=1` paging.
            await fs.appendFile(
              eventsPath,
              jsonl(
                {
                  type: "user.message",
                  id: "u-alpha-abort",
                  timestamp: "2026-12-31T12:00:07.000Z",
                  agentId: "agent-alpha",
                  data: {
                    interactionId: "int-alpha-abort",
                    content: "Start another scan",
                  },
                },
                {
                  type: "abort",
                  id: "ab-alpha",
                  timestamp: "2026-12-31T12:00:08.000Z",
                  agentId: "agent-alpha",
                  data: {
                    interactionId: "int-alpha-abort",
                    reason: "cancelled",
                  },
                },
              ),
              "utf8",
            );
            await waitFor(() =>
              streamed.some(
                (e) =>
                  e.kind === "turn_outcome" &&
                  e.outcome.completion.outcome === "interrupted",
              ),
            );
            const childJournal = driver.getTaskTurnJournal(
              parentId,
              "sub-agent-alpha",
            );
            assert.ok(childJournal, "expected active child TurnJournal");
            const outcomes = childJournal.snapshot();
            assert.ok(
              outcomes.some((o) => o.completion.outcome === "interrupted"),
              `expected interrupted outcome in child TurnJournal, got: ${JSON.stringify(outcomes)}`,
            );
            const hub = new SessionHub([driver], { idleGraceMs: 0 });
            const app = new OpenAPIHono();
            registerPodiumRoutes(app, { hub, getHomedir: () => tmpDir });
            try {
              const res = await localRequest(
                app,
                `/sessions/${encodeURIComponent(`copilot:${parentId}`)}/tasks/sub-agent-alpha/events?turnLimit=5&includeOutcomes=1&generation=${encodeURIComponent(childJournal.generation)}`,
              );
              assert.equal(res.status, 200);
              const page = (await res.json()) as {
                generation: string;
                outcomes: { completion: { outcome: string } }[];
              };
              assert.equal(page.generation, childJournal.generation);
              assert.ok(
                page.outcomes.some(
                  (o) => o.completion.outcome === "interrupted",
                ),
                "JSON includeOutcomes=1 page must include child interrupted outcome",
              );
            } finally {
              hub.dispose();
            }
          } finally {
            unsub();
          }
        } finally {
          driver.dispose();
        }
      });
    });

    test("Copilot child tail handles JsonlTailLimitError on oversized inode replacement, clears cached state with single reset, and recovers below limit", async () => {
      await withTempDir("copilot-child-limit-", async (tmpDir) => {
        const parentId = "33333333-3333-4333-8333-333333333334";
        const sessionDir = path.join(tmpDir, "session-state", parentId);
        await fs.mkdir(sessionDir, { recursive: true });
        await fs.writeFile(
          path.join(sessionDir, "workspace.yaml"),
          `cwd: /repo/child-limit\nname: Child Limit Test\n`,
          "utf8",
        );
        const eventsPath = path.join(sessionDir, "events.jsonl");
        await fs.writeFile(
          eventsPath,
          jsonl(
            {
              type: "subagent.started",
              id: "sa-limit-1",
              timestamp: "2026-12-31T12:10:00.000Z",
              agentId: "agent-limit",
              data: {
                toolCallId: "call-limit-1",
                agentDisplayName: "Limit Agent",
              },
            },
            {
              type: "assistant.message",
              id: "a-limit-1",
              timestamp: "2026-12-31T12:10:01.000Z",
              agentId: "agent-limit",
              data: {
                messageId: "m-limit-1",
                content: "Initial child note",
                toolRequests: [],
              },
            },
            {
              type: "tool.execution_start",
              id: "child-limit-sh-start",
              timestamp: "2026-12-31T12:10:02.000Z",
              agentId: "agent-limit",
              data: {
                toolCallId: "call-limit-sh-1",
                toolName: "bash",
                arguments: {
                  command: "npm run dev",
                  description: "Child dev server",
                  mode: "async",
                },
              },
            },
            {
              type: "tool.execution_complete",
              id: "child-limit-sh-done",
              timestamp: "2026-12-31T12:10:03.000Z",
              agentId: "agent-limit",
              data: {
                toolCallId: "call-limit-sh-1",
                success: true,
                result: {
                  content: "Started async shell (shellId: limit-sh-1)",
                  shellId: "limit-sh-1",
                },
              },
            },
          ),
          "utf8",
        );

        const driver = new CopilotDriver({
          getCopilotHome: () => tmpDir,
          checkCliAvailable: async () => true,
          isPidAlive: () => false,
          pollIntervalMs: 30,
          tailerOptions: { maxUnreadBytes: 1200 },
        });
        try {
          await driver.refreshTaskSnapshot(parentId);
          const streamed: SessionStreamEvent[] = [];
          const unsub = await driver.subscribeTaskEvents(
            parentId,
            "sub-agent-limit",
            (ev) => streamed.push(ev),
          );
          assert.ok(unsub);
          try {
            const initialEvents = await driver.getTaskEvents(
              parentId,
              "sub-agent-limit",
            );
            assert.ok(
              initialEvents?.some(
                (e) =>
                  e.type === "assistant_text" &&
                  e.text === "Initial child note",
              ),
              "expected initial child transcript event",
            );
            const initialSnap = driver.getCachedTaskChildSnapshot(
              parentId,
              "sub-agent-limit",
            );
            assert.ok(
              initialSnap?.tasks.some((t) => t.id === "shell-limit-sh-1"),
              "expected initial cached child background task",
            );
            const initialGen = initialSnap!.generation;

            // Atomically replace events.jsonl with an oversized inode (> maxUnreadBytes).
            const tmpReplace = path.join(sessionDir, "events.jsonl.tmp");
            await fs.writeFile(
              tmpReplace,
              jsonl({
                type: "assistant.message",
                id: "a-limit-huge",
                timestamp: "2026-12-31T12:11:00.000Z",
                agentId: "agent-limit",
                data: {
                  messageId: "m-limit-huge",
                  content: "H".repeat(1600),
                  toolRequests: [],
                },
              }),
              "utf8",
            );
            await fs.rename(tmpReplace, eventsPath);

            // Wait for invalidation reset + empty task_state with rotated generation.
            await waitFor(
              () =>
                streamed.some((e) => e.kind === "reset") &&
                streamed.some(
                  (e) =>
                    e.kind === "task_state" &&
                    e.snapshot.tasks.length === 0 &&
                    e.snapshot.generation !== initialGen,
                ),
            );
            const resetIdx = streamed.findIndex((e) => e.kind === "reset");
            const emptyStateIdx = streamed.findIndex(
              (e) =>
                e.kind === "task_state" &&
                e.snapshot.tasks.length === 0 &&
                e.snapshot.generation !== initialGen,
            );
            assert.ok(
              resetIdx !== -1 && emptyStateIdx > resetIdx,
              "expected reset before cleared child task_state",
            );
            const activeChildTail = (
              driver as unknown as {
                childTaskTails: Map<string, { events: UnifiedEvent[] }>;
              }
            ).childTaskTails.get(`${parentId}:sub-agent-limit`);
            assert.ok(activeChildTail);
            assert.deepEqual(
              activeChildTail.events,
              [],
              "oversized inode replacement must clear cached child events",
            );
            assert.deepEqual(
              driver.getCachedTaskChildSnapshot(parentId, "sub-agent-limit")
                ?.tasks,
              [],
              "oversized inode replacement must clear cached child tasks",
            );
            // Parent task projection also cleared on replacement so getTaskEvents returns undefined until recovery.
            assert.equal(
              await driver.getTaskEvents(parentId, "sub-agent-limit"),
              undefined,
            );

            // Repeated failed polls over the same oversized inode must NOT emit duplicate resets.
            const resetsAfterInvalidate = streamed.filter(
              (e) => e.kind === "reset",
            ).length;
            assert.equal(resetsAfterInvalidate, 1);
            await new Promise((r) => setTimeout(r, 120));
            assert.deepEqual(activeChildTail.events, []);
            assert.equal(
              streamed.filter((e) => e.kind === "reset").length,
              1,
              "repeated failed polls over same oversized inode must emit only a single reset",
            );

            // Rewrite back below maxUnreadBytes -> child stream and parent task lookup recover cleanly.
            await fs.writeFile(
              eventsPath,
              jsonl(
                {
                  type: "subagent.started",
                  id: "sa-limit-recovered",
                  timestamp: "2026-12-31T12:12:00.000Z",
                  agentId: "agent-limit",
                  data: {
                    toolCallId: "call-limit-2",
                    agentDisplayName: "Limit Agent",
                  },
                },
                {
                  type: "assistant.message",
                  id: "a-limit-recovered",
                  timestamp: "2026-12-31T12:12:01.000Z",
                  agentId: "agent-limit",
                  data: {
                    messageId: "m-limit-recovered",
                    content: "Child recovered cleanly",
                    toolRequests: [],
                  },
                },
              ),
              "utf8",
            );
            await waitFor(() =>
              streamed.some(
                (e) =>
                  e.kind === "event" &&
                  e.event.type === "assistant_text" &&
                  e.event.text === "Child recovered cleanly",
              ),
            );
            const recovered = await driver.getTaskEvents(
              parentId,
              "sub-agent-limit",
            );
            assert.ok(
              recovered?.some(
                (e) =>
                  e.type === "assistant_text" &&
                  e.text === "Child recovered cleanly",
              ),
              "child events must recover once file returns below maxUnreadBytes",
            );
          } finally {
            unsub();
          }
        } finally {
          driver.dispose();
        }
      });
    });
  });

  suite(
    "SessionHub write guards, externalReplies skip & separate 50-row child budget",
    () => {
      test("rejects every mutation on both linked AND orphaned confirmed subagents, skips externalReplies.detail, and bounds child list separately from parents", async () => {
        const parent1 = makeParentSession({
          id: "codex:p1",
          nativeId: "p1",
          updatedAt: "2026-12-31T12:05:00.000Z",
        });
        const parent2 = makeParentSession({
          id: "codex:p2",
          nativeId: "p2",
          updatedAt: "2026-12-31T12:04:00.000Z",
        });
        const linkedChild: UnifiedSession = {
          ...makeParentSession({
            id: "codex:child-linked",
            nativeId: "child-linked",
            title: "Linked subagent",
            source: "subagent",
            controlMode: "discovered",
            capabilities: { ...READ_ONLY_SUBAGENT_CAPABILITIES },
          }),
          lineage: {
            parentSessionId: "codex:p1",
            relation: "subagent",
            label: "Linked",
          },
        };
        // Orphaned native subagent: source === "subagent" with NO `lineage.parentSessionId`.
        const orphanedChild: UnifiedSession = makeParentSession({
          id: "codex:child-orphan",
          nativeId: "child-orphan",
          title: "Orphaned subagent",
          source: "subagent",
          controlMode: "discovered",
          capabilities: { ...READ_ONLY_SUBAGENT_CAPABILITIES },
        });

        const extraChildren: UnifiedSession[] = Array.from(
          { length: SUBAGENT_LIST_LIMIT + 15 },
          (_, i) => ({
            ...makeParentSession({
              id: `codex:sub-${i}`,
              nativeId: `sub-${i}`,
              title: `Sub ${i}`,
              source: "subagent",
              controlMode: "discovered",
              capabilities: { ...READ_ONLY_SUBAGENT_CAPABILITIES },
              updatedAt: `2026-12-31T12:00:${String(i % 60).padStart(2, "0")}.000Z`,
            }),
            lineage: {
              parentSessionId: i === 0 ? "codex:missing-parent" : "codex:p1",
              relation: "subagent",
            },
          }),
        );

        let driverMutationCalls = 0;
        let externalReplyDetailCalls = 0;
        const sessionsById = new Map<string, UnifiedSession>([
          ["p1", parent1],
          ["p2", parent2],
          ["child-linked", linkedChild],
          ["child-orphan", orphanedChild],
        ]);

        const driver: AgentDriver = {
          id: "codex",
          async probe() {
            return {
              id: "codex",
              displayName: "Codex",
              installed: true,
              storageReadable: true,
              sessionCount: 2,
              capabilities: parent1.capabilities,
              warnings: [],
            };
          },
          async listSessions() {
            return [parent1, parent2];
          },
          async listSubagentSessions(parentIds, limit) {
            return extraChildren
              .filter((c) => {
                const pid = c.lineage?.parentSessionId?.replace(/^codex:/, "");
                return Boolean(pid && parentIds.has(pid));
              })
              .slice(0, limit);
          },
          async getSession(nativeId) {
            return sessionsById.get(nativeId);
          },
          async getEvents() {
            return [];
          },
          async sendMessage() {
            driverMutationCalls += 1;
            return { action: "started" };
          },
          async interruptTurn() {
            driverMutationCalls += 1;
          },
          async forkSession() {
            driverMutationCalls += 1;
            return parent1;
          },
          async renameSession() {
            driverMutationCalls += 1;
            return parent1;
          },
          async updateSessionConfig() {
            driverMutationCalls += 1;
            return parent1;
          },
          async deleteSession() {
            driverMutationCalls += 1;
          },
          async enqueueSessionMessage() {
            driverMutationCalls += 1;
            throw new Error("should not reach driver");
          },
          async resumeSessionQueue() {
            driverMutationCalls += 1;
            throw new Error("should not reach driver");
          },
          async clearSessionQueue() {
            driverMutationCalls += 1;
            throw new Error("should not reach driver");
          },
          startWatching() {},
          stopWatching() {},
        };

        const fakeExternalReplies = {
          detail: async (_driver: AgentDriver, session: UnifiedSession) => {
            externalReplyDetailCalls += 1;
            return session;
          },
          pending: () => false,
          clearSession: () => undefined,
          send: async () => {
            driverMutationCalls += 1;
            return { action: "started" as const };
          },
          status: async () => ({ status: "unknown" as const }),
          dispose: () => undefined,
        };

        const hub = new SessionHub([driver]);
        (
          hub as unknown as {
            externalReplies: typeof fakeExternalReplies;
          }
        ).externalReplies = fakeExternalReplies;

        try {
          // 1. Both linked AND orphaned confirmed subagents are identified by helper.
          assert.equal(isConfirmedSubagentSession(linkedChild), true);
          assert.equal(isConfirmedSubagentSession(orphanedChild), true);
          assert.equal(isConfirmedSubagentSession(parent1), false);

          // 2. Every mutation entry point must fail closed with `unsupported` for both children.
          for (const targetId of [linkedChild.id, orphanedChild.id]) {
            const expectRejected = async (fn: () => Promise<unknown>) => {
              await assert.rejects(
                fn,
                (err: unknown) =>
                  err instanceof AgentControlError &&
                  err.code === "unsupported",
              );
            };
            await expectRejected(() =>
              hub.sendMessage(targetId, { text: "hi" }),
            );
            await expectRejected(() =>
              hub.sendMessage(targetId, {
                text: "hi",
                mode: "externalReply",
                externalReplyToken: "tok",
              }),
            );
            await expectRejected(() => hub.interruptTurn(targetId));
            await expectRejected(() =>
              hub.forkSession(targetId, {
                canonicalCwd: "/workspace/demo",
                cwdIdentity: {
                  canonicalPath: "/workspace/demo",
                  dev: 1n,
                  ino: 2n,
                },
              }),
            );
            await expectRejected(() => hub.renameSession(targetId, "New"));
            await expectRejected(() =>
              hub.updateSessionConfig(targetId, { effort: "low" }),
            );
            await expectRejected(() => hub.deleteSession(targetId));
            await expectRejected(() =>
              hub.enqueueSessionMessage(targetId, { text: "queued" }),
            );
            await expectRejected(() => hub.resumeSessionQueue(targetId));
            await expectRejected(() => hub.clearSessionQueue(targetId));
          }
          assert.equal(
            driverMutationCalls,
            0,
            "no driver mutation should ever be called for confirmed subagents",
          );

          // 3. getSessionDetail skips externalReplies.detail for confirmed subagents,
          //    while still calling it for normal parents.
          const detailChild = await hub.getSessionDetail(linkedChild.id);
          assert.equal(detailChild?.id, linkedChild.id);
          assert.equal(externalReplyDetailCalls, 0);
          const detailOrphan = await hub.getSessionDetail(orphanedChild.id);
          assert.equal(detailOrphan?.id, orphanedChild.id);
          assert.equal(externalReplyDetailCalls, 0);
          await hub.getSessionDetail(parent1.id);
          assert.equal(externalReplyDetailCalls, 1);

          // 4. Separate 50-row child budget outside parent limit, scoped to returned parents.
          const withChildren = await hub.listSessions({
            limit: 1,
            includeSubagents: true,
          });
          const parents = withChildren.filter(
            (s) => !isConfirmedSubagentSession(s),
          );
          const children = withChildren.filter((s) =>
            isConfirmedSubagentSession(s),
          );
          assert.equal(parents.length, 1);
          assert.equal(parents[0].id, "codex:p1");
          assert.equal(children.length, SUBAGENT_LIST_LIMIT);
          assert.ok(
            children.every((c) => c.lineage?.parentSessionId === "codex:p1"),
          );
        } finally {
          hub.dispose();
        }
      });
    },
  );

  suite("Podium routes & federation for Phase 3", () => {
    test("serves GET /sessions/{id}/tasks/{taskId}/events (JSON, SSE, paging, 400/404, skips queue hydration) and rejects pinning subagents", async () => {
      await withTempDir("am-p3-routes-", async (tmpDir) => {
        const parent = makeParentSession();
        const childEvents: UnifiedEvent[] = [
          {
            seq: 1,
            ts: "2026-12-31T12:00:01.000Z",
            type: "user_message",
            id: "cu1",
            text: "Child turn 1",
          },
          {
            seq: 2,
            ts: "2026-12-31T12:00:02.000Z",
            type: "assistant_text",
            id: "ca1",
            text: "Child answer 1",
          },
          {
            seq: 3,
            ts: "2026-12-31T12:00:03.000Z",
            type: "user_message",
            id: "cu2",
            text: "Child turn 2",
          },
          {
            seq: 4,
            ts: "2026-12-31T12:00:04.000Z",
            type: "assistant_text",
            id: "ca2",
            text: "Child answer 2",
          },
        ];
        const linkedChild: UnifiedSession = {
          ...makeParentSession({
            id: "codex:c1",
            nativeId: "c1",
            source: "subagent",
            controlMode: "discovered",
            capabilities: { ...READ_ONLY_SUBAGENT_CAPABILITIES },
          }),
          lineage: { parentSessionId: parent.id, relation: "subagent" },
        };

        let taskListener: ((ev: SessionStreamEvent) => void) | undefined;
        let taskUnsubCount = 0;
        let queueLookupCount = 0;
        const childJournal = new TurnJournal(() => undefined);

        const driver: AgentDriver = {
          id: "codex",
          async probe() {
            return {
              id: "codex",
              displayName: "Codex",
              installed: true,
              storageReadable: true,
              sessionCount: 1,
              capabilities: parent.capabilities,
              warnings: [],
            };
          },
          async listSessions() {
            return [parent];
          },
          async listSubagentSessions() {
            return [linkedChild];
          },
          async getSession(nativeId) {
            if (nativeId === "parent-1") {
              return parent;
            }
            if (nativeId === "c1") {
              return linkedChild;
            }
            return undefined;
          },
          async getEvents() {
            return [];
          },
          getTaskTurnJournal(nativeId, taskId) {
            if (nativeId === "parent-1" && taskId === "sub-c1") {
              return childJournal;
            }
            return undefined;
          },
          async getTaskEvents(nativeId, taskId, afterSeq = 0) {
            if (nativeId === "parent-1" && taskId === "sub-c1") {
              return childEvents.filter((e) => e.seq > afterSeq);
            }
            return undefined;
          },
          async subscribeTaskEvents(nativeId, taskId, listener) {
            if (nativeId === "parent-1" && taskId === "sub-c1") {
              taskListener = listener;
              return () => {
                taskUnsubCount += 1;
                taskListener = undefined;
              };
            }
            return undefined;
          },
          async getSessionQueue() {
            queueLookupCount += 1;
            throw new Error(
              "queue should not be hydrated for child task streams",
            );
          },
          startWatching() {},
          stopWatching() {},
        };

        const hub = new SessionHub([driver], { idleGraceMs: 0 });
        const origCachedHostQueue = hub.getCachedHostQueueSnapshot.bind(hub);
        hub.getCachedHostQueueSnapshot = (sid: string) => {
          queueLookupCount += 1;
          return origCachedHostQueue(sid);
        };
        const app = new OpenAPIHono();
        registerPodiumRoutes(app, { hub, getHomedir: () => tmpDir });

        try {
          // 1. JSON snapshot + turnLimit paging.
          const jsonRes = await localRequest(
            app,
            "/sessions/codex%3Aparent-1/tasks/sub-c1/events?turnLimit=1",
          );
          assert.equal(jsonRes.status, 200);
          const paged = (await jsonRes.json()) as UnifiedEvent[];
          assert.deepEqual(
            paged.map((e) => e.seq),
            [3, 4],
          );

          // 2. Invalid taskId -> 400; unknown taskId -> 404.
          const badIdRes = await localRequest(
            app,
            "/sessions/codex%3Aparent-1/tasks/bad%20id!/events",
          );
          assert.equal(badIdRes.status, 400);

          const missingRes = await localRequest(
            app,
            "/sessions/codex%3Aparent-1/tasks/sub-missing/events",
          );
          assert.equal(missingRes.status, 404);

          // 3. SSE stream replays events, emits replay_complete, streams live event, and never emits queue_state.
          const sseRes = await localRequest(
            app,
            "/sessions/codex%3Aparent-1/tasks/sub-c1/events?stream=1&turnLimit=1",
          );
          assert.equal(sseRes.status, 200);
          setTimeout(() => {
            taskListener?.({
              kind: "event",
              event: {
                seq: 5,
                ts: "2026-12-31T12:00:05.000Z",
                type: "assistant_text",
                id: "ca-live",
                text: "Live child SSE",
              },
            });
          }, 30);
          const sseText = await readSseUntil(sseRes, (t) =>
            t.includes("Live child SSE"),
          );
          const frames = parseSseFrames(sseText);
          const replayCompleteFrame = frames.find(
            (f) => f.event === "replay_complete",
          );
          assert.ok(replayCompleteFrame);
          // Regression (P3-10): child SSE replay_complete carries generation & outcomePages,
          // and JSON `includeOutcomes=1` returns 200 on matching generation / 409 on stale.
          const replayMeta = replayCompleteFrame.data as {
            generation?: string;
            outcomePages?: boolean;
          };
          assert.equal(replayMeta.generation, childJournal.generation);
          assert.equal(replayMeta.outcomePages, true);
          const outcomePageRes = await localRequest(
            app,
            `/sessions/codex%3Aparent-1/tasks/sub-c1/events?turnLimit=1&beforeSeq=3&includeOutcomes=1&generation=${encodeURIComponent(childJournal.generation)}`,
          );
          assert.equal(outcomePageRes.status, 200);
          const outcomePage = (await outcomePageRes.json()) as {
            generation: string;
            events: UnifiedEvent[];
            outcomes: unknown[];
          };
          assert.equal(outcomePage.generation, childJournal.generation);
          assert.deepEqual(
            outcomePage.events.map((e) => e.seq),
            [1, 2],
          );
          const staleOutcomeRes = await localRequest(
            app,
            "/sessions/codex%3Aparent-1/tasks/sub-c1/events?turnLimit=1&beforeSeq=3&includeOutcomes=1&generation=stale-gen",
          );
          assert.equal(staleOutcomeRes.status, 409);

          assert.equal(
            frames.some((f) => f.event === "queue_state"),
            false,
            "child task stream must never emit queue_state",
          );
          assert.ok(
            frames.some(
              (f) =>
                f.event === "event" &&
                (f.data as UnifiedEvent).type === "assistant_text" &&
                (f.data as Extract<UnifiedEvent, { type: "assistant_text" }>)
                  .text === "Live child SSE",
            ),
          );
          assert.equal(
            queueLookupCount,
            0,
            "child task stream must skip Host queue hydration",
          );

          // 4. POST /podium/pins rejects confirmed subagents (400 with handler message, P3-16).
          const pinRes = await localRequest(app, "/podium/pins", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              pin: { sessionId: "codex:c1" },
              pinned: true,
            }),
          });
          assert.equal(pinRes.status, 400);
          const pinErr = (await pinRes.json()) as { message?: string };
          assert.equal(pinErr.message, "Subagent sessions cannot be pinned.");

          // 5. Regression (P3-09): aborting/closing SSE while `subscribeTaskEvents`
          // is still awaiting must immediately invoke the returned unsubscribe.
          let releasePendingSub!: () => void;
          const origSub = driver.subscribeTaskEvents!;
          const beforeUnsub = taskUnsubCount;
          driver.subscribeTaskEvents = async (nid, tid, listener) => {
            await new Promise<void>((resolve) => {
              releasePendingSub = resolve;
            });
            return origSub(nid, tid, listener);
          };
          const abortCtrl = new AbortController();
          const abortSsePromise = Promise.resolve(
            localRequest(
              app,
              "/sessions/codex%3Aparent-1/tasks/sub-c1/events?stream=1",
              { signal: abortCtrl.signal },
            ),
          );
          await waitFor(() => Boolean(releasePendingSub));
          abortCtrl.abort();
          await sleep(20);
          releasePendingSub();
          await abortSsePromise.catch(() => undefined);
          await waitFor(() => taskUnsubCount > beforeUnsub);
        } finally {
          hub.dispose();
        }
      });
    });

    test("federates includeSubagents=1 without polluting sessionsCache, rewrites lineage single-hop, and returns 501 for task events on legacy peers", async function () {
      this.timeout(10_000);
      const peerModernId = "peer1111";
      const peerLegacyId = "peer2222";
      const context = createFakeExtensionContext(
        "local-node-p3",
        {
          [PODIUM_ENDPOINTS_STATE_KEY]: [
            {
              id: peerModernId,
              name: "Modern Peer",
              baseUrl: "http://127.0.0.1:26111",
              enabled: true,
              hasApiKey: true,
              secretRef: "sec-mod",
              nodeId: "node-modern",
              createdAt: TS,
              updatedAt: TS,
            },
            {
              id: peerLegacyId,
              name: "Legacy Peer",
              baseUrl: "http://127.0.0.1:26222",
              enabled: true,
              hasApiKey: true,
              secretRef: "sec-leg",
              nodeId: "node-legacy",
              createdAt: TS,
              updatedAt: TS,
            },
          ],
        },
        {
          [`agent-maestro.endpointApiKey.${peerModernId}.sec-mod`]:
            JSON.stringify({
              v: 1,
              baseUrl: "http://127.0.0.1:26111",
              apiKey: "modern-admin-key-0123456789",
            }),
          [`agent-maestro.endpointApiKey.${peerLegacyId}.sec-leg`]:
            JSON.stringify({
              v: 1,
              baseUrl: "http://127.0.0.1:26222",
              apiKey: "legacy-admin-key-0123456789",
            }),
        },
      );

      const remoteParent = makeParentSession({
        id: "codex:r-parent",
        nativeId: "r-parent",
        title: "Remote Parent",
      });
      const remoteChild: UnifiedSession = {
        ...makeParentSession({
          id: "codex:r-child",
          nativeId: "r-child",
          title: "Remote Child",
          source: "subagent",
          controlMode: "discovered",
          capabilities: { ...READ_ONLY_SUBAGENT_CAPABILITIES },
        }),
        lineage: {
          parentSessionId: "codex:r-parent",
          relation: "subagent",
          label: "Remote Worker",
        },
      };
      // Already-federated child from a second hop must NOT be re-wrapped.
      const nestedHopChild: UnifiedSession = {
        ...makeParentSession({
          id: "ep:hop2:codex:deep",
          nativeId: "deep",
          source: "subagent",
          controlMode: "discovered",
          capabilities: { ...READ_ONLY_SUBAGENT_CAPABILITIES },
        }),
        lineage: {
          parentSessionId: "ep:hop2:codex:p",
          relation: "subagent",
        },
      };

      const requestedPaths: string[] = [];
      const jsonMock = mock.method(
        transport,
        "safePeerJsonRequest",
        async (input: transport.PeerJsonRequestInput) => {
          requestedPaths.push(`${input.baseUrl}${input.path}`);
          const target = normalizeAndValidateEndpointUrl(input.baseUrl);
          const isLegacy = input.baseUrl.includes("26222");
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
                nodeId: isLegacy ? "node-legacy" : "node-modern",
                hostname: isLegacy ? "legacy" : "modern",
                version: "3.0.0",
                platform: "linux",
                pathSeparator: "/",
                protocolVersion: 1,
                authRequired: true,
                features: isLegacy
                  ? LOCAL_PODIUM_NODE_FEATURES.filter(
                      (f) => f !== SUBAGENT_TRANSCRIPTS_V1_FEATURE,
                    )
                  : [...LOCAL_PODIUM_NODE_FEATURES],
              }),
            };
          }
          if (input.path.includes("includeSubagents=1")) {
            return {
              target,
              status: 200,
              headers: { "content-type": "application/json" },
              bodyText: JSON.stringify([
                remoteParent,
                remoteChild,
                nestedHopChild,
              ]),
            };
          }
          if (input.path.startsWith("/api/v1/sessions")) {
            if (input.path.includes("/tasks/sub-r-child/events")) {
              return {
                target,
                status: 200,
                headers: { "content-type": "application/json" },
                bodyText: JSON.stringify([
                  {
                    seq: 1,
                    ts: TS,
                    type: "user_message",
                    id: "rc-u1",
                    text: "Remote child prompt",
                  },
                ]),
              };
            }
            return {
              target,
              status: 200,
              headers: { "content-type": "application/json" },
              bodyText: JSON.stringify([remoteParent]),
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

      const hub = new SessionHub([]);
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

        // 1. `GET /sessions?includeSubagents=1` fetches modern peer on demand,
        //    rewrites single-hop lineage, skips legacy peer child fetch, and does NOT
        //    pollute parent-only `sessionsCache`.
        const listRes = await localRequest(app, "/sessions?includeSubagents=1");
        assert.equal(listRes.status, 200);
        const rows = (await listRes.json()) as UnifiedSession[];
        const child = rows.find(
          (r) => r.id === `ep:${peerModernId}:codex:r-child`,
        );
        assert.ok(child, "expected federated child session");
        assert.equal(
          child.lineage?.parentSessionId,
          `ep:${peerModernId}:codex:r-parent`,
        );
        // Anti-loop: already-federated nestedHopChild must be filtered out.
        assert.equal(
          rows.some((r) => r.nativeId === "deep"),
          false,
        );
        // Legacy peer was NOT queried with includeSubagents=1.
        assert.equal(
          requestedPaths.some(
            (p) => p.includes("26222") && p.includes("includeSubagents=1"),
          ),
          false,
        );
        // Default parent-only list remains completely free of child rows.
        const defaultRes = await localRequest(app, "/sessions");
        const defaultRows = (await defaultRes.json()) as UnifiedSession[];
        assert.equal(
          defaultRows.some((r) => isConfirmedSubagentSession(r)),
          false,
          "sessionsCache must not be polluted by includeSubagents=1",
        );

        // 2. Federated task events succeed on modern peer and return 501 on legacy peer.
        const modernTaskRes = await localRequest(
          app,
          `/sessions/${encodeURIComponent(`ep:${peerModernId}:codex:r-parent`)}/tasks/sub-r-child/events`,
        );
        assert.equal(modernTaskRes.status, 200);
        const modernEvents = (await modernTaskRes.json()) as UnifiedEvent[];
        assert.equal(modernEvents.length, 1);
        assert.equal(modernEvents[0].type, "user_message");

        const legacyTaskRes = await localRequest(
          app,
          `/sessions/${encodeURIComponent(`ep:${peerLegacyId}:codex:r-parent`)}/tasks/sub-r-child/events`,
        );
        assert.equal(legacyTaskRes.status, 501);
        const legacyBody = (await legacyTaskRes.json()) as { code?: string };
        assert.equal(legacyBody.code, "endpoint_feature_unsupported");

        // Pre-Phase-3 peer (advertises `background_tasks_v1` but NOT
        // `subagent_transcripts_v1`) must also fail closed with 501 on SSE.
        const legacySseRes = await localRequest(
          app,
          `/sessions/${encodeURIComponent(`ep:${peerLegacyId}:codex:r-parent`)}/tasks/sub-r-child/events?stream=1`,
          { headers: { accept: "text/event-stream" } },
        );
        assert.equal(legacySseRes.status, 501);
        const legacySseBody = (await legacySseRes.json()) as { code?: string };
        assert.equal(legacySseBody.code, "endpoint_feature_unsupported");
      } finally {
        unsubFed();
        await mgr.stop();
        hub.dispose();
        streamMock.mock.restore();
        jsonMock.mock.restore();
      }
    });

    test("retains completed includeSubagents=1 peer snapshot after fastProbeWaitMs without polluting parent-only sessionsCache", async () => {
      const slowPeerId = "peer3333";
      const context = createFakeExtensionContext(
        "local-node-p3-slow",
        {
          [PODIUM_ENDPOINTS_STATE_KEY]: [
            {
              id: slowPeerId,
              name: "Slow Modern Peer",
              baseUrl: "http://127.0.0.1:26333",
              enabled: true,
              hasApiKey: true,
              secretRef: "sec-slow",
              nodeId: "node-slow",
              createdAt: TS,
              updatedAt: TS,
            },
          ],
        },
        {
          [`agent-maestro.endpointApiKey.${slowPeerId}.sec-slow`]:
            JSON.stringify({
              v: 1,
              baseUrl: "http://127.0.0.1:26333",
              apiKey: "slow-admin-key-0123456789",
            }),
        },
      );

      const remoteParent = makeParentSession({
        id: "codex:slow-parent",
        nativeId: "slow-parent",
        title: "Slow Parent",
      });
      const remoteChild: UnifiedSession = {
        ...makeParentSession({
          id: "codex:slow-child",
          nativeId: "slow-child",
          title: "Slow Child",
          source: "subagent",
          controlMode: "discovered",
          capabilities: { ...READ_ONLY_SUBAGENT_CAPABILITIES },
        }),
        lineage: {
          parentSessionId: "codex:slow-parent",
          relation: "subagent",
          label: "Slow Worker",
        },
      };

      let slowFetchCount = 0;
      let releaseSlowFetch!: () => void;
      const slowFetchGate = new Promise<void>((resolve) => {
        releaseSlowFetch = resolve;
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
                nodeId: "node-slow",
                hostname: "slow",
                version: "3.0.0",
                platform: "linux",
                pathSeparator: "/",
                protocolVersion: 1,
                authRequired: true,
                features: [...LOCAL_PODIUM_NODE_FEATURES],
              }),
            };
          }
          if (input.path.includes("includeSubagents=1")) {
            slowFetchCount += 1;
            await slowFetchGate;
            return {
              target,
              status: 200,
              headers: { "content-type": "application/json" },
              bodyText: JSON.stringify([remoteParent, remoteChild]),
            };
          }
          if (input.path.startsWith("/api/v1/sessions")) {
            return {
              target,
              status: 200,
              headers: { "content-type": "application/json" },
              bodyText: JSON.stringify([remoteParent]),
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

      const hub = new SessionHub([]);
      const mgr = new EndpointManager({
        context,
        getAuthRequired: () => true,
        probeErrorFloorMs: 0,
        fastProbeWaitMs: 30,
      });
      const app = new OpenAPIHono();
      registerPodiumRoutes(app, { hub, endpointManager: mgr });
      mgr.resume();
      const unsubFed = mgr.subscribeFederatedEvents(() => undefined);

      try {
        await waitFor(
          () =>
            mgr.listPublicEndpoints().filter((e) => e.status === "connected")
              .length === 1,
          5_000,
        );

        // First call exceeds `fastProbeWaitMs` and falls back to parent-only cache.
        const firstRes = await localRequest(
          app,
          "/sessions?includeSubagents=1",
        );
        assert.equal(firstRes.status, 200);
        const firstRows = (await firstRes.json()) as UnifiedSession[];
        assert.ok(
          firstRows.some((r) => r.id === `ep:${slowPeerId}:codex:slow-parent`),
        );
        assert.equal(
          firstRows.some((r) => r.id === `ep:${slowPeerId}:codex:slow-child`),
          false,
        );

        // Complete the in-flight slow opt-in fetch and verify subsequent
        // refresh immediately surfaces the retained subagent row without
        // starting a duplicate slow fetch or polluting parent-only `sessionsCache`.
        releaseSlowFetch();
        await waitFor(async () => {
          const nextRes = await localRequest(
            app,
            "/sessions?includeSubagents=1",
          );
          const nextRows = (await nextRes.json()) as UnifiedSession[];
          return nextRows.some(
            (r) => r.id === `ep:${slowPeerId}:codex:slow-child`,
          );
        }, 5_000);
        assert.equal(
          slowFetchCount,
          1,
          "subsequent refresh should serve retained opt-in subagent cache without re-fetching",
        );

        const defaultRes = await localRequest(app, "/sessions");
        const defaultRows = (await defaultRes.json()) as UnifiedSession[];
        assert.equal(
          defaultRows.some((r) => isConfirmedSubagentSession(r)),
          false,
          "parent-only sessionsCache must remain free of subagent rows",
        );
      } finally {
        releaseSlowFetch();
        unsubFed();
        await mgr.stop();
        hub.dispose();
        streamMock.mock.restore();
        jsonMock.mock.restore();
      }
    });
  });
});
