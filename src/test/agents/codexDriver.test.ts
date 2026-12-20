import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import {
  CodexDriver,
  CodexRolloutNormalizer,
  inferSessionStatus,
} from "../../agents/drivers/codexDriver";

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
      assert.strictEqual(collabCall.kind, "subagent");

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
      assert.deepStrictEqual(uninstalledInfo.warnings, []);
      uninstalled.dispose();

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
    });
  });
});
