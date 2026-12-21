import { expect, it } from "vitest";

import type { UnifiedEvent } from "../types";
import { buildTranscriptBlocks } from "./TranscriptItem";
import { promptIndex } from "./promptIndex";
import { collectChanges } from "./turnChanges";

const ts = "2026-12-15T00:00:00Z";
const prompt = (seq: number, turnId?: string): UnifiedEvent => ({
  type: "user_message",
  id: "p" + seq,
  seq,
  turnId,
  text: "test",
  ts,
});
const tool = (seq: number, name: string, input: unknown): UnifiedEvent => ({
  type: "tool_call",
  callId: "call" + seq,
  kind: "file_edit",
  name,
  status: "running",
  input,
  seq,
  ts,
});
const result = (
  seq: number,
  call: number,
  output = "ok",
  isError = false,
  exitCode?: number,
): UnifiedEvent => ({
  type: "tool_result",
  seq,
  callId: "call" + call,
  ts,
  output,
  isError,
  exitCode,
});
const collect = (events: UnifiedEvent[], settled = true) => [
  ...collectChanges(
    events,
    buildTranscriptBlocks(events),
    promptIndex(events),
    settled,
  ).values(),
];
const patch =
  "*** Begin Patch\n*** Update File: old.ts\n*** Move to: new.ts\n@@\n-old\n+new\n*** Add File: added.txt\n+first\n*** End Patch";
it("pairs a late Codex result with the originating turn and displays supported statistics only", () => {
  const events = [
    prompt(1),
    tool(2, "apply_patch", patch),
    prompt(3),
    result(4, 2, "Success. Updated the following files:"),
  ];
  const [changes] = collect(events, false);
  expect([...changes.files.keys()]).toEqual(["new.ts", "added.txt"]);
  expect(changes.files.get("new.ts")?.[0]).toMatchObject({
    seq: 2,
    oldPath: "old.ts",
    counts: [1, 1],
  });
  expect(changes.files.get("added.txt")?.[0].counts).toEqual([1, 0]);
});
it("groups Claude, Copilot and Antigravity mutations by path and native turn", () => {
  const events = [
    prompt(1, "a"),
    tool(2, "Edit", { file_path: "test", old_string: "a", new_string: "b" }),
    result(3, 2),
    prompt(4, "a"),
    tool(
      5,
      "str_replace_editor",
      JSON.stringify({ path: "test", command: "insert", new_str: "c" }),
    ),
    result(6, 5),
    tool(7, "replace_file_content", {
      TargetFile: "other",
      TargetContent: "a",
      ReplacementContent: "b",
    }),
    result(8, 7),
    prompt(9),
    tool(10, "Write", { file_path: "test" }),
    result(11, 10),
  ];
  const cards = collect(events);
  expect(cards).toHaveLength(2);
  expect(cards[0].files.get("test")?.map((e) => e.seq)).toEqual([2, 5]);
  expect(cards[0].files.has("other")).toBe(true);
  expect(cards[1].files.get("test")?.[0].index).toBeUndefined();
});
it("ignores orphans, unresolved, failed, unsupported and read-only tools", () => {
  const events = [
    tool(1, "Write", { file_path: "old" }),
    result(2, 1),
    prompt(3),
    tool(4, "apply_patch", patch),
    result(5, 4, "Verification failed"),
    tool(6, "Edit", { path: "b" }),
    result(7, 6, "ok", true),
    tool(8, "Write", { path: "c" }),
    result(9, 8, "", false, 1),
    tool(10, "str_replace_editor", { path: "read", command: "view" }),
    result(11, 10),
    tool(12, "Read", { path: "x" }),
    result(13, 12),
    tool(14, "Write", { path: "pending" }),
    result(15, 33),
    tool(16, "Edit", { old_string: "a", new_string: "b" }),
    result(17, 16),
  ];
  expect(collect(events)).toEqual([]);
});
it("waits for completion and bounds large turns", () => {
  const events = [
    prompt(1),
    tool(
      2,
      "apply_patch",
      "*** Begin Patch\n" +
        Array.from(
          { length: 70 },
          (_, n) => "*** Add File: f" + n + "\n+x",
        ).join("\n") +
        "\n*** End Patch",
    ),
    result(3, 2, "Success"),
  ];
  expect(collect(events, false)).toEqual([]);
  const [card] = collect(
    [...events, { type: "turn_status", status: "idle", seq: 4, ts }],
    false,
  );
  expect(card.partial).toBe(true);
  expect(card.files.size).toBe(64);
});

it("honors a native call ID when a buffered prompt follows its tool", () => {
  const events: UnifiedEvent[] = [
    prompt(1, "a"),
    { ...tool(2, "Write", { file_path: "b.txt" }), turnId: "b" },
    result(3, 2),
    prompt(4, "b"),
  ];
  const footers = collectChanges(
    events,
    buildTranscriptBlocks(events),
    promptIndex(events),
    true,
  );
  expect([...footers.keys()][0]).toMatchObject({
    kind: "user_message",
    seq: 4,
  });
});
it("reads failure fields by value and ignores unrelated command volume", () => {
  const events: UnifiedEvent[] = [prompt(1)];
  for (let i = 2; i < 260; i += 2) {
    events.push({
      type: "tool_call",
      name: "shell",
      kind: "command",
      seq: i,
      ts,
      callId: "cmd" + i,
      status: "done",
      input: "pwd",
    });
  }
  events.push(
    tool(300, "Write", { path: "a" }),
    result(301, 300, '{"path":"a","success":false}'),
    tool(302, "Write", { path: "b" }),
    result(303, 302, '{"failed":false}'),
  );
  expect([...collect(events)[0].files.keys()]).toEqual(["b"]);
});
it("suppresses incomplete snippet counts and retains both paths from a large rename", () => {
  const events = [
    prompt(1),
    tool(2, "MultiEdit", {
      path: "a",
      edits: [
        { old_string: "a", new_string: "b" },
        { new_string: "missing old" },
      ],
    }),
    result(3, 2),
    tool(4, "apply_patch", patch + "x".repeat(260000)),
    result(5, 4, "Success"),
  ];
  const [card] = collect(events);
  expect(card.partial).toBe(true);
  expect(card.files.get("a")?.[0].counts).toBeUndefined();
  expect(card.files.get("new.ts")?.[0]).toMatchObject({
    oldPath: "old.ts",
    action: "renamed",
  });
});

it("never converts substring replacements into file-level counts", () => {
  const [card] = collect([
    prompt(1),
    tool(2, "Edit", { path: "a", old_string: "foo", new_string: "" }),
    result(3, 2),
  ]);
  expect(card.files.get("a")?.[0].counts).toBeUndefined();
});
it("keeps a bounded leading path for large JSON inputs", () => {
  const [card] = collect([
    prompt(1),
    tool(
      2,
      "create",
      JSON.stringify({ path: "large.md", file_text: "x".repeat(501000) }),
    ),
    result(3, 2),
  ]);
  expect(card.partial).toBe(true);
  expect(card.files.has("large.md")).toBe(true);
});

it("marks truncated JSON results partial and resolves the owner on a later call update", () => {
  const updated = { ...tool(2, "Write", { path: "b" }), seq: 3, turnId: "b" };
  const events = [
    prompt(1, "a"),
    tool(2, "Write", { path: "b" }),
    updated,
    prompt(4, "b"),
    result(5, 2),
    tool(6, "Edit", { path: "b" }),
    result(7, 6, JSON.stringify({ note: "x".repeat(20000) })),
  ];
  const cards = collectChanges(
    events,
    buildTranscriptBlocks(events),
    promptIndex(events),
    true,
  );
  expect(cards.size).toBe(1);
  expect([...cards.keys()][0]).toMatchObject({
    kind: "work_log",
    steps: [{ seq: 6 }],
  });
  expect([...cards.values()][0].files.get("b")?.[0].seq).toBe(2);
  expect([...cards.values()][0].partial).toBe(true);
});
it("does not charge views to the edit budget or discard an explicit completion without a tagged prompt", () => {
  const events: UnifiedEvent[] = [prompt(1)];
  for (let i = 2; i < 260; i += 2)
    events.push(
      tool(i, "str_replace_editor", { command: "view", path: "view" }),
      result(i + 1, i),
    );
  events.push(
    tool(
      300,
      "str_replace_editor",
      JSON.stringify({
        command: "create",
        path: "big",
        file_text: "x".repeat(300000),
      }),
    ),
    result(301, 300),
    { type: "turn_status", seq: 302, ts, turnId: "native", status: "idle" },
  );
  const [card] = collect(events, false);
  expect(card.partial).toBe(true);
  expect([...card.files.keys()]).toEqual(["big"]);
  expect(card.files.get("big")?.[0].index).toBeUndefined();
});
it("does not report a path cut off at the end of a bounded patch", () => {
  const raw =
    "*** Begin Patch\n*** Add File: a\n+x\n".padEnd(249980, "x") +
    "\n*** Add File: " +
    "b".repeat(100) +
    "\n+test\n*** End Patch";
  const [card] = collect([
    prompt(1),
    tool(2, "apply_patch", raw),
    result(3, 2, "Success"),
  ]);
  expect([...card.files.keys()]).toEqual(["a"]);
});

it("uses a tagged start to keep an untagged prompt open when the previous turn is outside history", () => {
  const events: UnifiedEvent[] = [
    { type: "turn_status", turnId: "b", seq: 1, ts, status: "running" },
    prompt(2),
    tool(3, "Write", { path: "b" }),
    result(4, 3),
    { type: "turn_status", turnId: "a", seq: 5, ts, status: "idle" },
  ];
  expect(collect(events, false)).toHaveLength(0);
  events.push({ type: "turn_status", turnId: "b", seq: 6, ts, status: "idle" });
  expect(collect(events, false)).toHaveLength(1);
});

it("does not close a running turn on a delayed completion for an earlier untagged prompt", () => {
  const events: UnifiedEvent[] = [
    prompt(1),
    { ...tool(2, "Write", { path: "a" }), turnId: "a" },
    result(3, 2),
    prompt(4),
    { ...tool(5, "Write", { path: "b" }), turnId: "b" },
    result(6, 5),
    { type: "turn_status", turnId: "a", seq: 7, ts, status: "idle" },
  ];
  const cards = collect(events, false);
  expect(cards).toHaveLength(1);
  expect(cards[0].files.has("a")).toBe(true);
});
it("ignores oversized view output and uses complete leading paths in truncated arguments", () => {
  const events = [
    prompt(1),
    tool(2, "str_replace_editor", { command: "view", path: "ignored" }),
    result(3, 2, "{" + "x".repeat(20000)),
    tool(4, "apply_patch", patch),
    result(5, 4),
  ];
  expect(collect(events)[0].partial).toBe(false);
  const [card] = collect([
    ...events,
    tool(6, "Write", '{"path":"b","content":"' + "a".repeat(300000)),
    result(7, 6),
  ]);
  expect(card.files.has("b")).toBe(true);
  expect(card.partial).toBe(true);
});
