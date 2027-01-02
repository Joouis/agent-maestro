import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import type { CodexAppServerClient } from "../../agents/drivers/codexAppServerClient";
import {
  CodexDriver,
  CodexRolloutNormalizer,
  inferSessionStatus,
} from "../../agents/drivers/codexDriver";
import { JsonlTailer } from "../../agents/jsonlTailer";

async function writeJsonl(filePath: string, records: unknown[]): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const content = `${records.map((r) => JSON.stringify(r)).join("\n")}\n`;
  await fs.writeFile(filePath, content, "utf8");
}

suite("CodexDriver Test Suite", () => {
  let tmpDir: string;

  setup(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-codex-driver-"));
  });

  teardown(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  suite("CodexRolloutNormalizer", () => {
    test("does not confirm an edited Codex reply from a lossy display string", () => {
      for (const content of [
        [{ type: "text", text: "  keep" }],
        [
          { type: "text", text: "keep" },
          { type: "image", url: "local" },
        ],
        [
          { type: "text", text: "ke" },
          { type: "text", text: "ep" },
        ],
      ]) {
        const n = new CodexRolloutNormalizer("demo", "2026-12-18T01:00:00Z");
        const item = { type: "UserMessage", client_id: "original", content };
        const [event] = n.feedLine(
          JSON.stringify({
            type: "event_msg",
            payload: { type: "item_completed", item },
          }),
        );
        assert.ok(event?.type === "user_message");
        assert.equal(event.text, "keep");
        assert.equal(event.clientId, undefined);
      }
    });
    test("strips internal parts before joining Codex goal content", () => {
      for (const type of ["event_msg", "response_item"]) {
        const n = new CodexRolloutNormalizer("demo", "2026-12-18T01:00:00Z");
        const content = [
          { text: "<codex_internal_context>hidden</codex_internal_context>" },
          { text: "<external_goal_objective>Plan</external_goal_objective>" },
        ];
        const payload =
          type === "event_msg"
            ? { type: "item_completed", item: { type: "UserMessage", content } }
            : { type: "message", role: "user", content };
        const [event] = n.feedLine(JSON.stringify({ type, payload }));
        assert.ok(event?.type === "user_message");
        assert.strictEqual(event.text, "/goal Plan");
        assert.strictEqual(n.meta.title, "/goal Plan");
      }
    });
    test("keeps a Desktop goal in mixed history once, across read boundaries and automatic updates", () => {
      const n = new CodexRolloutNormalizer("demo", "2026-12-18T01:00:00Z");
      const feed = (type: string, payload: object) =>
        n.feedLine(JSON.stringify({ type, payload }));
      const item = (type: string, text: string) =>
        feed("event_msg", {
          type: "item_completed",
          item: { id: "text", type, content: [{ type: "Text", text }] },
        });
      const update = (status: string, tokensUsed: number) =>
        feed("event_msg", {
          type: "thread_goal_updated",
          threadId: "demo",
          goal: {
            threadId: "demo",
            objective: "Build\nand test",
            createdAt: 10,
            updatedAt: 10 + tokensUsed,
            status,
            tokensUsed,
          },
        });
      const wrapper = (text: string) =>
        feed("response_item", {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text }],
        });
      item("UserMessage", "Hello");
      item("AgentMessage", "Hi");
      feed("event_msg", { type: "task_complete", turn_id: "prior" });
      assert.deepStrictEqual(update("active", 0), []);
      const start = feed("event_msg", {
        type: "task_started",
        turn_id: "goal-turn",
      });
      assert.strictEqual(start.length, 2);
      const goal = start[1];
      assert.ok(goal.type === "user_message");
      assert.strictEqual(goal.turnId, "goal-turn");
      assert.strictEqual(goal.text, "/goal Build\nand test");
      assert.deepStrictEqual(
        wrapper(
          "<external_goal_objective>Build\nand test</external_goal_objective>",
        ),
        [],
      );
      assert.deepStrictEqual(
        wrapper(
          '<codex_internal_context source="goal">private instructions</codex_internal_context>',
        ),
        [],
      );
      assert.deepStrictEqual(
        item(
          "UserMessage",
          "<external_goal_objective>Build\nand test</external_goal_objective>",
        ),
        [],
      );
      assert.deepStrictEqual(update("active", 12), []);
      feed("event_msg", { type: "task_complete", turn_id: "goal-turn" });
      update("complete", 22);
      update("active", 24);
      assert.strictEqual(
        feed("event_msg", { type: "task_started", turn_id: "auto" }).length,
        1,
      );
      const [next] = wrapper(
        "<external_goal_objective>Next</external_goal_objective>",
      );
      assert.ok(next.type === "user_message" && next.text === "/goal Next");
      assert.deepStrictEqual(n.flushFallbackMessages(), []);
    });
    test("normalizes modern Codex rollout records and deduplicates response_item mirrors", () => {
      const normalizer = new CodexRolloutNormalizer(
        "fallback-id",
        "2026-12-09T00:00:00.000Z",
      );

      const records = [
        {
          timestamp: "2026-12-09T01:00:00.000Z",
          type: "session_meta",
          payload: {
            id: "00000000-0000-4000-8000-000000000001",
            timestamp: "2026-12-09T01:00:00.000Z",
            cwd: "/workspace/demo-repo",
            source: "vscode",
            originator: "codex-tui",
          },
        },
        {
          timestamp: "2026-12-09T01:00:01.000Z",
          type: "event_msg",
          payload: { type: "task_started", turn_id: "turn_1" },
        },
        // Developer & AGENTS.md boilerplate must be filtered.
        {
          timestamp: "2026-12-09T01:00:01.100Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "developer",
            content: [{ type: "input_text", text: "System prompt" }],
          },
        },
        {
          timestamp: "2026-12-09T01:00:01.200Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: "# AGENTS.md instructions for /workspace/demo-repo\n...",
              },
            ],
          },
        },
        {
          timestamp: "2026-12-09T01:00:02.000Z",
          type: "event_msg",
          payload: {
            type: "item_completed",
            item: {
              type: "UserMessage",
              id: "u1",
              client_id: "podium-request",
              content: [{ type: "text", text: "Fix the failing unit test" }],
            },
          },
        },
        // Empty encrypted-only reasoning must be skipped.
        {
          timestamp: "2026-12-09T01:00:03.000Z",
          type: "event_msg",
          payload: {
            type: "item_completed",
            item: {
              type: "Reasoning",
              id: "r-empty",
              summary_text: [],
              raw_content: [],
            },
          },
        },
        // Non-empty reasoning summary is emitted.
        {
          timestamp: "2026-12-09T01:00:04.000Z",
          type: "event_msg",
          payload: {
            type: "item_completed",
            item: {
              type: "Reasoning",
              id: "r1",
              summary_text: ["Checking test failures"],
              raw_content: [],
            },
          },
        },
        // exec_command function_call + CommandExecution + function_call_output -> only 1 shell tool_call + 1 tool_result.
        {
          timestamp: "2026-12-09T01:00:05.000Z",
          type: "response_item",
          payload: {
            type: "function_call",
            name: "exec_command",
            call_id: "call_shell_1",
            arguments: '{"cmd":"pnpm test"}',
          },
        },
        {
          timestamp: "2026-12-09T01:00:06.000Z",
          type: "event_msg",
          payload: {
            type: "item_completed",
            turn_id: "turn_1",
            item: {
              type: "CommandExecution",
              id: "call_shell_1",
              command: ["/usr/bin/bash", "-lc", "pnpm test"],
              cwd: "file:///workspace/demo-repo",
              status: "completed",
              exit_code: 0,
              aggregated_output: "all passed\n",
            },
          },
        },
        // CommandExecution whose parsed_cmd is purely "read" classifies as file_read.
        {
          timestamp: "2026-12-09T01:00:06.200Z",
          type: "event_msg",
          payload: {
            type: "item_completed",
            turn_id: "turn_1",
            item: {
              type: "CommandExecution",
              id: "call_read_1",
              command: ["/usr/bin/bash", "-lc", "sed -n '1,40p' src/app.ts"],
              parsed_cmd: [
                { type: "read", path: "src/app.ts", name: "app.ts" },
              ],
              cwd: "file:///workspace/demo-repo",
              status: "completed",
              exit_code: 0,
              aggregated_output: "export const ok = true;\n",
            },
          },
        },
        // CommandExecution whose parsed_cmd is "search" classifies as search.
        {
          timestamp: "2026-12-09T01:00:06.300Z",
          type: "event_msg",
          payload: {
            type: "item_completed",
            turn_id: "turn_1",
            item: {
              type: "CommandExecution",
              id: "call_search_1",
              command: ["/usr/bin/bash", "-lc", "rg -n foo src/"],
              parsed_cmd: [{ type: "search", query: "foo", path: "src/" }],
              cwd: "file:///workspace/demo-repo",
              status: "completed",
              exit_code: 0,
              aggregated_output: "src/app.ts:1:foo\n",
            },
          },
        },
        {
          timestamp: "2026-12-09T01:00:06.100Z",
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call_shell_1",
            output: "Process exited with code 0",
          },
        },
        // Non-shell function_call + output is emitted normally.
        {
          timestamp: "2026-12-09T01:00:06.500Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call",
            name: "exec",
            namespace: "functions",
            call_id: "call_exec_wrapper_1",
            input:
              'const r = await tools.exec_command({cmd:"ls"}); text(r.output);',
          },
        },
        {
          timestamp: "2026-12-09T01:00:06.600Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call_output",
            call_id: "call_exec_wrapper_1",
            output: "Script completed",
          },
        },
        {
          timestamp: "2026-12-09T01:00:07.000Z",
          type: "response_item",
          payload: {
            type: "function_call",
            name: "list_agents",
            namespace: "collaboration",
            call_id: "call_collab_1",
            arguments: "{}",
          },
        },
        {
          timestamp: "2026-12-09T01:00:07.500Z",
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call_collab_1",
            output: '{"agents":[]}',
          },
        },
        // Commentary preamble + final AgentMessage + mirrored assistant response_item.
        {
          timestamp: "2026-12-09T01:00:07.800Z",
          type: "event_msg",
          payload: {
            type: "item_completed",
            turn_id: "turn_1",
            item: {
              type: "AgentMessage",
              id: "a-pre",
              phase: "commentary",
              content: [{ type: "Text", text: "Checking the test suite." }],
            },
          },
        },
        {
          timestamp: "2026-12-09T01:00:08.000Z",
          type: "event_msg",
          payload: {
            type: "item_completed",
            turn_id: "turn_1",
            item: {
              type: "AgentMessage",
              id: "a1",
              phase: "final_answer",
              content: [{ type: "Text", text: "All tests pass now." }],
            },
          },
        },
        {
          timestamp: "2026-12-09T01:00:08.100Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "All tests pass now." }],
          },
        },
        {
          timestamp: "2026-12-09T01:00:09.000Z",
          type: "event_msg",
          payload: { type: "task_complete" },
        },
      ];

      const events = records.flatMap((r) =>
        normalizer.feedLine(JSON.stringify(r)),
      );
      events.push(...normalizer.flushFallbackMessages());

      assert.ok(
        events[1].type === "user_message" &&
          events[1].clientId === "podium-request",
      );

      assert.deepStrictEqual(
        events.map((e) => e.type),
        [
          "turn_status",
          "user_message",
          "assistant_thinking",
          "tool_call",
          "tool_result",
          "tool_call",
          "tool_result",
          "tool_call",
          "tool_result",
          "tool_call",
          "tool_result",
          "assistant_text",
          "assistant_text",
          "turn_status",
        ],
      );

      const shellCall = events[3];
      assert.strictEqual(shellCall.type, "tool_call");
      assert.strictEqual(shellCall.name, "shell");
      assert.strictEqual(shellCall.kind, "command");
      assert.strictEqual(shellCall.summary, "pnpm test");
      assert.strictEqual(shellCall.turnId, "turn_1");
      assert.deepStrictEqual(shellCall.input, {
        command: "pnpm test",
        cwd: "/workspace/demo-repo",
      });
      assert.strictEqual(shellCall.status, "done");

      const shellResult = events[4];
      assert.strictEqual(shellResult.type, "tool_result");
      assert.strictEqual(shellResult.exitCode, 0);
      assert.strictEqual(shellResult.isError, false);
      assert.strictEqual(shellResult.output, "all passed\n");

      const readCall = events[5];
      assert.strictEqual(readCall.type, "tool_call");
      assert.strictEqual(readCall.kind, "file_read");
      assert.strictEqual(readCall.summary, "Read src/app.ts");

      const searchCall = events[7];
      assert.strictEqual(searchCall.type, "tool_call");
      assert.strictEqual(searchCall.kind, "search");
      assert.strictEqual(searchCall.summary, 'Search "foo" in src/');

      const collabCall = events[9];
      assert.strictEqual(collabCall.type, "tool_call");
      assert.strictEqual(collabCall.name, "collaboration.list_agents");
      assert.strictEqual(collabCall.kind, "other");
      assert.strictEqual(collabCall.summary, undefined);

      const commentaryMsg = events[11];
      assert.strictEqual(commentaryMsg.type, "assistant_text");
      assert.strictEqual(commentaryMsg.phase, "commentary");

      const finalMsg = events[12];
      assert.strictEqual(finalMsg.type, "assistant_text");
      assert.strictEqual(finalMsg.phase, "final");

      const nowMs = Date.parse("2026-12-09T01:00:10.000Z");
      const session = normalizer.buildSession(nowMs - 1000, nowMs);
      assert.strictEqual(
        session.id,
        "codex:00000000-0000-4000-8000-000000000001",
      );
      assert.strictEqual(session.title, "Fix the failing unit test");
      assert.strictEqual(session.cwd, "/workspace/demo-repo");
      assert.strictEqual(session.source, "vscode");
      assert.strictEqual(session.status, "idle");
    });

    test("falls back to response_item user/assistant messages when item_completed is absent", () => {
      const normalizer = new CodexRolloutNormalizer(
        "legacy-1",
        "2026-12-09T00:00:00.000Z",
      );
      const records = [
        {
          timestamp: "2026-12-09T01:00:00.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "<environment_context>..." }],
          },
        },
        {
          timestamp: "2026-12-09T01:00:01.000Z",
          type: "response_item",
          payload: {
            type: "message",
            id: "m1",
            role: "user",
            content: [{ type: "input_text", text: "Legacy question" }],
          },
        },
        {
          timestamp: "2026-12-09T01:00:02.000Z",
          type: "response_item",
          payload: {
            type: "message",
            id: "m2",
            role: "assistant",
            content: [{ type: "output_text", text: "Legacy answer" }],
          },
        },
      ];
      const events = [
        ...records.flatMap((r) => normalizer.feedLine(JSON.stringify(r))),
        ...normalizer.flushFallbackMessages(),
      ];
      assert.strictEqual(events.length, 2);
      assert.strictEqual(events[0].type, "user_message");
      assert.strictEqual(events[1].type, "assistant_text");
      assert.strictEqual(normalizer.meta.title, "Legacy question");
    });

    test("preserves legacy assistant code indentation without changing message IDs", () => {
      const read = (text: string) => {
        const n = new CodexRolloutNormalizer("legacy", "2026-12-18T01:00:00Z");
        n.feedLine(
          JSON.stringify({
            type: "response_item",
            payload: { type: "message", role: "assistant", content: text },
          }),
        );
        const [event] = n.flushFallbackMessages();
        assert.ok(event.type === "assistant_text");
        return event;
      };
      const example = '    ::browser-complete{title="Checked the preview"}';
      const message = read(example);
      assert.strictEqual(message.text, example);
      assert.strictEqual(message.id, read(example.trim()).id);
    });

    test("preserves the order of legacy prompts, tool calls and replies across reads", () => {
      const n = new CodexRolloutNormalizer("legacy", new Date().toISOString());
      const batch = (timestamp: string) => {
        const payloads = [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "check" }],
          },
          {
            type: "function_call",
            name: "check",
            call_id: "read",
            arguments: "{}",
          },
          { type: "function_call_output", call_id: "read", output: "OK" },
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "done" }],
          },
        ];
        return n.flushFallbackMessages(
          payloads.flatMap((payload) =>
            n.feedLine(
              JSON.stringify({ type: "response_item", timestamp, payload }),
            ),
          ),
        );
      };
      const first = batch("2026-12-14T12:00:00Z"),
        second = batch("2026-12-14T12:01:00Z");
      const cold = new CodexRolloutNormalizer(
        "legacy",
        new Date().toISOString(),
      );
      cold.feedLine(
        JSON.stringify({
          type: "response_item",
          timestamp: "2026-12-14T12:01:00Z",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "check" }],
          },
        }),
      );
      const retained = cold.flushFallbackMessages()[0];
      assert.ok(
        retained.type === "user_message" &&
          second[0].type === "user_message" &&
          retained.id === second[0].id &&
          retained.seq !== second[0].seq,
      );
      assert.deepEqual(
        first.map((e) => e.type),
        ["user_message", "tool_call", "tool_result", "assistant_text"],
      );
      assert.deepEqual(
        [...first, ...second].map((e) => e.seq),
        [1, 2, 3, 4, 5, 6, 7, 8],
      );
      assert.ok(
        first[0].type === "user_message" &&
          second[0].type === "user_message" &&
          first[0].id !== second[0].id,
      );
    });

    test("legacy message identity does not inherit the time a file was opened", () => {
      const read = (now: string, turnId?: string) => {
        const n = new CodexRolloutNormalizer("legacy", now);
        n.feedLine(
          JSON.stringify({
            type: "response_item",
            payload: {
              type: "message",
              turn_id: turnId,
              role: "user",
              content: [{ type: "input_text", text: "retained" }],
            },
          }),
        );
        const msg = n.flushFallbackMessages()[0];
        assert.ok(msg.type === "user_message");
        return msg.id;
      };
      assert.equal(read("2026-12-14T01:00:00Z"), read("2026-12-14T02:00:00Z"));
      assert.notEqual(
        read("2026-12-14T01:00:00Z", "t1"),
        read("2026-12-14T01:00:00Z", "t2"),
      );
    });

    test("keeps Desktop and CLI request errors on their finished turns without locking the session", () => {
      const now = Date.now();
      const n = new CodexRolloutNormalizer(
        "thread",
        new Date(now).toISOString(),
      );
      const feed = (payload: object) =>
        n.feedLine(JSON.stringify({ type: "event_msg", payload }));
      const cases = [
        [
          'stream disconnected before completion: Request Failed: 413 {"error":{"message":"failed to parse request","code":""}}\n',
          "413 failed to parse request",
        ],
        [
          "unexpected status 413 Payload Too Large: failed to parse request, url: http://localhost/v1/responses",
          "413 failed to parse request",
        ],
        ["Request Failed: 429 please try again", "429 please try again"],
        ["Model unavailable\ntry again", "Model unavailable try again"],
      ];
      for (const [i, [message, expected]] of cases.entries()) {
        const turn_id = "t" + i;
        feed({ type: "task_started", turn_id });
        const [end] = feed({
          type: "task_complete",
          turn_id,
          error: { message },
        });
        assert.ok(end.type === "turn_status");
        assert.equal(end.status, "idle");
        assert.equal(end.turnId, turn_id);
        assert.equal(end.error, expected);
        assert.equal(n.buildSession(now, now).status, "idle");
      }
      feed({ type: "task_started", turn_id: "retry" });
      const [ok] = feed({ type: "task_complete", turn_id: "retry" });
      assert.ok(ok.type === "turn_status" && !ok.error);
    });

    test("keeps the latest Codex turn active after a delayed completion", () => {
      const now = Date.now();
      const normalizer = new CodexRolloutNormalizer(
        "thread",
        new Date(now).toISOString(),
      );
      const signal = (type: string, turn_id: string) =>
        normalizer.feedLine(
          JSON.stringify({ type: "event_msg", payload: { type, turn_id } }),
        );
      signal("task_started", "a");
      signal("task_started", "b");
      signal("task_complete", "a");
      assert.strictEqual(normalizer.buildSession(now, now).activeTurnId, "b");
      signal("task_complete", "b");
      assert.strictEqual(normalizer.buildSession(now, now).status, "idle");
    });

    test("infers running only when task_started is active and mtime is recent", () => {
      const now = 1_000_000;
      assert.strictEqual(
        inferSessionStatus("running", now - 30_000, now),
        "running",
      );
      assert.strictEqual(
        inferSessionStatus("running", now - 5 * 60_000, now),
        "idle",
      );
      assert.strictEqual(inferSessionStatus("idle", now - 1_000, now), "idle");
    });
  });

  suite("Codex Desktop revisions", () => {
    const id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const first = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    const second = "cccccccc-cccc-cccc-cccc-cccccccccccc";
    const file = (revision?: string) => {
      const day = revision ? "23" : "22";
      const time = revision === second ? "16" : "15";
      const suffix = revision ? `_${revision}` : "";
      return path.join(
        tmpDir,
        "sessions",
        "2026",
        "12",
        day,
        `rollout-2026-12-${day}T${time}-00-00-${id}${suffix}.jsonl`,
      );
    };
    const encode = (records: unknown[]) =>
      records.map((r) => JSON.stringify(r) + "\n").join("");
    const meta = (base?: {
      thread_id: string;
      end_ordinal_exclusive: number;
      end_byte_offset: number;
    }) => ({
      type: "session_meta",
      payload: {
        id,
        source: "vscode",
        originator: "Codex Desktop",
        history_mode: "paginated",
        history_base: base,
      },
    });
    const message = (text: string) => ({
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: {
          type: "UserMessage",
          id: text,
          content: [{ type: "text", text }],
        },
      },
    });
    const signal = (type: string, turn_id: string) => ({
      type: "event_msg",
      payload: { type, turn_id },
    });
    const prefix = [
      meta(),
      signal("task_started", "old"),
      message("保留这一轮"),
      signal("task_complete", "old"),
    ];
    const base = {
      thread_id: id,
      end_ordinal_exclusive: prefix.length,
      end_byte_offset: Buffer.byteLength(encode(prefix)),
    };
    const changed = [
      meta(base),
      signal("task_started", "new"),
      { type: "turn_context", payload: { model: "new-model" } },
      message("edited"),
      signal("task_complete", "new"),
    ];
    const makeDriver = (onQueue?: () => Promise<void>) =>
      new CodexDriver({
        getCodexHome: () => tmpDir,
        platform: "darwin",
        now: () => new Date(2026, 11, 23, 17).getTime(),
        checkCliAvailable: async () => true,
        checkExternalWriter: async () => "desktop:123",
        createAppServerClient: () =>
          ({
            connect: async () => {},
            close() {},
            request: async (method: string) => {
              if (method === "thread/turns/list") {
                return { data: [{ id: "new", status: "completed" }] };
              }
              assert.equal(method, "thread/queue/list");
              await onQueue?.();
              return { data: [] };
            },
          }) as unknown as CodexAppServerClient,
      });
    const messages = async (driver: CodexDriver) =>
      (await driver.getEvents(id)).flatMap((e) =>
        e.type === "user_message" ? [e.text] : [],
      );
    setup(async () => {
      await writeJsonl(file(), [
        ...prefix,
        signal("task_started", "abort"),
        message("retracted"),
        signal("turn_aborted", "abort"),
      ]);
    });

    test("direct lookup and discovery use the revised transcript and completion", async () => {
      await writeJsonl(file(first), changed);
      await fs.utimes(file(), new Date(), new Date(Date.now() + 10000));
      for (const listFirst of [true, false]) {
        const driver = makeDriver();
        try {
          if (listFirst) {
            const listed = await driver.listSessions();
            assert.deepEqual(
              listed.map((s) => s.nativeId),
              [id],
            );
            assert.equal(listed[0].config?.model, "new-model");
          }
          assert.deepStrictEqual(await messages(driver), [
            "保留这一轮",
            "edited",
          ]);
          assert.equal(typeof (await driver.externalReplyState(id)), "string");
          assert.equal(
            (await driver.listSessions())[0].config?.model,
            "new-model",
          );
          assert.equal(await driver.getSession(first), undefined);
        } finally {
          driver.dispose();
        }
      }
    });

    test("a cached transcript catches up after a revert without a watcher", async () => {
      const driver = makeDriver();
      try {
        assert.deepStrictEqual(await messages(driver), [
          "保留这一轮",
          "retracted",
        ]);
        await writeJsonl(file(first), changed);
        assert.deepStrictEqual(await messages(driver), [
          "保留这一轮",
          "edited",
        ]);
        assert.equal(driver.requiresReplayOnResume(id), true);
      } finally {
        driver.dispose();
      }
    });

    test("another revert during the last queue check invalidates the reply", async () => {
      await writeJsonl(file(first), changed);
      let checks = 0;
      const driver = makeDriver(async () => {
        if (++checks === 2) {
          await writeJsonl(file(second), [
            meta(base),
            signal("task_started", "another"),
          ]);
        }
      });
      try {
        await driver.getEvents(id);
        const offer = await driver.externalReplyState(id);
        assert.ok(typeof offer === "string");
        await assert.rejects(
          driver.sendExternalReply(id, offer, "test", "request"),
          { code: "session_busy" },
        );
        assert.equal(checks, 2);
      } finally {
        driver.dispose();
      }
    });

    test("a selection with a partial header blocks an offer and invalidates a pending send", async function () {
      const sqlite = process.getBuiltinModule?.("node:sqlite");
      if (!sqlite) {
        return this.skip();
      }
      const db = new sqlite.DatabaseSync(path.join(tmpDir, "state_5.sqlite"));
      try {
        db.exec(
          "CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)",
        );
        const select = db.prepare(
          "INSERT OR REPLACE INTO threads VALUES (?, ?)",
        );
        await writeJsonl(file(first), changed);
        await fs.writeFile(file(second), '{"type":"session_meta"');
        for (const during of [1, 2]) {
          select.run(id, file(first));
          let checks = 0;
          const driver = makeDriver(async () => {
            if (++checks === during) {
              select.run(id, file(second));
            }
          });
          try {
            await driver.getEvents(id);
            const offer = await driver.externalReplyState(id);
            if (during === 1) {
              assert.equal(typeof offer, "object");
            } else {
              assert.ok(typeof offer === "string");
              await assert.rejects(
                driver.sendExternalReply(id, offer, "test", "request"),
                { code: "session_busy" },
              );
            }
            assert.equal(checks, during);
            assert.equal((await driver.listSessions()).length, 0);
          } finally {
            driver.dispose();
          }
        }
      } finally {
        db.close();
      }
    });

    test("an offline return to the original rollout invalidates an overlapping cursor", async function () {
      const sqlite = process.getBuiltinModule?.("node:sqlite");
      if (!sqlite) {
        return this.skip();
      }
      const db = new sqlite.DatabaseSync(path.join(tmpDir, "state_5.sqlite"));
      const driver = makeDriver();
      try {
        db.exec(
          "CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)",
        );
        const select = db.prepare(
          "INSERT OR REPLACE INTO threads VALUES (?, ?)",
        );
        select.run(id, file());
        await driver.getSession(id);
        assert.equal(driver.requiresReplayOnResume(id), false);
        await writeJsonl(file(first), changed);
        select.run(id, file(first));
        const edited = await driver.getEvents(id);
        const cursor = edited.at(-1)!.seq;
        assert.equal(driver.requiresReplayOnResume(id), true);

        // The events route reads the session before subscribing to resets.
        select.run(id, file());
        await driver.getSession(id);
        const original = await driver.getEvents(id, cursor - 1);
        assert.equal(original[0]?.seq, cursor);
        assert.equal(original[0]?.turnId, "abort");
        assert.equal(driver.requiresReplayOnResume(id), true);
        driver.stopWatching();
        await driver.getSession(id);
        assert.equal(driver.requiresReplayOnResume(id), true);
        const cold = makeDriver();
        try {
          assert.deepStrictEqual(await messages(cold), [
            "保留这一轮",
            "retracted",
          ]);
          assert.equal(cold.requiresReplayOnResume(id), true);
        } finally {
          cold.dispose();
        }
      } finally {
        db.close();
        driver.dispose();
      }
    });

    test("Windows index paths select original and revised rollouts on a POSIX host", async function () {
      const sqlite = process.getBuiltinModule?.("node:sqlite");
      if (!sqlite) {
        return this.skip();
      }
      const db = new sqlite.DatabaseSync(path.join(tmpDir, "state_5.sqlite"));
      try {
        db.exec(
          "CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)",
        );
        const select = db.prepare(
          "INSERT OR REPLACE INTO threads VALUES (?, ?)",
        );
        await writeJsonl(file(first), changed);
        await writeJsonl(file(second), [meta(base), message("other branch")]);
        for (const [selected, expected] of [
          [file(), "retracted"],
          [file(first), "edited"],
        ]) {
          select.run(
            id,
            path.win32.join(
              "C:\\Users\\someone\\.codex",
              path.relative(tmpDir, selected),
            ),
          );
          for (const listFirst of [false, true]) {
            const driver = makeDriver();
            try {
              if (listFirst) {
                assert.deepStrictEqual(
                  (await driver.listSessions()).map((s) => s.nativeId),
                  [id],
                );
              }
              assert.deepStrictEqual(await messages(driver), [
                "保留这一轮",
                expected,
              ]);
              assert.equal(driver["idToPath"].get(id), selected);
            } finally {
              driver.dispose();
            }
          }
        }
      } finally {
        db.close();
      }
    });

    for (const entry of [
      "list limit 1",
      "full list",
      "direct",
      "day scan",
      "cached original",
      "cached original outside the lookup limit",
    ] as const) {
      test(
        "an earlier-named same-day revision wins without SQLite via " + entry,
        async () => {
          const dir = path.dirname(file(first));
          await fs.mkdir(dir, { recursive: true });
          await fs.rename(
            file(),
            path.join(dir, "rollout-2026-12-23T15-30-00-" + id + ".jsonl"),
          );
          const driver = makeDriver();
          try {
            if (entry.startsWith("cached original")) {
              assert.deepStrictEqual(await messages(driver), [
                "保留这一轮",
                "retracted",
              ]);
            }
            if (entry === "cached original outside the lookup limit") {
              for (let i = 0; i < 201; i++) {
                await writeJsonl(
                  path.join(
                    tmpDir,
                    "sessions",
                    "2026",
                    "12",
                    "24",
                    "rollout-newer-" + i + ".jsonl",
                  ),
                  [{}],
                );
              }
            }
            await writeJsonl(file(first), changed);
            if (entry === "day scan") {
              const models: Array<string | undefined> = [];
              driver.startWatching(
                (delta) => {
                  if (delta.type === "session_upsert") {
                    models.push(delta.session?.config?.model);
                  }
                },
                () => {},
              );
              await driver["scanDayDirForChanges"](dir);
              assert.deepStrictEqual(models, ["new-model"]);
            }
            if (entry === "list limit 1" || entry === "full list") {
              const rows = await driver.listSessions(
                entry === "list limit 1" ? 1 : undefined,
              );
              assert.deepStrictEqual(
                rows.map((row) => row.config?.model),
                ["new-model"],
              );
            }
            assert.deepStrictEqual(await messages(driver), [
              "保留这一轮",
              "edited",
            ]);
            assert.equal(driver.requiresReplayOnResume(id), true);
            assert.equal(
              typeof (await driver.externalReplyState(id)),
              "string",
            );
          } finally {
            driver.dispose();
          }
        },
      );
    }

    test("a same-second revision takes priority over its unsuffixed original", async () => {
      await writeJsonl(file(first), changed);
      await fs.rename(file(), file(first).replace("_" + first, ""));
      const driver = makeDriver();
      try {
        assert.deepStrictEqual(await messages(driver), [
          "保留这一轮",
          "edited",
        ]);
        assert.equal(
          (await driver.listSessions(1))[0]?.config?.model,
          "new-model",
        );
      } finally {
        driver.dispose();
      }
    });

    test("a same-second descendant wins over a higher sorting parent without SQLite", async () => {
      const parent = file(second).replace("T16-", "T15-");
      await writeJsonl(parent, [...changed, message("discarded")]);
      const child = [
        meta({
          thread_id: second,
          end_ordinal_exclusive: prefix.length + changed.length,
          end_byte_offset: Buffer.byteLength(encode(changed)),
        }),
        { type: "turn_context", payload: { model: "child-model" } },
        message("final edit"),
      ];
      const cached = makeDriver();
      try {
        assert.deepStrictEqual(await messages(cached), [
          "保留这一轮",
          "edited",
          "discarded",
        ]);
        await writeJsonl(file(first), child);
        assert.deepStrictEqual(await messages(cached), [
          "保留这一轮",
          "edited",
          "final edit",
        ]);
      } finally {
        cached.dispose();
      }
      for (const listFirst of [false, true]) {
        const driver = makeDriver();
        try {
          if (listFirst) {
            assert.equal(
              (await driver.listSessions(1))[0]?.config?.model,
              "child-model",
            );
          }
          assert.deepStrictEqual(await messages(driver), [
            "保留这一轮",
            "edited",
            "final edit",
          ]);
          assert.equal((await driver.listSessions()).length, 1);
          assert.equal(driver["idToPath"].get(id), file(first));
        } finally {
          driver.dispose();
        }
      }
    });

    test("out-of-order watcher notifications follow a same-second chain only once", async () => {
      const parent = file(second).replace("T16-", "T15-");
      const last = file("99999999-9999-9999-9999-999999999999");
      await writeJsonl(parent, [...changed, message("discarded")]);
      const middle = [
        meta({
          thread_id: second,
          end_ordinal_exclusive: prefix.length + changed.length,
          end_byte_offset: Buffer.byteLength(encode(changed)),
        }),
        message("middle"),
      ];
      const final = [
        meta({
          thread_id: first,
          end_ordinal_exclusive: prefix.length + changed.length + middle.length,
          end_byte_offset: Buffer.byteLength(encode(middle)),
        }),
        message("latest"),
      ];
      const driver = makeDriver();
      let resets = 0;
      driver.startWatching(
        () => {},
        (_, event) => {
          if (event.kind === "reset") {
            resets++;
          }
        },
      );
      try {
        await driver.getEvents(id);
        driver.watchSession(id);
        await writeJsonl(file(first), [...middle, message("discarded too")]);
        await writeJsonl(last, final);
        await driver["handleWatchedFileChange"](file(first));
        await driver["handleWatchedFileChange"](last);
        await driver["handleWatchedFileChange"](parent);
        assert.deepStrictEqual(await messages(driver), [
          "保留这一轮",
          "edited",
          "middle",
          "latest",
        ]);
        assert.equal(resets, 1);
      } finally {
        driver.dispose();
      }
    });

    test("a native selection change can follow the last write to a new rollout", async function () {
      const sqlite = process.getBuiltinModule?.("node:sqlite");
      if (!sqlite) {
        return this.skip();
      }
      const db = new sqlite.DatabaseSync(path.join(tmpDir, "state_5.sqlite"));
      const driver = makeDriver();
      driver.startWatching(
        () => {},
        () => {},
      );
      try {
        db.exec(
          "CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)",
        );
        db.prepare("INSERT INTO threads VALUES (?,?)").run(id, file(first));
        await writeJsonl(file(first), changed);
        await writeJsonl(file(second), [meta(base), message("second")]);
        assert.deepStrictEqual(await messages(driver), [
          "保留这一轮",
          "edited",
        ]);
        assert.equal((await driver.listSessions()).length, 1);
        db.prepare("UPDATE threads SET rollout_path = ? WHERE id = ?").run(
          file(second),
          id,
        );
        await driver["runFallbackPoll"]();
        assert.deepStrictEqual(await messages(driver), [
          "保留这一轮",
          "second",
        ]);
        db.prepare("UPDATE threads SET rollout_path = ? WHERE id = ?").run(
          file(first),
          id,
        );
        await driver["runFallbackPoll"]();
        assert.equal(driver["idToPath"].get(id), file(first));
        assert.deepStrictEqual(await messages(driver), [
          "保留这一轮",
          "edited",
        ]);
      } finally {
        db.close();
        driver.dispose();
      }
    });

    test("an unavailable or inconsistent predecessor cannot expose discarded turns", async () => {
      for (const invalid of [
        { ...base, end_byte_offset: base.end_byte_offset - 1 },
        { ...base, end_ordinal_exclusive: base.end_ordinal_exclusive + 1 },
        { ...base, thread_id: second },
        { ...base, thread_id: first },
      ]) {
        await writeJsonl(file(first), [meta(invalid), message("current")]);
        const driver = makeDriver();
        try {
          assert.deepStrictEqual(await messages(driver), ["current"]);
        } finally {
          driver.dispose();
        }
      }
    });

    test("the native selection survives bounded discovery and a temporarily missing rollout", async function () {
      const sqlite = process.getBuiltinModule?.("node:sqlite");
      if (!sqlite) {
        return this.skip();
      }
      const db = new sqlite.DatabaseSync(path.join(tmpDir, "state_5.sqlite"));
      const driver = makeDriver();
      try {
        db.exec(
          "CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)",
        );
        const select = db.prepare(
          "INSERT OR REPLACE INTO threads VALUES (?, ?)",
        );
        select.run(id, file());
        assert.ok((await messages(driver)).includes("retracted"));
        select.run(id, file(first));
        assert.ok(!(await messages(driver)).includes("retracted"));
        assert.ok(!driver["idToPath"].has(id));
        await writeJsonl(file(first), changed);
        for (let i = 0; i < 201; i++) {
          await writeJsonl(
            path.join(
              path.dirname(file(first)),
              "rollout-2026-12-23T20-00-00-" + i + ".jsonl",
            ),
            [{}],
          );
        }
        assert.deepStrictEqual(await messages(driver), [
          "保留这一轮",
          "edited",
        ]);
        await fs.unlink(file(first));
        await driver.getSession(id);
        assert.ok(!(await messages(driver)).includes("retracted"));
      } finally {
        db.close();
        driver.dispose();
      }
    });

    test("a large revision header and a legacy predecessor preserve the retained messages", async () => {
      const prior = [
        meta(),
        {
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "legacy" }],
          },
        },
      ];
      await writeJsonl(file(), [...prior, message("retracted")]);
      const head = meta({
        ...base,
        end_byte_offset: Buffer.byteLength(encode(prior)),
        end_ordinal_exclusive: prior.length,
      });
      const payload = {
        ...head.payload,
        base_instructions: "",
        cwd: "/中文/目录",
      };
      const line = JSON.stringify({ ...head, payload });
      // Split the first Chinese character across two 32 KiB reads.
      const beforeCwd = Buffer.byteLength(line.slice(0, line.indexOf("中")));
      payload.base_instructions = "a".repeat(9 * 32 * 1024 - 1 - beforeCwd);
      await writeJsonl(file(first), [
        { ...head, payload },
        ...changed.slice(1),
      ]);
      const driver = makeDriver();
      try {
        assert.equal((await driver.listSessions())[0].cwd, payload.cwd);
        assert.deepStrictEqual(await messages(driver), ["legacy", "edited"]);
      } finally {
        driver.dispose();
      }
    });

    test("restoring a missing predecessor repairs the open transcript once", async () => {
      await fs.unlink(file());
      await writeJsonl(file(first), changed);
      const driver = makeDriver();
      let resets = 0;
      driver.startWatching(
        () => {},
        (_, event) => {
          if (event.kind === "reset") {
            resets++;
          }
        },
      );
      try {
        driver.watchSession(id);
        assert.deepStrictEqual(await messages(driver), ["edited"]);
        await writeJsonl(file(), [...prefix, message("retracted")]);
        await driver["handleWatchedFileChange"](file());
        assert.deepStrictEqual(await messages(driver), [
          "保留这一轮",
          "edited",
        ]);
        assert.equal(resets, 1);
      } finally {
        driver.dispose();
      }
    });

    test("a revision truncated halfway through its header waits for the complete line", async () => {
      const content = encode(changed);
      await fs.mkdir(path.dirname(file(first)), { recursive: true });
      await fs.writeFile(file(first), content);
      const driver = makeDriver();
      try {
        assert.deepStrictEqual(await messages(driver), [
          "保留这一轮",
          "edited",
        ]);
        await fs.writeFile(file(first), content.slice(0, 32));
        assert.deepStrictEqual(await messages(driver), []);
        await fs.appendFile(file(first), content.slice(32));
        assert.deepStrictEqual(await messages(driver), [
          "保留这一轮",
          "edited",
        ]);
      } finally {
        driver.dispose();
      }
    });

    test("a suffix read failure leaves recovery scheduled until the replacement is installed", async () => {
      await fs.unlink(file());
      await writeJsonl(file(first), changed);
      const driver = makeDriver();
      const read = JsonlTailer.prototype.readNewLines;
      try {
        assert.deepStrictEqual(await messages(driver), ["edited"]);
        const active = driver["activeTails"].get(id)!;
        await writeJsonl(file(), [...prefix, message("retracted")]);
        active.historyRetry!.at = 0;
        let failed = false;
        JsonlTailer.prototype.readNewLines = async function () {
          if (!failed && this.filePath === file(first) && this.offset === 0) {
            failed = true;
            throw new Error("temporary read failure");
          }
          return read.call(this);
        };
        assert.deepStrictEqual(await messages(driver), ["edited"]);
        assert.ok(failed);
        assert.ok(active.historyRetry && active.historyRetry.at > 0);
        active.historyRetry.at = 0;
        assert.deepStrictEqual(await messages(driver), [
          "保留这一轮",
          "edited",
        ]);
        assert.equal(active.historyRetry, undefined);
      } finally {
        JsonlTailer.prototype.readNewLines = read;
        driver.dispose();
      }
    });

    test("a live change resets once and keeps following the new file", async () => {
      const driver = makeDriver();
      const seen: string[] = [];
      driver.startWatching(
        () => {},
        (_, item) => {
          if (item.kind === "reset") {
            seen.push("reset");
          }
          if (item.kind === "event" && item.event.type === "user_message") {
            seen.push(item.event.text);
          }
        },
      );
      try {
        assert.deepStrictEqual(await messages(driver), [
          "保留这一轮",
          "retracted",
        ]);
        const originalGeneration = driver.getTurnJournal(id)!.generation;
        driver.watchSession(id);
        await writeJsonl(file(first), changed);
        await driver["runFallbackPoll"]();
        assert.deepStrictEqual(seen, ["reset", "保留这一轮", "edited"]);
        const revisedGeneration = driver.getTurnJournal(id)!.generation;
        assert.notEqual(revisedGeneration, originalGeneration);
        await fs.appendFile(file(), encode([message("stale")]));
        await driver["handleWatchedFileChange"](file());
        await fs.appendFile(file(first), encode([message("follow-up")]));
        await driver["handleWatchedFileChange"](file(first));
        assert.deepStrictEqual(await messages(driver), [
          "保留这一轮",
          "edited",
          "follow-up",
        ]);
        assert.deepStrictEqual(seen, [
          "reset",
          "保留这一轮",
          "edited",
          "follow-up",
        ]);
        assert.equal(driver.getTurnJournal(id)?.generation, revisedGeneration);
      } finally {
        driver.dispose();
      }
    });

    test("history links take precedence over reversed parent timestamps", async () => {
      await writeJsonl(file(first), [...changed, message("discard")]);
      await fs.rename(
        file(),
        path.join(
          path.dirname(file(first)),
          "rollout-2026-12-23T15-30-00-" + id + ".jsonl",
        ),
      );
      await writeJsonl(file(second), [
        meta({
          thread_id: first,
          end_ordinal_exclusive: prefix.length + changed.length,
          end_byte_offset: Buffer.byteLength(encode(changed)),
        }),
        message("last"),
      ]);
      const driver = makeDriver();
      try {
        assert.deepStrictEqual(await messages(driver), [
          "保留这一轮",
          "edited",
          "last",
        ]);
      } finally {
        driver.dispose();
      }
    });

    test("repeated reverts use cumulative ordinals and file-local byte offsets", async () => {
      await writeJsonl(file(first), [...changed, message("also retracted")]);
      const next = meta({
        thread_id: first,
        end_ordinal_exclusive: prefix.length + changed.length,
        end_byte_offset: Buffer.byteLength(encode(changed)),
      });
      await writeJsonl(file(second), [next, message("second edit")]);
      const driver = makeDriver();
      try {
        assert.deepStrictEqual(await messages(driver), [
          "保留这一轮",
          "edited",
          "second edit",
        ]);
        assert.equal((await driver.listSessions()).length, 1);
      } finally {
        driver.dispose();
      }
    });
  });

  suite("Bounded discovery and live tailing", () => {
    test("discovery matches late completions to the latest identifiable start", async () => {
      const dir = path.join(tmpDir, "sessions", "2026", "12", "14");
      const driver = new CodexDriver({
        getCodexHome: () => tmpDir,
        checkCliAvailable: async () => false,
      });
      try {
        for (const [id, ends] of [
          ["live", ["a"]],
          ["done", ["b", "a"]],
          ["legacy", [undefined]],
        ] as const) {
          const signal = (type: string, turn_id?: string) => ({
            type: "event_msg",
            payload: { type, turn_id },
          });
          await writeJsonl(
            path.join(dir, `rollout-2026-12-14T12-00-00-${id}.jsonl`),
            [
              { type: "session_meta", payload: { id, cwd: "/project" } },
              signal("task_started", "a"),
              signal("task_started", "b"),
              ...ends.map((turn) => signal("task_complete", turn)),
            ],
          );
        }
        const rows = await driver.listSessions();
        const get = (id: string) => rows.find((s) => s.nativeId === id);
        assert.strictEqual(get("live")?.status, "running");
        assert.strictEqual(get("live")?.activeTurnId, "b");
        assert.strictEqual(get("done")?.status, "idle");
        assert.strictEqual(get("legacy")?.status, "idle");
      } finally {
        driver.dispose();
      }
    });
    test("observes an asynchronous question from metadata and clears it on a user reply", async () => {
      const id = "question";
      const file = path.join(
        tmpDir,
        "sessions",
        "2026",
        "12",
        "14",
        "rollout-2026-12-14T12-00-00-question.jsonl",
      );
      const item = (value: object) => ({
        type: "event_msg",
        payload: { type: "item_completed", turn_id: "a", item: value },
      });
      await writeJsonl(file, [
        { type: "session_meta", payload: { id, cwd: "/project" } },
        { type: "event_msg", payload: { type: "task_started", turn_id: "a" } },
        item({
          type: "UserMessage",
          id: "initial",
          content: [{ type: "Text", text: "Start" }],
        }),
        // The lightweight scan no longer sees task_started after a large tool result.
        {
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "long",
            output: "x".repeat(192 * 1024),
          },
        },
        item({
          type: "AgentMessage",
          id: "q1",
          phase: "final_answer",
          delivery: "async",
          questions: [{ title: "Pick?" }],
          content: [{ type: "Text", text: "Pick?" }],
        }),
        {
          type: "event_msg",
          payload: { type: "task_complete", turn_id: "older-turn" },
        },
      ]);
      const driver = new CodexDriver({
        getCodexHome: () => tmpDir,
        checkCliAvailable: async () => false,
      });
      try {
        assert.strictEqual(
          (await driver.listSessions())[0]?.status,
          "waiting_question",
        );
        await driver.getEvents(id, 0);
        assert.strictEqual(
          (await driver.getSession(id))?.observedRequestId,
          "q1",
        );
        await fs.appendFile(
          file,
          JSON.stringify(
            item({
              type: "UserMessage",
              id: "u",
              content: [{ type: "Text", text: "Response" }],
            }),
          ) + "\n",
        );
        await driver.getEvents(id, 0);
        assert.strictEqual((await driver.getSession(id))?.status, "running");
      } finally {
        driver.dispose();
      }
    });

    test("inherited Codex metadata cannot replace the owner of a child rollout", async () => {
      const dir = path.join(tmpDir, "sessions", "2026", "12", "14");
      const parent = {
        type: "session_meta",
        payload: { id: "parent", cwd: "/parent", source: "vscode" },
      };
      const prompt = (text: string) => ({
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: {
            type: "UserMessage",
            id: text,
            content: [{ type: "text", text }],
          },
        },
      });
      const file = (id: string) =>
        path.join(dir, "rollout-2026-12-14T12-00-00-" + id + ".jsonl");
      await writeJsonl(file("parent"), [parent, prompt("original")]);
      const children = ["review-a", "review-b"];
      for (const id of children) {
        await writeJsonl(file(id), [
          {
            type: "session_meta",
            payload: {
              id,
              cwd: "/child",
              originator: "Codex Desktop",
              source: {
                subagent: { thread_spawn: { parent_thread_id: "parent" } },
              },
            },
          },
          parent,
          prompt(id),
        ]);
      }
      const driver = new CodexDriver({
        getCodexHome: () => tmpDir,
        checkCliAvailable: async () => false,
      });
      assert.deepStrictEqual(
        (await driver.listSessions()).map((s) => s.nativeId),
        ["parent"],
      );
      const listed: string[] = [];
      driver.startWatching(
        (delta) => listed.push(delta.sessionId),
        () => {},
      );
      try {
        for (const id of children) {
          driver.watchSession(id);
          await driver.getEvents(id);
          const child = await driver.getSession(id);
          assert.strictEqual(child?.nativeId, id);
          assert.strictEqual(child.source, "subagent");
          assert.strictEqual(child.cwd, "/child");
        }
        driver.watchSession("parent");
        const [event] = await driver.getEvents("parent");
        assert.ok(event.type === "user_message");
        assert.strictEqual(event.text, "original");
        assert.deepStrictEqual(listed, ["codex:parent"]);
        assert.deepStrictEqual(
          (await driver.listSessions()).map((s) => s.id),
          ["codex:parent"],
        );
      } finally {
        driver.stopWatching();
      }
    });

    test("distinguishes Codex Desktop from VS Code in discovery and replay with the same vscode source", async () => {
      const dir = path.join(tmpDir, "sessions", "2026", "12", "14");
      const clients = [
        ["desktop", "Codex Desktop", "vscode"],
        ["vscode", "codex_vscode", "vscode"],
        ["exec", "codex_vscode", "exec"],
        ["sdk", "codex-cli", "sdk"],
      ] as const;
      for (const [id, originator, source] of clients) {
        await writeJsonl(
          path.join(dir, "rollout-2026-12-14T12-00-00-" + id + ".jsonl"),
          [
            {
              type: "session_meta",
              payload: { id, source, originator, cwd: "/project" },
            },
          ],
        );
      }
      const driver = new CodexDriver({
        getCodexHome: () => tmpDir,
        checkCliAvailable: async () => false,
      });
      const list = await driver.listSessions();
      for (const [id] of clients) {
        assert.strictEqual(list.find((s) => s.nativeId === id)?.source, id);
        await driver.getEvents(id);
        assert.strictEqual((await driver.getSession(id))?.source, id);
      }
    });

    test("subagent rollouts do not displace ordinary forks or inflate session counts", async () => {
      const dir = path.join(tmpDir, "sessions", "2026", "12", "14");
      for (const [hour, payload] of [
        [
          "12",
          { id: "review", source: "subagent", originator: "codex_vscode" },
        ],
        ["11", { id: "fork", source: "vscode", forked_from_id: "original" }],
        ["10", { id: "original", source: "vscode" }],
      ] as const) {
        await writeJsonl(
          path.join(
            dir,
            `rollout-2026-12-14T${hour}-00-00-${payload.id}.jsonl`,
          ),
          [{ type: "session_meta", payload }],
        );
      }
      const driver = new CodexDriver({
        getCodexHome: () => tmpDir,
        checkCliAvailable: async () => false,
      });
      const [first] = await driver.listSessions(1);
      assert.strictEqual(first.nativeId, "fork");
      assert.strictEqual(first.forkedFrom, "codex:original");
      assert.strictEqual((await driver.probe()).sessionCount, 2);
    });

    test("traverses YYYY/MM/DD in reverse order and stops at limit without reading old folders", async () => {
      const sessionsRoot = path.join(tmpDir, "sessions");
      const newFile = path.join(
        sessionsRoot,
        "2026",
        "12",
        "09",
        "rollout-2026-12-09T12-00-00-11111111-1111-1111-1111-111111111111.jsonl",
      );
      const midFile = path.join(
        sessionsRoot,
        "2026",
        "12",
        "08",
        "rollout-2026-12-08T10-00-00-22222222-2222-2222-2222-222222222222.jsonl",
      );
      const oldFile = path.join(
        sessionsRoot,
        "2025",
        "01",
        "01",
        "rollout-2025-01-01T08-00-00-33333333-3333-3333-3333-333333333333.jsonl",
      );

      await writeJsonl(newFile, [
        {
          timestamp: "2026-12-09T12:00:00.000Z",
          type: "session_meta",
          payload: {
            id: "11111111-1111-1111-1111-111111111111",
            cwd: "/repo/new",
            source: "desktop",
          },
        },
        {
          timestamp: "2026-12-09T12:00:01.000Z",
          type: "event_msg",
          payload: {
            type: "item_completed",
            item: {
              type: "UserMessage",
              id: "u1",
              content: [{ type: "text", text: "Newest prompt" }],
            },
          },
        },
      ]);
      await writeJsonl(midFile, [
        {
          timestamp: "2026-12-08T10:00:00.000Z",
          type: "session_meta",
          payload: {
            id: "22222222-2222-2222-2222-222222222222",
            cwd: "/repo/mid",
            source: "cli",
          },
        },
        {
          timestamp: "2026-12-08T10:00:01.000Z",
          type: "event_msg",
          payload: {
            type: "item_completed",
            item: {
              type: "UserMessage",
              id: "u1",
              content: [{ type: "text", text: "Middle prompt" }],
            },
          },
        },
      ]);
      await writeJsonl(oldFile, [
        {
          timestamp: "2025-01-01T08:00:00.000Z",
          type: "session_meta",
          payload: {
            id: "33333333-3333-3333-3333-333333333333",
            cwd: "/repo/old",
            source: "cli",
          },
        },
      ]);

      // Set deterministic mtimes.
      await fs.utimes(
        oldFile,
        new Date("2025-01-01T08:00:00Z"),
        new Date("2025-01-01T08:00:00Z"),
      );
      await fs.utimes(
        midFile,
        new Date("2026-12-08T10:00:00Z"),
        new Date("2026-12-08T10:00:00Z"),
      );
      await fs.utimes(
        newFile,
        new Date("2026-12-09T12:00:00Z"),
        new Date("2026-12-09T12:00:00Z"),
      );

      const driver = new CodexDriver({
        getCodexHome: () => tmpDir,
        now: () => Date.parse("2026-12-09T12:01:00.000Z"),
      });

      const topTwo = await driver.listSessions(2);
      assert.strictEqual(topTwo.length, 2);
      assert.strictEqual(
        topTwo[0].nativeId,
        "11111111-1111-1111-1111-111111111111",
      );
      assert.strictEqual(topTwo[0].title, "Newest prompt");
      assert.strictEqual(topTwo[0].source, "desktop");
      assert.strictEqual(
        topTwo[1].nativeId,
        "22222222-2222-2222-2222-222222222222",
      );
      assert.strictEqual(topTwo[1].title, "Middle prompt");
    });

    test("streams newly appended events live when watching today's rollout", async () => {
      const nowDate = new Date();
      const yyyy = String(nowDate.getFullYear());
      const mm = String(nowDate.getMonth() + 1).padStart(2, "0");
      const dd = String(nowDate.getDate()).padStart(2, "0");
      const nativeId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
      const rolloutPath = path.join(
        tmpDir,
        "sessions",
        yyyy,
        mm,
        dd,
        `rollout-${yyyy}-${mm}-${dd}T10-00-00-${nativeId}.jsonl`,
      );

      await writeJsonl(rolloutPath, [
        {
          timestamp: nowDate.toISOString(),
          type: "session_meta",
          payload: { id: nativeId, cwd: "/repo/live", source: "cli" },
        },
        {
          timestamp: nowDate.toISOString(),
          type: "event_msg",
          payload: {
            type: "item_completed",
            item: {
              type: "UserMessage",
              id: "u1",
              content: [{ type: "text", text: "Hello live" }],
            },
          },
        },
      ]);

      const driver = new CodexDriver({
        getCodexHome: () => tmpDir,
        watchDebounceMs: 30,
        fallbackPollMs: 120,
      });

      const receivedEvents: string[] = [];
      const receivedSessionDeltas: string[] = [];

      driver.startWatching(
        (delta) => receivedSessionDeltas.push(delta.sessionId),
        (id, ev) => {
          if (id === nativeId && ev.kind === "event") {
            receivedEvents.push(ev.event.type);
          }
        },
      );

      try {
        const initial = await driver.getEvents(nativeId);
        assert.strictEqual(initial.length, 1);
        assert.strictEqual(initial[0].type, "user_message");
        driver.watchSession(nativeId);

        await fs.appendFile(
          rolloutPath,
          `${JSON.stringify({
            timestamp: new Date().toISOString(),
            type: "event_msg",
            payload: {
              type: "item_completed",
              item: {
                type: "AgentMessage",
                id: "a1",
                content: [{ type: "Text", text: "Live reply" }],
              },
            },
          })}\n`,
          "utf8",
        );

        const deadline = Date.now() + 2000;
        while (
          !receivedEvents.includes("assistant_text") &&
          Date.now() < deadline
        ) {
          await new Promise((r) => setTimeout(r, 30));
        }

        assert.ok(
          receivedEvents.includes("assistant_text"),
          `expected assistant_text, got ${JSON.stringify(receivedEvents)}`,
        );
        assert.ok(receivedSessionDeltas.includes(`codex:${nativeId}`));
        // A concurrent history read may discover the append before the watcher.
        await fs.appendFile(
          rolloutPath,
          JSON.stringify({
            type: "event_msg",
            payload: { type: "task_complete" },
          }) + "\n",
        );
        await driver.getEvents(nativeId);
        await driver.getEvents(nativeId);
        assert.equal(
          receivedEvents.filter((type) => type === "turn_status").length,
          1,
        );
      } finally {
        driver.stopWatching();
      }
    });

    test("probe() reports cliAvailable/cliVersion, caches versions until refreshed, and gates warnings on installation", async () => {
      const missingHome = path.join(tmpDir, "missing-codex-home");
      const uninstalled = new CodexDriver({
        getCodexHome: () => missingHome,
        checkCliAvailable: async () => false,
        getCliVersion: async () => "0.175.0",
      });
      const uninstalledInfo = await uninstalled.probe();
      assert.strictEqual(uninstalledInfo.installed, false);
      assert.strictEqual(uninstalledInfo.cliAvailable, false);
      assert.strictEqual(uninstalledInfo.cliVersion, undefined);
      assert.strictEqual(uninstalledInfo.storageMissing, true);
      assert.deepStrictEqual(uninstalledInfo.warnings, []);
      uninstalled.dispose();

      // Parent ~/.codex exists without sessions/ and CLI missing -> uninstalled, zero noisy warnings.
      const configOnlyHome = await fs.mkdtemp(
        path.join(os.tmpdir(), "am-codex-cfgonly-"),
      );
      try {
        await fs.writeFile(path.join(configOnlyHome, "config.toml"), "# cfg\n");
        const cfgOnly = new CodexDriver({
          getCodexHome: () => configOnlyHome,
          checkCliAvailable: async () => false,
        });
        const cfgOnlyInfo = await cfgOnly.probe();
        assert.strictEqual(cfgOnlyInfo.installed, false);
        assert.strictEqual(cfgOnlyInfo.storageReadable, false);
        assert.strictEqual(cfgOnlyInfo.storageMissing, true);
        assert.deepStrictEqual(cfgOnlyInfo.warnings, []);
        cfgOnly.dispose();

        // Fresh CLI install before first session (sessions/ ENOENT) -> installed, healthy (no warning).
        const freshCli = new CodexDriver({
          getCodexHome: () => configOnlyHome,
          checkCliAvailable: async () => true,
          getCliVersion: async () => "0.175.0",
        });
        const freshCliInfo = await freshCli.probe();
        assert.strictEqual(freshCliInfo.installed, true);
        assert.strictEqual(freshCliInfo.storageReadable, false);
        assert.strictEqual(freshCliInfo.storageMissing, true);
        assert.deepStrictEqual(freshCliInfo.warnings, []);
        freshCli.dispose();
      } finally {
        await fs.rm(configOnlyHome, { recursive: true, force: true });
      }

      // Non-ENOENT permission error on sessions/ emits real warning with error code (POSIX non-root).
      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        const restrictedHome = await fs.mkdtemp(
          path.join(os.tmpdir(), "am-codex-perm-"),
        );
        const restrictedSessions = path.join(restrictedHome, "sessions");
        await fs.mkdir(restrictedSessions, { recursive: true });
        await fs.chmod(restrictedSessions, 0o400);
        try {
          const permDriver = new CodexDriver({
            getCodexHome: () => restrictedHome,
            checkCliAvailable: async () => false,
          });
          try {
            const permInfo = await permDriver.probe();
            assert.strictEqual(permInfo.installed, true);
            assert.strictEqual(permInfo.storageReadable, false);
            assert.strictEqual(permInfo.storageMissing, undefined);
            assert.ok(
              permInfo.warnings.some((w) =>
                w.includes("Codex sessions directory not readable"),
              ),
            );
            assert.ok(
              permInfo.warnings.some((w) => w.includes("Codex CLI not found")),
            );
          } finally {
            permDriver.dispose();
          }
        } finally {
          await fs.chmod(restrictedSessions, 0o755);
          await fs.rm(restrictedHome, { recursive: true, force: true });
        }
      }

      // Uninstalled cross-OS path must NOT emit cross-OS warning.
      const uninstalledCrossOs = new CodexDriver({
        getCodexHome: () => "/mnt/c/Users/dev/.codex-nonexistent",
        platform: "linux",
        checkCliAvailable: async () => false,
      });
      const uninstalledCrossOsInfo = await uninstalledCrossOs.probe();
      assert.strictEqual(uninstalledCrossOsInfo.installed, false);
      assert.deepStrictEqual(uninstalledCrossOsInfo.warnings, []);
      uninstalledCrossOs.dispose();

      // Home exists with readable sessions dir, but CLI missing -> installed watch-only with CLI warning.
      await fs.mkdir(path.join(tmpDir, "sessions"), { recursive: true });
      const watchOnly = new CodexDriver({
        getCodexHome: () => tmpDir,
        checkCliAvailable: async () => false,
      });
      const watchOnlyInfo = await watchOnly.probe();
      assert.strictEqual(watchOnlyInfo.installed, true);
      assert.strictEqual(watchOnlyInfo.cliAvailable, false);
      assert.strictEqual(watchOnlyInfo.capabilities.sendMessage, false);
      assert.ok(
        watchOnlyInfo.warnings.some((w) => w.includes("Codex CLI not found")),
      );
      watchOnly.dispose();

      // Installed with CLI: caches version probe across default calls, refreshes when requested.
      let versionCalls = 0;
      const installed = new CodexDriver({
        getCodexHome: () => tmpDir,
        checkCliAvailable: async () => true,
        getCliVersion: async () => {
          versionCalls += 1;
          return `0.175.${versionCalls}`;
        },
      });
      const firstInfo = await installed.probe();
      assert.strictEqual(firstInfo.installed, true);
      assert.strictEqual(firstInfo.cliAvailable, true);
      assert.strictEqual(firstInfo.cliVersion, "0.175.1");
      assert.deepStrictEqual(firstInfo.warnings, []);

      const secondInfo = await installed.probe();
      assert.strictEqual(secondInfo.cliVersion, "0.175.1");
      assert.strictEqual(versionCalls, 1);

      // Regular file at sessionsRoot must report storageReadable: false with warning.
      const fileHome = await fs.mkdtemp(
        path.join(os.tmpdir(), "am-codex-file-"),
      );
      try {
        await fs.writeFile(path.join(fileHome, "sessions"), "not-a-dir");
        const fileDriver = new CodexDriver({
          getCodexHome: () => fileHome,
          checkCliAvailable: async () => true,
        });
        try {
          const fileInfo = await fileDriver.probe();
          assert.strictEqual(fileInfo.storageReadable, false);
          assert.ok(
            fileInfo.warnings.some((w) => w.includes("not a directory")),
          );
        } finally {
          fileDriver.dispose();
        }
      } finally {
        await fs.rm(fileHome, { recursive: true, force: true });
      }

      // Overflow boundary: 50 valid rollouts + 1 zero-byte stub -> exact 50 (not capped);
      // adding a 51st valid rollout -> 50 with sessionCountCapped: true.
      const capHome = await fs.mkdtemp(path.join(os.tmpdir(), "am-codex-cap-"));
      try {
        const dayDir = path.join(capHome, "sessions", "2026", "12", "10");
        await fs.mkdir(dayDir, { recursive: true });
        await fs.writeFile(
          path.join(dayDir, "rollout-2026-12-10T00-00-00-empty-stub.jsonl"),
          "",
        );
        for (let i = 1; i <= 50; i++) {
          const pad = String(i).padStart(2, "0");
          const id = `00000000-0000-4000-8000-0000000000${pad}`;
          await writeJsonl(
            path.join(dayDir, `rollout-2026-12-10T01-${pad}-00-${id}.jsonl`),
            [
              {
                timestamp: "2026-12-10T01:00:00.000Z",
                type: "session_meta",
                payload: { id, cwd: "/repo", source: "cli" },
              },
            ],
          );
        }
        const capDriver = new CodexDriver({
          getCodexHome: () => capHome,
          checkCliAvailable: async () => true,
        });
        try {
          const fiftyInfo = await capDriver.probe();
          assert.strictEqual(fiftyInfo.sessionCount, 50);
          assert.strictEqual(fiftyInfo.sessionCountCapped, undefined);

          const id51 = "00000000-0000-4000-8000-000000000051";
          await writeJsonl(
            path.join(dayDir, `rollout-2026-12-10T02-00-00-${id51}.jsonl`),
            [
              {
                timestamp: "2026-12-10T02:00:00.000Z",
                type: "session_meta",
                payload: { id: id51, cwd: "/repo", source: "cli" },
              },
            ],
          );
          const cappedInfo = await capDriver.probe();
          assert.strictEqual(cappedInfo.sessionCount, 50);
          assert.strictEqual(cappedInfo.sessionCountCapped, true);
        } finally {
          capDriver.dispose();
        }
      } finally {
        await fs.rm(capHome, { recursive: true, force: true });
      }

      const refreshedInfo = await installed.probe({ refresh: true });
      assert.strictEqual(refreshedInfo.cliVersion, "0.175.2");
      assert.strictEqual(versionCalls, 2);
      installed.dispose();

      // Oversized Codex rollout hitting maxUnreadBytes keeps indexed metadata
      // across getSession()/listSessions()/updateSessionConfig()/live upserts.
      const limitHome = await fs.mkdtemp(
        path.join(os.tmpdir(), "am-codex-limit-"),
      );
      try {
        const limitDayDir = path.join(
          limitHome,
          "sessions",
          "2026",
          "12",
          "10",
        );
        await fs.mkdir(limitDayDir, { recursive: true });
        const limitId = "00000000-0000-4000-8000-000000000099";
        await writeJsonl(
          path.join(
            limitDayDir,
            `rollout-2026-12-10T03-00-00-${limitId}.jsonl`,
          ),
          [
            {
              timestamp: "2026-12-10T03:00:00.000Z",
              type: "session_meta",
              payload: { id: limitId, cwd: "/repo/codex-limit", source: "cli" },
            },
            {
              timestamp: "2026-12-10T03:00:01.000Z",
              type: "event_msg",
              payload: {
                type: "item_completed",
                item: {
                  type: "UserMessage",
                  content: [{ type: "text", text: "Oversized Codex prompt" }],
                },
              },
            },
            {
              timestamp: "2026-12-10T03:00:02.000Z",
              type: "event_msg",
              payload: { type: "task_complete", turn_id: "t1" },
            },
          ],
        );
        const limitedCodex = new CodexDriver({
          getCodexHome: () => limitHome,
          checkCliAvailable: async () => true,
          tailerOptions: { maxUnreadBytes: 64 },
        });
        const codexUpserts: Array<{ cwd: string; title: string }> = [];
        limitedCodex.startWatching(
          (update) => {
            if (update.type === "session_upsert" && update.session) {
              codexUpserts.push(update.session);
            }
          },
          () => undefined,
        );
        try {
          const events = await limitedCodex.getEvents(limitId, 0);
          assert.deepStrictEqual(events, []);
          const detail = await limitedCodex.getSession(limitId);
          assert.ok(detail);
          assert.strictEqual(detail.cwd, "/repo/codex-limit");
          assert.strictEqual(detail.title, "Oversized Codex prompt");

          const listed = await limitedCodex.listSessions(10);
          const listedRow = listed.find((s) => s.nativeId === limitId);
          assert.ok(listedRow);
          assert.strictEqual(listedRow.cwd, "/repo/codex-limit");
          assert.strictEqual(listedRow.title, "Oversized Codex prompt");

          const configured = await limitedCodex.updateSessionConfig(limitId, {
            effort: "high",
          });
          assert.strictEqual(configured.cwd, "/repo/codex-limit");
          assert.strictEqual(configured.title, "Oversized Codex prompt");
          assert.strictEqual(configured.config?.effort, "high");

          const countBeforeLiveEmit = codexUpserts.length;
          await (
            limitedCodex as unknown as {
              emitSessionUpdateForThread(id: string): Promise<void>;
            }
          ).emitSessionUpdateForThread(limitId);
          assert.strictEqual(
            codexUpserts.length,
            countBeforeLiveEmit + 1,
            "expected emitSessionUpdateForThread to publish a fresh upsert",
          );
          const latest = codexUpserts.at(-1);
          assert.ok(latest);
          assert.strictEqual(latest.cwd, "/repo/codex-limit");
          assert.strictEqual(latest.title, "Oversized Codex prompt");
        } finally {
          limitedCodex.dispose();
        }
      } finally {
        await fs.rm(limitHome, { recursive: true, force: true });
      }
    });
  });
});
