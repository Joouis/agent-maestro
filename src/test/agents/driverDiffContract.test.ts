import * as assert from "assert";

import { normalizeAgyTranscriptLine } from "../../agents/drivers/agyDriver";
import { ClaudeTranscriptNormalizer } from "../../agents/drivers/claudeDriver";
import { CodexRolloutNormalizer } from "../../agents/drivers/codexDriver";
import { normalizeCopilotEventLine } from "../../agents/drivers/copilotDriver";
import type { UnifiedEvent } from "../../agents/types";

function assertToolCall(
  events: UnifiedEvent[],
  label: string,
): Extract<UnifiedEvent, { type: "tool_call" }> {
  const ev = events.find(
    (e): e is Extract<UnifiedEvent, { type: "tool_call" }> =>
      e.type === "tool_call",
  );
  assert.ok(ev, `${label}: expected normalized tool_call event`);
  return ev;
}

suite("Driver Edit Tool Diff Contract Test Suite", () => {
  test("CodexRolloutNormalizer preserves custom_tool_call apply_patch and CommandExecution heredoc patch payloads", () => {
    const patchText = [
      "*** Begin Patch",
      "*** Update File: src/app.ts",
      "@@",
      "-const oldVal = 1;",
      "+const newVal = 2;",
      "*** End Patch",
    ].join("\n");

    const normalizer = new CodexRolloutNormalizer(
      "codex-diff-1",
      "2026-12-11T10:00:00.000Z",
    );
    const events = normalizer.feedLine(
      JSON.stringify({
        timestamp: "2026-12-11T10:00:01.000Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          call_id: "call-patch-1",
          name: "apply_patch",
          input: patchText,
        },
      }),
    );

    const call = assertToolCall(events, "Codex apply_patch");
    assert.strictEqual(call.name, "apply_patch");
    assert.strictEqual(call.kind, "file_edit");
    assert.strictEqual(call.input, patchText);

    const heredocCmd = `apply_patch <<'EOF'\n${patchText}\nEOF`;
    const shellEvents = normalizer.feedLine(
      JSON.stringify({
        timestamp: "2026-12-11T10:00:02.000Z",
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: {
            type: "CommandExecution",
            id: "cmd-patch-1",
            command: heredocCmd,
            status: "completed",
            exit_code: 0,
            aggregated_output:
              "Success. Updated the following files:\nM src/app.ts",
          },
        },
      }),
    );
    const cmdCall = assertToolCall(
      shellEvents,
      "Codex CommandExecution heredoc",
    );
    assert.strictEqual(cmdCall.kind, "command");
    assert.strictEqual(
      (cmdCall.input as { command: string }).command,
      heredocCmd,
    );
  });

  test("ClaudeTranscriptNormalizer preserves Edit / MultiEdit / Write tool inputs with file_edit kind", () => {
    const normalizer = new ClaudeTranscriptNormalizer(
      "claude-diff-1",
      "2026-12-11T10:00:00.000Z",
    );
    const events = normalizer.feedLine(
      JSON.stringify({
        type: "assistant",
        uuid: "u-edit-1",
        timestamp: "2026-12-11T10:00:02.000Z",
        message: {
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "toolu_edit_1",
              name: "Edit",
              input: {
                file_path: "/repo/src/a.ts",
                old_string: "return 1;",
                new_string: "return 2;",
              },
            },
            {
              type: "tool_use",
              id: "toolu_multi_1",
              name: "MultiEdit",
              input: {
                file_path: "/repo/src/b.ts",
                edits: [
                  { old_string: "foo", new_string: "bar" },
                  { old_string: "baz", new_string: "qux" },
                ],
              },
            },
            {
              type: "tool_use",
              id: "toolu_write_1",
              name: "Write",
              input: {
                file_path: "/repo/src/c.ts",
                content: "export const c = true;\n",
              },
            },
          ],
        },
      }),
    );

    const calls = events.filter(
      (e): e is Extract<UnifiedEvent, { type: "tool_call" }> =>
        e.type === "tool_call",
    );
    assert.strictEqual(calls.length, 3);
    assert.strictEqual(calls[0].name, "Edit");
    assert.strictEqual(calls[0].kind, "file_edit");
    assert.deepStrictEqual(calls[0].input, {
      file_path: "/repo/src/a.ts",
      old_string: "return 1;",
      new_string: "return 2;",
    });
    assert.strictEqual(calls[1].name, "MultiEdit");
    assert.strictEqual(calls[1].kind, "file_edit");
    assert.strictEqual(
      ((calls[1].input as { edits: unknown[] }).edits ?? []).length,
      2,
    );
    assert.strictEqual(calls[2].name, "Write");
    assert.strictEqual(calls[2].kind, "file_edit");
    assert.deepStrictEqual(calls[2].input, {
      file_path: "/repo/src/c.ts",
      content: "export const c = true;\n",
    });
  });

  test("normalizeCopilotEventLine preserves edit, JSON-string arguments, and str_replace_editor with file_edit kind", () => {
    const state = {
      seq: 0,
      turnRunning: false,
      pendingPermissionIds: new Set<string>(),
      sawError: false,
    };

    const editEvents = normalizeCopilotEventLine(
      JSON.stringify({
        type: "tool.execution_start",
        id: "cop-ev-1",
        timestamp: "2026-12-11T10:00:03.000Z",
        data: {
          toolCallId: "cop-call-1",
          toolName: "edit",
          arguments: JSON.stringify({
            path: "src/copilot.ts",
            old_str: "const x = false;",
            new_str: "const x = true;",
          }),
        },
      }),
      state,
    );

    const call = assertToolCall(editEvents, "Copilot edit JSON-string");
    assert.strictEqual(call.name, "edit");
    assert.strictEqual(call.kind, "file_edit");
    assert.strictEqual(typeof call.input, "string");

    const editorEvents = normalizeCopilotEventLine(
      JSON.stringify({
        type: "tool.execution_start",
        id: "cop-ev-2",
        timestamp: "2026-12-11T10:00:04.000Z",
        data: {
          toolCallId: "cop-call-2",
          toolName: "str_replace_editor",
          arguments: {
            command: "create",
            path: "src/new.ts",
            file_text: "export const n = 1;\n",
          },
        },
      }),
      state,
    );
    const editorCall = assertToolCall(
      editorEvents,
      "Copilot str_replace_editor",
    );
    assert.strictEqual(editorCall.name, "str_replace_editor");
    assert.strictEqual(editorCall.kind, "file_edit");
  });

  test("normalizeAgyTranscriptLine preserves edit_file, write_file (stringified booleans + JSON Content), and multi_replace_file_content", () => {
    const state = {
      seq: 0,
      createdAt: undefined as string | undefined,
      firstUserText: undefined as string | undefined,
      pendingToolCallIds: [] as Array<{ callId: string; name: string }>,
      lastStepKind: undefined as
        | "user"
        | "planner_tools"
        | "planner_final"
        | "generic_running"
        | "generic_done"
        | "error"
        | undefined,
    };

    const agyEvents = normalizeAgyTranscriptLine(
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 2,
        created_at: "2026-12-11T10:00:04.000Z",
        tool_calls: [
          {
            name: "edit_file",
            args: {
              Path: "/repo/src/agy.ts",
              Target: "oldLine()",
              Replacement: "newLine()",
            },
          },
          {
            name: "write_file",
            args: {
              Path: "/repo/config.json",
              Overwrite: "true",
              Content: '{"ok":true}',
            },
          },
          {
            name: "multi_replace_file_content",
            args: {
              TargetFile: "/repo/src/multi.ts",
              ReplacementChunks: [
                { TargetContent: "a", ReplacementContent: "b" },
              ],
            },
          },
        ],
      }),
      state,
    );

    const calls = agyEvents.filter(
      (e): e is Extract<UnifiedEvent, { type: "tool_call" }> =>
        e.type === "tool_call",
    );
    assert.strictEqual(calls.length, 3);
    assert.strictEqual(calls[0].name, "edit_file");
    assert.strictEqual(calls[0].kind, "file_edit");
    assert.strictEqual(calls[1].name, "write_file");
    assert.strictEqual(calls[1].kind, "file_edit");
    assert.deepStrictEqual(calls[1].input, {
      Path: "/repo/config.json",
      Overwrite: "true",
      Content: { ok: true },
    });
    assert.strictEqual(calls[2].name, "multi_replace_file_content");
    assert.strictEqual(calls[2].kind, "file_edit");
  });
});
