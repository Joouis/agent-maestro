import { describe, expect, it } from "vitest";

import { mergeOutcomes } from "../turnOutcomes";
import type { AgentId, TurnOutcome, UnifiedEvent } from "../types";
import { buildTranscriptBlocks } from "./TranscriptItem";
import { promptIndex } from "./promptIndex";
import { activityGroups, indexTurns, outcomeLabel } from "./turnPresentation";

const ts = "2026-12-23T08:00:00Z";
const user = (seq: number, turnId?: string): UnifiedEvent => ({
  seq,
  id: "u" + seq,
  ts,
  type: "user_message",
  text: "hi",
  turnId,
});
const text = (
  seq: number,
  phase?: "final" | "commentary",
  turnId?: string,
): UnifiedEvent => ({
  seq,
  ts,
  type: "assistant_text",
  text: "answer " + seq,
  id: "a" + seq,
  phase,
  turnId,
});
const thought = (seq: number, turnId?: string): UnifiedEvent => ({
  seq,
  ts,
  type: "assistant_thinking",
  text: "checking",
  id: "t" + seq,
  turnId,
});
const call = (
  seq: number,
  turnId?: string,
): Extract<UnifiedEvent, { type: "tool_call" }> => ({
  seq,
  ts,
  type: "tool_call",
  name: "Edit",
  kind: "file_edit",
  callId: "edit",
  status: "running",
  turnId,
});
const end = (
  seq: number,
  outcome?: "completed" | "failed" | "interrupted",
  turnId?: string,
): UnifiedEvent => ({
  seq,
  ts,
  type: "turn_status",
  status: "idle",
  turnId,
  completion: outcome ? { outcome } : undefined,
});
const fact: TurnOutcome = {
  generation: "g",
  opener: { id: "u1", seq: 1 },
  content: { id: "a4", seq: 4 },
  phase: "confirmed",
  completion: { outcome: "completed" },
};
function view(
  events: UnifiedEvent[],
  agent: AgentId = "codex",
  outcomes: TurnOutcome[] = [],
  running = false,
) {
  const index = indexTurns(events, agent, running, [], {
    generation: "g",
    outcomes,
  });
  const blocks = buildTranscriptBlocks(events, running, agent, [], index);
  return {
    index,
    blocks,
    groups: [...activityGroups(blocks, index).values()],
    answers: blocks
      .filter((b) => b.kind === "assistant_final")
      .map((b) => b.text),
  };
}
describe("turn presentation", () => {
  it("does not consume a pending Codex start on an ambiguous terminal", () => {
    const records: UnifiedEvent[] = [
      user(1, "A"),
      text(2, "final", "A"),
      end(3, "completed", "A"),
      { type: "turn_status", seq: 4, ts, turnId: "B", status: "running" },
      end(5),
      thought(6),
    ];
    const before = indexTurns(records, "codex", true);
    expect(before.awaitingOpener).toBe(true);
    expect(before.owners.has(6)).toBe(false);
    const after = indexTurns([...records, user(7)], "codex", true);
    expect(after.current?.id).toBe("B");
    expect(after.turns[0].completion?.outcome).toBe("completed");
    expect(
      indexTurns([...records, end(7, "interrupted", "B")], "codex", true)
        .awaitingOpener,
    ).toBe(false);
  });

  it("keeps an anonymous Codex start separate from the previous completion", () => {
    const records: UnifiedEvent[] = [
      user(1, "A"),
      text(2, "commentary", "A"),
      text(3, "final", "A"),
      end(4, "completed", "A"),
      { type: "turn_status", seq: 5, ts, status: "running" },
    ];
    const before = view(records, "codex", [], true);
    expect(before.index.awaitingOpener).toBe(true);
    expect(before.index.owners.has(5)).toBe(false);
    expect(before.groups[0].turn.completion?.outcome).toBe("completed");
    const after = view(
      [...records, thought(6), user(7, "B")],
      "codex",
      [],
      true,
    );
    expect(after.index.owners.has(6)).toBe(false);
    expect(after.index.awaitingOpener).toBe(false);
    expect(after.groups[0].turn.completion?.outcome).toBe("completed");
  });

  it("splits Copilot navigation at shutdown even when the same interaction ID returns", () => {
    const id = "copilot-interaction:a";
    const records: UnifiedEvent[] = [
      user(1, id),
      user(2, id),
      { type: "turn_status", seq: 3, ts, status: "idle", sessionEnded: true },
      user(4, id),
    ];
    expect(promptIndex(records, "copilot").map((p) => p.turn)).toEqual([
      1, 1, 2,
    ]);
  });
  it.each(["claude", "antigravity", "copilot"] as const)(
    "%s requires its exact last content anchor",
    (agent) => {
      const records = [
        user(1),
        text(2, "commentary"),
        text(3),
        text(4, "final"),
      ];
      for (const invalid of [
        { ...fact, generation: "retired" },
        { ...fact, content: { id: "a3", seq: 4 } },
        { ...fact, opener: { id: "other", seq: 1 } },
      ])
        expect(
          view(records, agent, [invalid]).index.current?.completion,
        ).toBeUndefined();
      expect(view(records.slice(0, 3), agent, [fact]).groups).toHaveLength(0);
      const result = view(records, agent, [fact]);
      expect(result.groups[0].turn.completion?.outcome).toBe("completed");
      expect(result.answers).toEqual(["answer 3", "answer 4"]);
      expect(view([...records, thought(5)], agent, [fact]).groups).toHaveLength(
        0,
      );
      expect(view(records, agent, [fact], true).groups).toHaveLength(0);
    },
  );
  it("keeps replies on either side of a steer, sharing one control", () => {
    const r = view([
      user(1, "a"),
      text(2, "commentary"),
      text(3),
      user(4, "a"),
      text(5, "commentary"),
      text(6),
      end(7, "completed", "a"),
    ]);
    expect(r.groups).toHaveLength(1);
    expect(r.groups[0].ranges).toHaveLength(2);
    expect(r.answers).toEqual(["answer 3", "answer 6"]);
  });
  it.each(["codex", "claude", "copilot", "antigravity"] as const)(
    "%s shows no empty activity for a reply with only hidden thinking",
    (agent) => {
      const result = view(
        [user(1), thought(2), text(3, "final"), end(4, "completed")],
        agent,
      );
      expect(result.blocks.map((b) => b.kind)).toEqual([
        "user_message",
        "assistant_final",
      ]);
      expect(result.groups).toHaveLength(0);
      expect(
        view([user(1), thought(2), end(3, "interrupted")], agent).blocks,
      ).toMatchObject([
        { kind: "user_message" },
        { kind: "turn_error", text: "Stopped" },
      ]);
    },
  );
  it("breaks lookahead at idle and preserves the only output", () => {
    expect(view([user(1), text(2), end(3), thought(4)]).answers).toEqual([
      "answer 2",
    ]);
    expect(
      view([user(1), text(2), thought(3), end(4, "completed")]).groups,
    ).toHaveLength(0);
    expect(view([user(1), call(2), end(3, "completed")]).groups).toHaveLength(
      0,
    );
  });
  it("keeps an unresolved Codex call open when its prompt arrives late", () => {
    const records = [
      call(1, "a"),
      user(2, "a"),
      text(3, "final", "a"),
      end(4, "completed", "a"),
    ];
    const { index, groups } = view(records);
    expect(index.current?.pending.has(1)).toBe(true);
    expect(groups).toHaveLength(0);
    const result: UnifiedEvent = {
      type: "tool_result",
      callId: "edit",
      output: "ok",
      seq: 5,
      ts,
      turnId: "a",
    };
    expect(view([...records, result]).groups).toHaveLength(1);
  });
  it.each(["tool_result", "done", "error"] as const)(
    "resolves %s before the delayed Codex prompt",
    (status) => {
      const first = call(1, "a");
      const terminal: UnifiedEvent =
        status === "tool_result"
          ? {
              type: "tool_result",
              callId: "edit",
              output: "ok",
              seq: 2,
              ts,
              turnId: "a",
            }
          : { ...first, seq: 2, status };
      const { index, groups } = view([
        first,
        terminal,
        user(3, "a"),
        text(4, "final", "a"),
        end(5, "completed", "a"),
      ]);
      expect(index.current?.pending.size).toBe(0);
      expect(groups).toHaveLength(1);
    },
  );
  it.each(["failed", "interrupted"] as const)(
    "preserves partial text and folds unfinished work after %s",
    (outcome) => {
      const r = view(
        [user(1), text(2, "commentary"), call(3), end(4, outcome)],
        "claude",
      );
      expect(r.answers).toEqual(["answer 2"]);
      expect(r.groups[0].ranges[0].steps[0]).toMatchObject({
        unavailable: "No result recorded",
      });
      expect(r.groups[0].first).toBe(r.blocks[1]);
    },
  );
  it("keeps failures visible until the matching partial reply arrives, even with B present", () => {
    const failure: TurnOutcome = {
      ...fact,
      completion: { outcome: "failed" },
      reason: "Oops",
    };
    const r = view(
      [user(1, "a"), thought(2), user(3, "b"), text(4, undefined, "b")],
      "claude",
      [failure],
    );
    expect(r.groups).toHaveLength(0);
    expect(r.blocks[1]).toMatchObject({ kind: "turn_error", text: "Oops" });
    const notice = { ...failure, phase: "reconciling" as const };
    const h = mergeOutcomes(
      { generation: "g", outcomes: [] },
      [notice, { ...failure, reason: undefined }, notice, fact],
      1,
    );
    expect(h.outcomes).toMatchObject([
      { phase: "confirmed", reason: "Oops", completion: { outcome: "failed" } },
    ]);
  });
  it("keeps the executing Copilot step current until the queued request starts", () => {
    const a = "copilot-interaction:a";
    const b = "copilot-interaction:b";
    const events: UnifiedEvent[] = [
      user(1, a),
      { type: "turn_status", seq: 2, ts, turnId: a, status: "running" },
      user(3, b),
    ];
    const queued = indexTurns(events, "copilot", true);
    expect(queued.current?.id).toBe(a);
    expect(queued.turns.map((turn) => turn.active)).toEqual([true, false]);
    const next = indexTurns(
      [
        ...events,
        end(4, undefined, a),
        { type: "turn_status", seq: 5, ts, turnId: b, status: "running" },
      ],
      "copilot",
      true,
    );
    expect(next.current?.id).toBe(b);
    expect(next.turns.map((turn) => turn.active)).toEqual([false, true]);
  });
  it("isolates unfinished calls when Copilot resumes with reused IDs", () => {
    const id = "copilot-interaction:a";
    const events: UnifiedEvent[] = [
      user(1, id),
      call(2, id),
      { type: "turn_status", seq: 3, ts, status: "idle", sessionEnded: true },
      user(4, id),
      call(5, id),
      {
        type: "tool_result",
        seq: 6,
        ts,
        turnId: id,
        callId: "edit",
        output: "ok",
      },
    ];
    const index = indexTurns(events, "copilot", true);
    expect(index.turns.map((t) => t.active)).toEqual([false, true]);
    expect(index.paired.get(6)).toBe(5);
    expect(index.owners.get(2)?.pending.has(2)).toBe(true);
    expect(index.current?.pending.size).toBe(0);
  });
  it("separates legacy Copilot steps, orphan output, and backgrounds", () => {
    expect(
      promptIndex([user(1, "0"), user(2, "0")], "copilot").map((p) => p.turn),
    ).toEqual([1, 2]);
    for (const backgrounded of [true, undefined]) {
      const r = view(
        [
          user(1),
          call(2),
          {
            type: "tool_result",
            seq: 3,
            ts,
            callId: "edit",
            output: "ok",
            backgrounded,
          },
          text(4),
        ],
        "antigravity",
        [fact],
      );
      expect(r.groups).toHaveLength(0);
    }
  });
  it("uses Agy batch IDs for display only and still accepts a late native match", () => {
    const events: UnifiedEvent[] = [
      user(1),
      { ...call(2), callId: "agy-step-12-0" },
      { ...call(3), callId: "agy-step-12-1" },
      {
        type: "tool_result",
        ts,
        seq: 4,
        callId: "agy-batch-12-result-13",
        output: "unknown",
        backgrounded: false,
      },
      {
        type: "tool_result",
        ts,
        seq: 5,
        callId: "agy-step-12-0",
        output: "matched",
        backgrounded: false,
      },
    ];
    const { index, blocks } = view(events, "antigravity");
    expect(index.paired.has(4)).toBe(false);
    expect(index.owners.has(4)).toBe(false);
    expect(index.current?.pending).toEqual(new Set([3]));
    expect(blocks[1]).toMatchObject({
      steps: [
        { seq: 2, output: "matched" },
        { seq: 3, status: "running" },
        { seq: 4, orphan: true, output: "unknown" },
      ],
    });
  });
  it("does not move unpaired Agy output above a recorded answer", () => {
    const { blocks } = view(
      [
        user(1),
        {
          ...call(2),
          name: "ask_question",
          kind: "other",
          callId: "agy-step-8-0",
          input: {
            questions: [
              {
                question: "Pick?",
                options: ["Blue", "Orange"],
                is_multi_select: false,
              },
            ],
          },
        },
        { ...call(3), callId: "agy-step-12-0" },
        {
          type: "tool_result",
          seq: 4,
          ts,
          callId: "agy-step-8-0",
          output: "A1: Blue",
          backgrounded: false,
        },
        {
          type: "tool_result",
          seq: 5,
          ts,
          callId: "agy-batch-12-result-13",
          output: "later",
          backgrounded: false,
        },
      ],
      "antigravity",
    );
    expect(blocks.slice(-2)).toMatchObject([
      { kind: "question_answer" },
      { kind: "work_log", steps: [{ seq: 5, orphan: true }] },
    ]);
  });
  it("keeps unrelated, failed, background and unknown Agy results outside a batch", () => {
    const input = { ...call(2), callId: "agy-step-12-0" };
    const output = {
      type: "tool_result" as const,
      ts,
      seq: 4,
      callId: "agy-batch-12-result-13",
      output: "text",
      backgrounded: false,
    };
    const cases: UnifiedEvent[][] = [
      [user(3), output],
      [text(3, "commentary"), output],
      [{ ...output, turnId: "different" }],
      [{ ...output, callId: "agy-batch-1-result-13" }],
      [{ ...output, callId: "agy-result-13" }],
      [{ ...output, isError: true }],
      [{ ...output, exitCode: 1 }],
      [{ ...output, backgrounded: true }],
      [{ ...output, backgrounded: undefined }],
    ];
    for (const tail of cases) {
      const { blocks } = view([user(1), input, ...tail], "antigravity");
      expect(blocks.at(-1)).toMatchObject({
        steps: [{ seq: 4, orphan: true }],
      });
    }
    const { blocks } = view([user(1), input, output], "codex");
    expect(blocks.at(-1)).toMatchObject({ steps: [{ seq: 4, orphan: true }] });
    const mixed = view(
      [
        user(1),
        input,
        { ...input, seq: 3, callId: "agy-step-12-1" },
        { ...output, isError: true },
        { ...output, seq: 5, callId: "agy-batch-12-result-14" },
      ],
      "antigravity",
    );
    expect(mixed.blocks[1]).toMatchObject({
      steps: [{ seq: 2 }, { seq: 3 }, { seq: 5, orphan: true }],
    });
    expect(mixed.blocks[2]).toMatchObject({
      steps: [{ seq: 4, isError: true }],
    });
  });
  it("does not let a late result or stop settle the newer request", () => {
    const r = view([
      user(1, "a"),
      call(2, "a"),
      user(3, "b"),
      thought(4),
      text(5),
      {
        type: "tool_result",
        seq: 6,
        ts,
        callId: "edit",
        turnId: "a",
        output: "ok",
      },
      end(7, "interrupted", "a"),
    ]);
    expect(r.groups).toHaveLength(1);
    expect(r.groups[0].turn.id).toBe("a");
    expect(r.groups[0].ranges[0].steps[0]).toMatchObject({ output: "ok" });
  });
  it("uses validated elapsed time only", () => {
    expect(
      [0, 45, 32999, 154000, 3723000].map((durationMs) =>
        outcomeLabel({ outcome: "completed", durationMs }, false),
      ),
    ).toEqual([
      "View activity",
      "Worked for <1s",
      "Worked for 32s",
      "Worked for 2m 34s",
      "Worked for 1h 02m 03s",
    ]);
  });
});
