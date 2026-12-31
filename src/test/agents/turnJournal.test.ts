import * as assert from "node:assert/strict";

import { normalizeAgyTranscriptLine } from "../../agents/drivers/agyDriver";
import { ClaudeTranscriptNormalizer } from "../../agents/drivers/claudeDriver";
import { CodexRolloutNormalizer } from "../../agents/drivers/codexDriver";
import { normalizeCopilotEventLine } from "../../agents/drivers/copilotDriver";
import {
  TurnJournal,
  createJournalFactory,
  createTurnStarter,
} from "../../agents/turnJournal";
import type {
  SessionStreamEvent,
  TurnOutcome,
  UnifiedEvent,
} from "../../agents/types";
import {
  TurnOutcomeSchema,
  UnifiedEventSchema,
} from "../../server/schemas/podium";
import { transcriptWindow } from "../../server/utils/transcriptWindow";

const ts = "2026-12-23T02:00:00Z";
function capture() {
  const events: UnifiedEvent[] = [];
  const outcomes: TurnOutcome[] = [];
  const journal = new TurnJournal((o) => outcomes.push(o));
  return { events, outcomes, journal };
}

suite("Podium turn evidence", () => {
  test("a retained journal publishes to the current watcher for its session", () => {
    const received: [string, SessionStreamEvent][] = [];
    let listener:
      ((id: string, event: SessionStreamEvent) => void) | undefined = () =>
      assert.fail("retired watcher received an outcome");
    const create = createJournalFactory(() => listener);
    const journal = create("one");
    listener = undefined;
    journal.interrupt({ seq: 1, id: "offline" });
    listener = (id, event) => received.push([id, event]);
    journal.interrupt({ seq: 2, id: "online" });
    assert.deepEqual(received, [
      ["one", { kind: "turn_outcome", outcome: journal.snapshot()[1] }],
    ]);
  });

  test("dispatch reads the current tail and falls back to a new journal only when needed", () => {
    const { journal, events } = capture();
    const tailer = { hasPartialLine: true };
    const tails = new Map([["one", { events, tailer }]]);
    const begin = createTurnStarter(
      tails,
      (id) => (id === "one" ? journal : undefined),
      createJournalFactory(() => undefined),
    );
    const fresh = begin("two", "new", true);
    assert.ok(fresh && fresh !== journal);
    for (const text of ["partial", "next"]) {
      assert.equal(begin("one", text, true), journal);
      events.push({
        type: "user_message",
        seq: events.length + 1,
        ts,
        id: text,
        text,
      });
      journal.finish("interrupted");
      journal.reconcile("claude", events, false);
      tailer.hasPartialLine = false;
    }
    assert.deepEqual(
      journal.snapshot().map((o) => o.opener.id),
      ["next"],
    );
  });

  test("first attachment keeps a new session's pending dispatch, a rebuild retires it", () => {
    const { journal, events } = capture();
    const runtime = { journal };
    journal.begin(events, "new chat");
    journal.finish("interrupted");
    const create = () => new TurnJournal(() => {});
    const first = TurnJournal.attach(runtime, create);
    events.push({
      type: "user_message",
      seq: 1,
      id: "a",
      ts,
      text: "new chat",
    });
    first.reconcile("claude", events, false);
    assert.equal(first.snapshot()[0]?.completion.outcome, "interrupted");
    const rebuilt = TurnJournal.attach(runtime, create);
    assert.equal(runtime.journal, rebuilt);
    assert.notEqual(rebuilt.generation, first.generation);
    rebuilt.reconcile("claude", events, false);
    assert.deepEqual(rebuilt.snapshot(), []);
  });

  test("repeated Codex starts keep the original time without overriding a native duration", () => {
    for (const duration_ms of [undefined, 12000]) {
      const c = new CodexRolloutNormalizer("thread", ts);
      const feed = (type: string, seconds: number) =>
        c.feedLine(
          JSON.stringify({
            type: "event_msg",
            timestamp: new Date(Date.parse(ts) + seconds * 1000).toISOString(),
            payload: {
              type,
              turn_id: "a",
              ...(type === "task_complete" ? { duration_ms } : {}),
            },
          }),
        )[0];
      feed("task_started", 0);
      feed("task_started", 7);
      const end = feed("task_complete", 10);
      assert.ok(end.type === "turn_status");
      assert.equal(end.completion?.durationMs, duration_ms ?? 10000);
    }
  });

  test("a named Codex prompt identifies its sole anonymous start without poisoning the next end", () => {
    for (const legacy of [false, true]) {
      const c = new CodexRolloutNormalizer("thread", ts);
      const feed = (payload: object, timestamp = ts, type = "event_msg") =>
        c.feedLine(JSON.stringify({ type, timestamp, payload }))[0];
      feed({ type: "task_started" });
      if (legacy) {
        feed(
          {
            type: "message",
            role: "user",
            turn_id: "a",
            content: [{ type: "input_text", text: "hello" }],
          },
          ts,
          "response_item",
        );
        c.flushFallbackMessages();
      } else {
        feed({
          type: "item_completed",
          turn_id: "a",
          item: {
            type: "UserMessage",
            id: "p",
            content: [{ type: "input_text", text: "hello" }],
          },
        });
      }
      const a = feed(
        { type: "task_complete", turn_id: "a" },
        "2026-12-23T02:00:03Z",
      );
      assert.ok(a.type === "turn_status");
      assert.equal(a.completion?.durationMs, 3000);
      feed({ type: "task_started", turn_id: "b" });
      const b = feed({ type: "task_complete" });
      assert.ok(
        b.type === "turn_status" && b.completion?.outcome === "completed",
      );
      assert.equal(b.turnId, "b");
      assert.equal(c.meta.lastTurnSignal, "idle");
    }
  });

  test("Codex accepts an anonymous end after all competing starts have resolved", () => {
    const c = new CodexRolloutNormalizer("thread", ts);
    const feed = (type: string, turn_id?: string) =>
      c.feedLine(
        JSON.stringify({
          type: "event_msg",
          timestamp: ts,
          payload: { type, turn_id },
        }),
      )[0];
    feed("task_started", "a");
    feed("task_started", "a");
    feed("task_started", "b");
    feed("task_complete", "a");
    const uncertain = feed("task_complete");
    assert.ok(uncertain.type === "turn_status" && !uncertain.completion);
    feed("task_complete", "b");
    feed("task_started", "c");
    const done = feed("task_complete");
    assert.ok(
      done.type === "turn_status" && done.completion?.outcome === "completed",
    );
    assert.equal(done.turnId, "c");
    assert.equal(c.meta.lastTurnSignal, "idle");
  });

  test("paging distinguishes repeated tool updates from reused call IDs and honors notice anchors", () => {
    const prompt = (seq: number): UnifiedEvent => ({
      type: "user_message",
      seq,
      ts,
      id: "u" + seq,
      text: "task",
    });
    const call = {
      type: "tool_call",
      name: "shell",
      kind: "command",
      ts,
      seq: 2,
      callId: "c",
      status: "running",
    } as const;
    const rows: UnifiedEvent[] = [
      prompt(1),
      call,
      { ...call, seq: 3, status: "done" },
      prompt(4),
      prompt(5),
    ];
    const page = { turnLimit: 1, anchorKey: "tool:c", includeSeq: 2 };
    assert.equal(
      transcriptWindow(rows, {
        ...page,
        anchorKey: "files:u1",
        includeSeq: 80,
      })[0].seq,
      1,
    );
    assert.equal(transcriptWindow(rows, page)[0].seq, 1);
    assert.equal(
      transcriptWindow(rows, {
        ...page,
        anchorKey: "outcome:u1",
        includeSeq: 80,
      })[0].seq,
      1,
    );
    assert.equal(
      transcriptWindow([...rows, { ...call, seq: 6 }], page)[0].seq,
      5,
    );
    assert.equal(
      transcriptWindow(
        [
          prompt(1),
          call,
          { type: "tool_result", seq: 3, ts, callId: "c", output: "ok" },
          { ...call, seq: 4 },
          prompt(5),
        ],
        page,
      )[0].seq,
      5,
    );
    const turnId = "copilot-interaction:a";
    const after = transcriptWindow(
      [
        { ...prompt(1), turnId },
        { type: "turn_status", ts, seq: 2, status: "idle", sessionEnded: true },
        { ...prompt(3), turnId },
      ],
      { turnLimit: 1 },
    );
    assert.deepEqual(
      after.map((e) => e.seq),
      [3],
    );
  });

  test("Codex trusts native duration, ignores ambiguous inherited ends and keeps old failures separate", () => {
    const c = new CodexRolloutNormalizer("thread", ts);
    const feed = (type: string, turn_id?: string, extra = {}) =>
      c.feedLine(
        JSON.stringify({
          type: "event_msg",
          payload: { type, turn_id, ...extra },
        }),
      )[0];
    feed("task_started", "a");
    feed("task_started", "b");
    const ambiguous = feed("task_complete", undefined, { error: "late" });
    assert.ok(
      ambiguous.type === "turn_status" &&
        !ambiguous.turnId &&
        !ambiguous.completion,
    );
    const stopped = feed("turn_aborted", "a");
    assert.ok(stopped.type === "turn_status");
    assert.deepEqual(stopped.completion, { outcome: "interrupted" });
    const end = feed("task_complete", "b", { duration_ms: 62000 });
    assert.ok(end.type === "turn_status");
    assert.deepEqual(end.completion, {
      outcome: "completed",
      durationMs: 62000,
    });
  });
  test("Claude result and matching disk block join in either order, without a duration record", () => {
    for (const diskFirst of [true, false]) {
      const { events, outcomes, journal } = capture();
      const c = new ClaudeTranscriptNormalizer("s", ts);
      journal.begin(events, "hi");
      journal.message("answer");
      const poll = () => journal.reconcile("claude", events, false);
      const disk = () => {
        for (const record of [
          { type: "user", uuid: "u", message: { role: "user", content: "hi" } },
          {
            type: "assistant",
            uuid: "answer",
            message: {
              role: "assistant",
              stop_reason: "end_turn",
              content: [
                { type: "text", text: "a" },
                { type: "text", text: "b" },
              ],
            },
          },
        ]) {
          events.push(...c.feedLine(JSON.stringify(record)));
        }
        poll();
      };
      const result = () => {
        journal.finish("completed");
        poll();
      };
      if (diskFirst) {
        disk();
      } else {
        result();
      }
      assert.equal(outcomes.length, 0);
      if (diskFirst) {
        result();
      } else {
        disk();
      }
      poll();
      assert.equal(outcomes.length, 1);
      assert.deepEqual(outcomes[0].content, { id: "answer_x1", seq: 3 });
      const [stop] = c.feedLine(
        JSON.stringify({
          type: "user",
          message: { role: "user", content: "[Request interrupted by user]" },
        }),
      );
      assert.ok(
        stop.type === "turn_status" &&
          stop.completion?.outcome === "interrupted",
      );
    }
  });
  test("Agy uses the matching last planner step, rejects synthetic idle and background handoff as an edit", () => {
    const { events, outcomes, journal } = capture();
    const state: Parameters<typeof normalizeAgyTranscriptLine>[1] = {
      seq: 0,
      pendingToolCallIds: [],
    };
    const feed = (type: string, step_index: number, extra = {}) => {
      events.push(
        ...normalizeAgyTranscriptLine(
          JSON.stringify({ type, step_index, status: "DONE", ...extra }),
          state,
        ),
      );
      journal.reconcile("antigravity", events, false, state.finalStep);
    };
    journal.begin(events, "hi");
    feed("USER_INPUT", 0, { content: "hi" });
    feed("PLANNER_RESPONSE", 1, { tool_calls: [{ name: "run_command" }] });
    feed("GENERIC", 2, { status: "RUNNING" });
    assert.ok(events[2].type === "tool_result" && events[2].backgrounded);
    journal.message("step-13");
    journal.finish("completed");
    feed("PLANNER_RESPONSE", 11, { content: "partial" });
    assert.equal(outcomes.length, 0);
    feed("PLANNER_RESPONSE", 13, { content: "done" });
    assert.equal(outcomes[0].content?.id, "agy-assistant-13");
  });
  test("Agy cancellation can retain a tool-bearing planner message without accepting it as final", () => {
    const { events, outcomes, journal } = capture();
    const state: Parameters<typeof normalizeAgyTranscriptLine>[1] = {
      seq: 0,
      pendingToolCallIds: [],
    };
    journal.begin(events, "hi");
    for (const line of [
      { type: "USER_INPUT", content: "hi" },
      {
        type: "PLANNER_RESPONSE",
        step_index: 7,
        content: "partial",
        tool_calls: [{ name: "read_file" }],
      },
      { type: "GENERIC", step_index: 8, status: "DONE", content: "ok" },
    ]) {
      events.push(...normalizeAgyTranscriptLine(JSON.stringify(line), state));
    }
    journal.message("step-7");
    journal.finish("interrupted");
    journal.reconcile(
      "antigravity",
      events,
      false,
      state.finalStep,
      state.contentStep,
    );
    assert.equal(outcomes[0].phase, "confirmed");
    assert.equal(outcomes[0].content?.id, "agy-assistant-7");
    assert.equal(state.finalStep, undefined);
  });
  test("Agy drains a named call from before the prompt without consuming a newer call", () => {
    for (const late of [false, true]) {
      const state = { seq: 0, pendingToolCallIds: [] };
      let step = 0;
      const feed = (type: string, extra = {}) =>
        normalizeAgyTranscriptLine(
          JSON.stringify({
            type,
            step_index: ++step,
            status: "DONE",
            ...extra,
          }),
          state,
        )[0];
      const call = (id: string) =>
        feed("PLANNER_RESPONSE", { tool_calls: [{ name: "read_file", id }] });
      feed("USER_INPUT", { content: "A" });
      const old = call("old");
      feed("USER_INPUT", { content: "B" });
      const newer = late ? call("new") : undefined;
      const result = feed("GENERIC", { tool_call_id: "old" });
      assert.ok(old.type === "tool_call" && result.type === "tool_result");
      assert.equal(result.callId, old.callId);
      if (newer) {
        const next = feed("GENERIC", { tool_call_id: "new" });
        assert.ok(newer.type === "tool_call" && next.type === "tool_result");
        assert.equal(next.callId, newer.callId);
      }
      const fresh = call("fresh");
      const anonymous = feed("GENERIC");
      assert.ok(fresh.type === "tool_call" && anonymous.type === "tool_result");
      assert.equal(anonymous.callId, fresh.callId);
    }
  });

  test("Agy leaves a reused native ID unassigned across a prompt", () => {
    const state = { seq: 0, pendingToolCallIds: [] };
    let step = 0;
    const feed = (type: string, extra = {}) =>
      normalizeAgyTranscriptLine(
        JSON.stringify({ type, step_index: ++step, status: "DONE", ...extra }),
        state,
      )[0];
    for (const content of ["A", "B"]) {
      feed("USER_INPUT", { content });
      feed("PLANNER_RESPONSE", {
        tool_calls: [{ name: "read_file", id: "duplicate" }],
      });
    }
    const result = feed("GENERIC", { tool_call_id: "duplicate" });
    assert.ok(
      result.type === "tool_result" && result.callId.startsWith("agy-result-"),
    );
  });

  test("Agy preserves explicit IDs across planner continuations while anonymous matches are unsafe", () => {
    const state = { seq: 0, pendingToolCallIds: [] };
    let step = 0;
    const feed = (type: string, extra = {}) =>
      normalizeAgyTranscriptLine(
        JSON.stringify({ type, status: "DONE", step_index: ++step, ...extra }),
        state,
      )[0];
    const call = (id: string) =>
      feed("PLANNER_RESPONSE", { tool_calls: [{ name: "read_file", id }] });
    feed("USER_INPUT", { content: "A" });
    call("past");
    feed("USER_INPUT", { content: "B" });
    const x = call("X"),
      y = call("Y");
    feed("PLANNER_RESPONSE", { content: "continuing" });
    const anonymous = feed("GENERIC");
    assert.ok(
      anonymous.type === "tool_result" &&
        anonymous.callId.startsWith("agy-batch-"),
    );
    for (const [id, original] of [
      ["Y", y],
      ["X", x],
    ] as const) {
      const match = feed("GENERIC", { tool_call_id: id });
      assert.ok(original.type === "tool_call" && match.type === "tool_result");
      assert.equal(match.callId, original.callId);
    }
  });

  test("Agy shows an unowned error without failing the newer request", () => {
    for (const overlap of [true, false]) {
      const state = { seq: 0, pendingToolCallIds: [] };
      const feed = (type: string, extra = {}) =>
        normalizeAgyTranscriptLine(
          JSON.stringify({ type, ...extra }),
          state,
        )[0];
      feed("USER_INPUT", { content: "A" });
      feed("PLANNER_RESPONSE", { tool_calls: [{ name: "read_file" }] });
      if (overlap) {
        feed("USER_INPUT", { content: "B" });
      }
      const error = feed("ERROR_MESSAGE", { error: "read failed" });
      assert.ok(error.type === "turn_status");
      assert.equal(error.error, "read failed");
      assert.equal(error.completion?.outcome, overlap ? undefined : "failed");
    }
  });

  test("Agy does not assign a late result across a prompt or error", () => {
    const state = { seq: 0, pendingToolCallIds: [] };
    const feed = (type: string, extra = {}) =>
      normalizeAgyTranscriptLine(
        JSON.stringify({ type, status: "DONE", ...extra }),
        state,
      )[0];
    const call = () =>
      feed("PLANNER_RESPONSE", { tool_calls: [{ name: "read_file" }] });
    feed("USER_INPUT", { content: "a" });
    call();
    feed("ERROR_MESSAGE", { error: "failed" });
    feed("USER_INPUT", { content: "b" });
    const b = call();
    const late = feed("GENERIC");
    assert.ok(b.type === "tool_call" && late.type === "tool_result");
    assert.notEqual(b.callId, late.callId);
    feed("GENERIC");
    const c = call(),
      ok = feed("GENERIC");
    assert.ok(c.type === "tool_call" && ok.type === "tool_result");
    assert.equal(ok.callId, c.callId);
    assert.equal(ok.backgrounded, false);
  });
  test("Agy keeps native candidates after anonymous outputs and recovers an already drained prefix", () => {
    for (const early of [true, false]) {
      const state: Parameters<typeof normalizeAgyTranscriptLine>[1] = {
        seq: 0,
        pendingToolCallIds: [],
      };
      let step = 0;
      const feed = (type: string, extra = {}) =>
        normalizeAgyTranscriptLine(
          JSON.stringify({
            type,
            step_index: ++step,
            status: "DONE",
            ...extra,
          }),
          state,
        );
      feed("USER_INPUT", { content: "a" });
      feed("PLANNER_RESPONSE", {
        tool_calls: [{ name: "read_file", id: "past" }],
      });
      feed("USER_INPUT", { content: "b" });
      if (early) {
        feed("GENERIC");
      }
      const [x] = feed("PLANNER_RESPONSE", {
        tool_calls: [
          { name: "read_file", id: "X" },
          { name: "read_file", id: "Y" },
        ],
      });
      if (!early) {
        feed("GENERIC");
        feed("GENERIC");
      }
      const [match] = feed("GENERIC", early ? {} : { tool_call_id: "X" });
      assert.ok(
        match.type === "tool_result" &&
          x.type === "tool_call" &&
          match.callId === x.callId,
      );
    }
  });
  test("Agy retires cancelled candidates and preserves native identity in later batches", () => {
    const state: Parameters<typeof normalizeAgyTranscriptLine>[1] = {
      seq: 0,
      pendingToolCallIds: [],
    };
    let step = 0;
    const feed = (type: string, extra = {}) =>
      normalizeAgyTranscriptLine(
        JSON.stringify({ type, step_index: ++step, status: "DONE", ...extra }),
        state,
      )[0];
    const call = () =>
      feed("PLANNER_RESPONSE", {
        tool_calls: [{ name: "read_file", id: "id" + step }],
      });
    feed("USER_INPUT", { content: "a" });
    call();
    feed("USER_INPUT", { content: "b" });
    call();
    feed("GENERIC");
    call();
    const unknown = feed("GENERIC");
    assert.ok(
      unknown.type === "tool_result" && unknown.callId.startsWith("agy-batch-"),
    );
    const id = "id" + step;
    const known = call();
    const matched = feed("GENERIC", { tool_call_id: id });
    assert.ok(
      known.type === "tool_call" &&
        matched.type === "tool_result" &&
        matched.callId === known.callId,
    );
  });
  test("Copilot binds steps to interactions, preserves the cursor on abort and restores its owner from a page", () => {
    const { events, outcomes, journal } = capture();
    const s = {
      seq: 0,
      turnRunning: false,
      sawError: false,
      pendingPermissionIds: new Set<string>(),
    };
    const feed = (type: string, data = {}) =>
      events.push(
        ...normalizeCopilotEventLine(
          JSON.stringify({ type, timestamp: ts, data }),
          s,
          journal,
        ),
      );
    for (const interactionId of ["one", "two", "three"]) {
      journal.begin(events, interactionId);
      feed("user.message", {
        messageId: interactionId,
        interactionId,
        content: interactionId,
        turnId: "0",
      });
      for (const turnId of ["0", "1"]) {
        feed("assistant.turn_start", { turnId, interactionId });
        feed("assistant.message", {
          turnId,
          interactionId,
          messageId: "msg-" + turnId,
          content: "text",
          toolRequests: turnId === "0" ? [{}] : [],
        });
        feed("assistant.turn_end", { turnId });
      }
      if (interactionId === "two") {
        feed("abort");
      } else {
        journal.message("msg-1");
        journal.finish("completed");
        journal.reconcile("copilot", events, false);
      }
    }
    assert.deepEqual(
      outcomes.map((o) => o.completion.outcome),
      ["completed", "interrupted", "completed"],
    );
    assert.equal(
      journal
        .snapshot(1, 7)
        .filter((o) => o.completion.outcome === "interrupted").length,
      0,
    );
    assert.deepEqual(
      events.map((e) => e.seq),
      Array.from({ length: 21 }, (_, i) => i + 1),
    );
    assert.equal(transcriptWindow(events, { turnLimit: 1 }).length, 7);
    assert.deepEqual(
      events.filter((e) => e.type === "user_message").map((e) => e.turnId),
      [
        "copilot-interaction:one",
        "copilot-interaction:two",
        "copilot-interaction:three",
      ],
    );
  });
  test("only an explicit Copilot abort can correct an already reconciled success", () => {
    for (const explicit of [false, true]) {
      const { journal, events } = capture();
      const state = {
        seq: 0,
        turnRunning: false,
        sawError: false,
        pendingPermissionIds: new Set<string>(),
      };
      const feed = (type: string, data: object) =>
        events.push(
          ...normalizeCopilotEventLine(
            JSON.stringify({ type, data, timestamp: ts }),
            state,
            journal,
          ),
        );
      const request = { interactionId: "a" };
      journal.begin(events, "A");
      feed("user.message", { ...request, content: "A" });
      feed("assistant.turn_start", { ...request, turnId: 0 });
      feed("assistant.message", {
        ...request,
        messageId: "reply",
        content: "answer",
      });
      feed("assistant.turn_end", { ...request, turnId: 0 });
      journal.message("reply");
      journal.finish("completed");
      journal.reconcile("copilot", events, false);
      assert.equal(journal.snapshot()[0]?.completion.outcome, "completed");
      feed("abort", explicit ? request : {});
      journal.reconcile("copilot", events, false);
      assert.equal(
        journal.snapshot()[0]?.completion.outcome,
        explicit ? "interrupted" : "completed",
      );
    }
  });

  test("Copilot early cancel before B's prompt cannot interrupt the already answered A", () => {
    for (const managed of [true, false]) {
      const { journal, events, outcomes } = capture();
      const state = {
        seq: 0,
        turnRunning: false,
        sawError: false,
        pendingPermissionIds: new Set<string>(),
      };
      const feed = (type: string, data = {}) =>
        events.push(
          ...normalizeCopilotEventLine(
            JSON.stringify({ type, data }),
            state,
            journal,
          ),
        );
      if (managed) {
        journal.begin(events, "A");
      }
      feed("user.message", {
        interactionId: "a",
        content: "A",
        delivery: "idle",
      });
      feed("assistant.turn_start", { turnId: "0", interactionId: "a" });
      feed("assistant.message", {
        messageId: "reply",
        interactionId: "a",
        content: "answer",
      });
      feed("assistant.turn_end", { turnId: "0" });
      if (managed) {
        journal.message("reply");
        journal.finish("completed");
        journal.reconcile("copilot", events, false);
        journal.begin(events, "B");
      } else {
        feed("session.fusion_completed");
        feed("session.usage_checkpoint");
      }
      feed("abort", { reason: "user_abort" });
      assert.deepEqual(
        outcomes.map((o) => o.completion.outcome),
        managed ? ["completed"] : [],
      );
    }
  });
  test("ending Copilot request A keeps B's active step, approvals and question", () => {
    for (const terminal of ["abort", "session.error"]) {
      const state: Parameters<typeof normalizeCopilotEventLine>[1] = {
        seq: 0,
        turnRunning: false,
        sawError: false,
        pendingPermissionIds: new Set(),
      };
      const feed = (type: string, data = {}) =>
        normalizeCopilotEventLine(JSON.stringify({ type, data }), state)[0];
      for (const interactionId of ["a", "b"]) {
        feed("user.message", {
          content: interactionId,
          interactionId,
          delivery: interactionId === "b" ? "queued" : "idle",
        });
        feed("assistant.turn_start", { turnId: 0, interactionId });
        feed("permission.requested", {
          interactionId,
          requestId: interactionId,
          permissionRequest: { kind: "read" },
        });
      }
      feed("permission.requested", { interactionId: "b", requestId: "plain" });
      feed("tool.execution_start", {
        interactionId: "b",
        toolCallId: "question",
        toolName: "ask_user",
        arguments: { question: "Which?" },
      });
      feed(terminal, { interactionId: "a", message: "failed" });
      assert.deepEqual([...state.pendingPermissionIds], ["b", "plain"]);
      assert.equal(state.questionId, "question");
      assert.equal(state.turnRunning, true);
      assert.equal(state.sawError, false);
      assert.equal(
        feed("permission.completed", { requestId: "b" }).turnId,
        "copilot-interaction:b",
      );
      feed("permission.completed", { requestId: "plain" });
      feed("tool.execution_complete", { toolCallId: "question" });
      assert.equal(state.turnRunning, true);
      feed("assistant.turn_end", { turnId: 0, interactionId: "b" });
      assert.equal(state.turnRunning, false);
      feed("assistant.turn_start", { turnId: 1, interactionId: "b" });
      feed("permission.requested", { interactionId: "b", requestId: "last" });
      feed("abort", { interactionId: "b" });
      assert.equal(state.pendingPermissionIds.size, 0);
      assert.equal(state.turnRunning, false);
    }
  });

  test("Copilot shutdown forgets unfinished steps and calls but keeps prior outcomes", () => {
    const { journal } = capture();
    const state = {
      seq: 0,
      turnRunning: false,
      sawError: false,
      pendingPermissionIds: new Set<string>(),
    };
    const feed = (type: string, data = {}) =>
      normalizeCopilotEventLine(
        JSON.stringify({ type, data }),
        state,
        journal,
      )[0];
    feed("user.message", { interactionId: "first", content: "first" });
    feed("abort", { interactionId: "first" });
    feed("user.message", { interactionId: "a", content: "A" });
    feed("assistant.turn_start", { turnId: 0, interactionId: "a" });
    feed("tool.execution_start", { toolCallId: "old", toolName: "view" });
    const shutdown = feed("session.shutdown");
    assert.equal(state.turnRunning, false);
    feed("session.resume");
    feed("user.message", { interactionId: "b", content: "B" });
    assert.equal(
      feed("tool.execution_complete", { toolCallId: "old" }).turnId,
      undefined,
    );
    const b = "copilot-interaction:b";
    assert.equal(feed("assistant.turn_start", { turnId: 0 }).turnId, b);
    assert.equal(
      feed("assistant.message", { turnId: 0, content: "done" }).turnId,
      b,
    );
    assert.equal(feed("assistant.turn_end", { turnId: 0 }).turnId, b);
    assert.equal(state.turnRunning, false);
    assert.deepEqual(
      journal.snapshot().map((o) => o.completion.outcome),
      ["interrupted"],
    );
    const marker = UnifiedEventSchema.parse(shutdown);
    assert.ok(marker.type === "turn_status" && marker.sessionEnded);
  });
  test("Copilot accounting and queued prompts retain an ended tool-only request", () => {
    const state = {
      seq: 0,
      turnRunning: false,
      sawError: false,
      pendingPermissionIds: new Set<string>(),
    };
    const feed = (type: string, data = {}) =>
      normalizeCopilotEventLine(JSON.stringify({ type, data }), state)[0];
    feed("user.message", { interactionId: "a", content: "A" });
    feed("assistant.turn_start", { turnId: 0 });
    feed("tool.execution_start", { toolCallId: "c", toolName: "view" });
    feed("tool.execution_complete", { toolCallId: "c" });
    feed("assistant.turn_end", { turnId: 0 });
    feed("session.usage_checkpoint");
    assert.equal(
      feed("assistant.turn_start", { turnId: 1 }).turnId,
      "copilot-interaction:a",
    );
    feed("assistant.turn_end", { turnId: 1 });
    feed("user.message", {
      interactionId: "b",
      content: "B",
      delivery: "queued",
    });
    assert.equal(feed("assistant.turn_start", { turnId: 0 }).turnId, undefined);
  });
  test("a tool-only Copilot turn leaves no working cue and permits the next bare start", () => {
    const state = {
      seq: 0,
      turnRunning: false,
      sawError: false,
      pendingPermissionIds: new Set<string>(),
    };
    const feed = (type: string, data = {}) =>
      normalizeCopilotEventLine(JSON.stringify({ type, data }), state);
    feed("user.message", {
      interactionId: "a",
      content: "A",
      delivery: "idle",
    });
    feed("assistant.turn_start", { turnId: 0, interactionId: "a" });
    feed("tool.execution_start", { toolCallId: "c", toolName: "view" });
    feed("tool.execution_complete", {
      toolCallId: "c",
      result: { content: "ok" },
    });
    feed("assistant.turn_end", { turnId: 0 });
    assert.equal(state.turnRunning, false);
    feed("user.message", {
      interactionId: "b",
      content: "B",
      delivery: "idle",
    });
    assert.equal(
      feed("assistant.turn_start", { turnId: 0 })[0].turnId,
      "copilot-interaction:b",
    );
    feed("assistant.message", { turnId: 0, messageId: "b", content: "done" });
    feed("assistant.turn_end", { turnId: 0 });
    assert.equal(state.turnRunning, false);
  });
  test("Copilot tracks tools after a step end with or without native interaction IDs", () => {
    for (const interactionId of ["a", undefined]) {
      const state = {
        seq: 0,
        turnRunning: false,
        sawError: false,
        pendingPermissionIds: new Set<string>(),
      };
      const feed = (type: string, data = {}) =>
        normalizeCopilotEventLine(JSON.stringify({ type, data }), state);
      feed("user.message", { interactionId, content: "A" });
      feed("assistant.turn_start", { turnId: 0, interactionId });
      for (const toolCallId of ["a", "b"]) {
        feed("tool.execution_start", { toolCallId, toolName: "view" });
      }
      feed("assistant.turn_end", { turnId: 0 });
      assert.equal(state.turnRunning, true);
      feed("tool.execution_complete", { toolCallId: "a" });
      assert.equal(state.turnRunning, true);
      feed("tool.execution_complete", { toolCallId: "b" });
      assert.equal(state.turnRunning, false);
    }
  });
  test("Copilot step ends cannot settle open permissions or merge concurrent step zero", () => {
    const state = {
      seq: 0,
      turnRunning: false,
      sawError: false,
      pendingPermissionIds: new Set<string>(),
    };
    const feed = (type: string, data = {}) =>
      normalizeCopilotEventLine(JSON.stringify({ type, data }), state)[0];
    feed("user.message", {
      interactionId: "a",
      content: "A",
      delivery: "idle",
    });
    feed("assistant.turn_start", { turnId: 0, interactionId: "a" });
    feed("permission.requested", {
      requestId: "p",
      permissionRequest: { kind: "read" },
    });
    feed("assistant.turn_end", { turnId: 0 });
    assert.ok(state.pendingPermissionIds.has("p"));
    assert.ok(state.turnRunning);
    assert.equal(
      feed("permission.completed", {
        requestId: "p",
        result: { kind: "approved" },
      }).turnId,
      "copilot-interaction:a",
    );
    assert.equal(state.turnRunning, false);
    feed("assistant.turn_start", { turnId: 0 });
    feed("user.message", {
      interactionId: "b",
      content: "B",
      delivery: "queued",
    });
    feed("assistant.turn_start", { turnId: 0, interactionId: "b" });
    assert.equal(feed("assistant.turn_end", { turnId: 0 }).turnId, undefined);
  });
  test("failure notice waits for its partial reply and a complete line", () => {
    const { events, outcomes, journal } = capture();
    journal.begin(events, "hi");
    events.push({ type: "user_message", id: "u", seq: 1, text: "hi", ts });
    journal.message("msg");
    journal.finish("failed", "problem");
    journal.reconcile("claude", events, true);
    assert.equal(outcomes[0].phase, "reconciling");
    events.push({
      type: "assistant_text",
      id: "msg_x0",
      seq: 2,
      text: "partial",
      ts,
    });
    journal.reconcile("claude", events, false);
    assert.equal(outcomes.at(-1)?.phase, "confirmed");
    assert.equal(journal.snapshot().length, 1);
  });
  test("an anonymous reply chunk prevents confirmation before its recorded text arrives", () => {
    for (const outcome of ["failed", "interrupted"] as const) {
      const { journal, events, outcomes } = capture();
      journal.begin(events, "A");
      journal.message(undefined);
      journal.finish(outcome);
      events.push({
        type: "user_message",
        seq: 1,
        ts,
        id: "u",
        text: "A",
        turnId: "copilot-interaction:a",
      });
      journal.reconcile("copilot", events, false);
      assert.equal(outcomes[0].phase, "reconciling");
    }
  });

  test("a partial baseline only suppresses the affected dispatch after its opener is accounted for", () => {
    const { journal, events, outcomes } = capture();
    for (const text of ["A", "B"]) {
      journal.begin(events, text, { verified: true, partial: text === "A" });
      events.push(
        {
          type: "user_message",
          seq: events.length + 1,
          ts,
          id: "user-" + text,
          text,
        },
        {
          type: "assistant_text",
          seq: events.length + 2,
          ts,
          id: text + "_x0",
          phase: "final",
          text: "answer",
        },
      );
      journal.message(text);
      journal.finish("completed");
      journal.reconcile("claude", events, false);
    }
    assert.deepEqual(
      outcomes.map((o) => o.opener.id),
      ["user-B"],
    );
  });

  test("only an independently matched reply ends ambiguity after an unverified or partial read", () => {
    for (const baseline of [
      { verified: false },
      { verified: true, partial: true },
    ]) {
      const { events, outcomes, journal } = capture();
      const prompt = (id: string) =>
        events.push({
          type: "user_message",
          id,
          text: "same",
          ts,
          seq: events.length + 1,
        });
      journal.begin(events, "same", baseline);
      journal.finish("failed", "old failure");
      prompt("unread");
      journal.reconcile("claude", events, false);
      for (const id of ["late", "retry"]) {
        journal.begin(events, "same");
        prompt(id);
        journal.finish("interrupted");
        journal.reconcile("claude", events, false);
      }
      assert.deepEqual(outcomes, []);

      journal.begin(events, "same");
      prompt("verified");
      journal.message("reply");
      journal.finish("completed");
      journal.message("late-chunk");
      journal.finish("failed");
      events.push({
        type: "assistant_text",
        seq: events.length + 1,
        ts,
        id: "reply_x0",
        phase: "final",
        text: "answer",
      });
      journal.reconcile("claude", events, false);
      journal.reconcile("claude", events, false);
      assert.deepEqual(outcomes, []);

      journal.begin(events, "same");
      prompt("next");
      journal.finish("interrupted");
      journal.reconcile("claude", events, false);
      assert.deepEqual(
        journal.snapshot().map((o) => o.opener.id),
        ["next"],
      );
    }
  });

  test("a late opener cannot absorb a later identical cancellation", () => {
    const { events, outcomes, journal } = capture();
    journal.begin(events, "hi");
    journal.begin(events, "hi");
    events.push({ type: "user_message", id: "a", seq: 1, text: "hi", ts });
    journal.finish("interrupted");
    journal.reconcile("claude", events, false);
    assert.equal(outcomes.length, 0);
    journal.begin(events, "hi");
    events.push({ type: "user_message", seq: 2, ts, id: "b", text: "hi" });
    journal.finish("interrupted");
    journal.reconcile("claude", events, false);
    assert.equal(outcomes.length, 0);
  });
  test("a verified reply after a missing opener recovers only the next dispatch", () => {
    const { journal, events, outcomes } = capture();
    journal.begin(events, "missing");
    journal.finish("failed");
    journal.begin(events, "B");
    events.push(
      { type: "user_message", seq: 1, ts, id: "b", text: "B" },
      {
        type: "assistant_text",
        ts,
        seq: 2,
        id: "reply_x0",
        phase: "final",
        text: "answer",
      },
    );
    journal.message("reply");
    journal.finish("completed");
    journal.reconcile("claude", events, false);
    journal.reconcile("claude", events, false);
    assert.equal(outcomes.length, 0);
    journal.begin(events, "C");
    events.push({ type: "user_message", seq: 3, ts, id: "c", text: "C" });
    journal.finish("interrupted");
    journal.reconcile("claude", events, false);
    assert.deepEqual(
      outcomes.map((o) => o.opener.id),
      ["c"],
    );
  });
  test("unrelated openers cannot clear ambiguity but separate late openers allow later turns", () => {
    const { journal, events, outcomes } = capture();
    const prompt = (text: string) =>
      events.push({
        type: "user_message",
        seq: events.length + 1,
        id: "u" + events.length,
        text,
        ts,
      });
    journal.begin(events, "A");
    prompt("external");
    journal.begin(events, "B");
    prompt("B");
    journal.finish("interrupted");
    journal.reconcile("claude", events, false);
    assert.equal(outcomes.length, 0);
    prompt("A");
    journal.begin(events, "C");
    prompt("C");
    journal.finish("interrupted");
    journal.reconcile("claude", events, false);
    assert.deepEqual(
      outcomes.map((o) => o.opener.seq),
      [4],
    );
  });
  test("peer schemas keep false, reject unanchored success and discard invalid duration only", () => {
    const tool = UnifiedEventSchema.parse({
      type: "tool_result",
      callId: "c",
      output: "ok",
      backgrounded: false,
      seq: 1,
      ts,
    });
    assert.ok(tool.type === "tool_result" && tool.backgrounded === false);
    const value = {
      generation: "g",
      opener: { id: "a", seq: 1 },
      phase: "confirmed",
      completion: { outcome: "completed", durationMs: -42 },
    };
    assert.ok(!TurnOutcomeSchema.safeParse(value).success);
    const parsed = TurnOutcomeSchema.parse({
      ...value,
      content: { id: "x", seq: 2 },
    });
    assert.equal(parsed.completion.durationMs, undefined);
  });
});
