import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { UnifiedEvent } from "../types";
import { __setMermaidRendererForTests } from "../utils/mermaidLoader";
import {
  type TranscriptBlock,
  TranscriptBlockView,
  buildTranscriptBlocks,
} from "./TranscriptItem";

const originalClipboardDesc = Object.getOwnPropertyDescriptor(
  navigator,
  "clipboard",
);
const originalExecCommandDesc = Object.getOwnPropertyDescriptor(
  document,
  "execCommand",
);

function restoreProperty(
  target: object,
  key: PropertyKey,
  original: PropertyDescriptor | undefined,
) {
  if (original) {
    Object.defineProperty(target, key, original);
  } else {
    delete (target as Record<PropertyKey, unknown>)[key];
  }
}

afterEach(() => {
  cleanup();
  __setMermaidRendererForTests(null);
  vi.restoreAllMocks();
  vi.useRealTimers();
  restoreProperty(navigator, "clipboard", originalClipboardDesc);
  restoreProperty(document, "execCommand", originalExecCommandDesc);
});

function localIso(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second = 0,
  ms = 0,
): string {
  return new Date(year, month - 1, day, hour, minute, second, ms).toISOString();
}

function userBlocks(blocks: TranscriptBlock[]) {
  return blocks.filter(
    (b): b is Extract<TranscriptBlock, { kind: "user_message" }> =>
      b.kind === "user_message",
  );
}

describe("buildTranscriptBlocks", () => {
  it("omits Codex browser completion metadata from replies and work logs only", () => {
    const marker = '::browser-complete{title="Checked the preview"}';
    const ts = localIso(2026, 12, 18, 4, 10);
    const events: UnifiedEvent[] = [
      { seq: 1, ts, id: "user", type: "user_message", text: marker },
      {
        seq: 2,
        ts,
        id: "meta",
        type: "assistant_text",
        phase: "commentary",
        text: marker,
      },
      {
        seq: 3,
        ts,
        id: "reply",
        type: "assistant_text",
        phase: "final",
        text: marker + "\r\n\r\nAll done.",
      },
    ];
    expect(buildTranscriptBlocks(events, false, "codex")).toMatchObject([
      { kind: "user_message", text: marker },
      { kind: "assistant_final", text: "All done." },
    ]);
    expect(buildTranscriptBlocks(events, false, "claude").at(-1)).toMatchObject(
      { text: marker + "\r\n\r\nAll done." },
    );
    for (const example of ["~~~text\n" + marker + "\n~~~", "    " + marker]) {
      expect(
        buildTranscriptBlocks(
          [{ seq: 1, ts, id: "code", type: "assistant_text", text: example }],
          false,
          "codex",
        )[0],
      ).toMatchObject({ text: example });
    }
  });

  it("shows a time divider on the first user message even after leading non-user events", () => {
    const events: UnifiedEvent[] = [
      {
        seq: 1,
        ts: localIso(2026, 12, 10, 9, 0),
        type: "turn_status",
        status: "running",
      },
      {
        seq: 2,
        ts: localIso(2026, 12, 10, 9, 1),
        type: "assistant_thinking",
        id: "t1",
        text: "boot",
      },
      {
        seq: 3,
        ts: localIso(2026, 12, 10, 9, 2),
        type: "user_message",
        id: "u1",
        text: "Hello",
      },
    ];

    const users = userBlocks(buildTranscriptBlocks(events));
    expect(users).toHaveLength(1);
    expect(users[0].showTimeDivider).toBe(true);
  });

  it("applies strict > 1 hour boundary for time dividers", () => {
    const events: UnifiedEvent[] = [
      {
        seq: 1,
        ts: localIso(2026, 12, 10, 9, 0),
        type: "user_message",
        id: "u1",
        text: "First",
      },
      {
        seq: 2,
        ts: localIso(2026, 12, 10, 9, 5),
        type: "assistant_text",
        id: "a1",
        text: "Reply 1",
      },
      {
        seq: 3,
        ts: localIso(2026, 12, 10, 10, 5), // exactly 1 hour after Reply 1
        type: "user_message",
        id: "u2",
        text: "Exact 1h",
      },
      {
        seq: 4,
        ts: localIso(2026, 12, 10, 10, 6),
        type: "assistant_text",
        id: "a2",
        text: "Reply 2",
      },
      {
        seq: 5,
        ts: localIso(2026, 12, 10, 11, 6, 0, 1), // 1h + 1ms after Reply 2
        type: "user_message",
        id: "u3",
        text: "Over 1h",
      },
    ];

    const users = userBlocks(buildTranscriptBlocks(events));
    expect(users.map((u) => u.showTimeDivider)).toEqual([true, false, true]);
  });

  it("shows a divider when crossing local midnight even within 1 hour", () => {
    const events: UnifiedEvent[] = [
      {
        seq: 1,
        ts: localIso(2026, 12, 10, 23, 50),
        type: "user_message",
        id: "u1",
        text: "Late night",
      },
      {
        seq: 2,
        ts: localIso(2026, 12, 10, 23, 55),
        type: "assistant_text",
        id: "a1",
        text: "Good night",
      },
      {
        seq: 3,
        ts: localIso(2026, 12, 11, 0, 5),
        type: "user_message",
        id: "u2",
        text: "Next day",
      },
    ];

    const users = userBlocks(buildTranscriptBlocks(events));
    expect(users.map((u) => u.showTimeDivider)).toEqual([true, true]);
  });

  it("does not let Codex turn_status: running before a resumed user_message suppress overnight or >1h dividers", () => {
    const events: UnifiedEvent[] = [
      {
        seq: 1,
        ts: localIso(2026, 12, 10, 22, 0),
        turnId: "turn_1",
        type: "turn_status",
        status: "running",
      },
      {
        seq: 2,
        ts: localIso(2026, 12, 10, 22, 0),
        turnId: "turn_1",
        type: "user_message",
        id: "u1",
        text: "Turn 1",
      },
      {
        seq: 3,
        ts: localIso(2026, 12, 10, 22, 1),
        turnId: "turn_1",
        type: "assistant_text",
        id: "a1",
        text: "Done",
      },
      {
        seq: 4,
        ts: localIso(2026, 12, 10, 22, 1, 1),
        turnId: "turn_1",
        type: "turn_status",
        status: "idle",
      },
      {
        seq: 5,
        ts: localIso(2026, 12, 11, 8, 0),
        turnId: "turn_2",
        type: "turn_status",
        status: "running",
      },
      {
        seq: 6,
        ts: localIso(2026, 12, 11, 8, 0, 1),
        turnId: "turn_2",
        type: "user_message",
        id: "u2",
        text: "Morning resume",
      },
    ];

    const users = userBlocks(buildTranscriptBlocks(events));
    expect(users.map((u) => u.showTimeDivider)).toEqual([true, true]);
  });

  it("handles legacy Codex replay chronologically: skips same-turn same-ms tool calls, respects prior-turn activity", () => {
    // Case A: Tool call at 13:00 shares both timestamp and turnId with flushed u2.
    // Must compare against 09:05 (4h gap -> show divider), while a 12:30 tool call
    // from turn_1 would have suppressed the divider.
    const sameTurnReplay: UnifiedEvent[] = [
      {
        seq: 1,
        ts: localIso(2026, 12, 10, 13, 0),
        turnId: "turn_2",
        type: "tool_call",
        callId: "c1",
        name: "shell",
        kind: "command",
        status: "running",
      },
      {
        seq: 2,
        ts: localIso(2026, 12, 10, 13, 5),
        turnId: "turn_2",
        type: "tool_result",
        callId: "c1",
        output: "ok",
      },
      {
        seq: 3,
        ts: localIso(2026, 12, 10, 9, 0),
        turnId: "turn_1",
        type: "user_message",
        id: "u1",
        text: "Morning",
      },
      {
        seq: 4,
        ts: localIso(2026, 12, 10, 9, 5),
        turnId: "turn_1",
        type: "assistant_text",
        id: "a1",
        text: "Morning reply",
      },
      {
        seq: 5,
        ts: localIso(2026, 12, 10, 13, 0),
        turnId: "turn_2",
        type: "user_message",
        id: "u2",
        text: "Afternoon follow-up",
      },
    ];

    const sameTurnUsers = userBlocks(buildTranscriptBlocks(sameTurnReplay));
    expect(sameTurnUsers.map((u) => [u.id, u.showTimeDivider])).toEqual([
      ["u1", true],
      ["u2", true],
    ]);

    // Case B: Tool result at 12:30 belongs to turn_1 (earlier turn, within 30m of u2).
    // Even though in array order a1 (09:05) sits right before u2 (13:00), chronological
    // lookup finds turn_1's 12:30 tool_result and suppresses the divider.
    const recentPriorTurnTool: UnifiedEvent[] = [
      {
        seq: 1,
        ts: localIso(2026, 12, 10, 12, 30),
        turnId: "turn_1",
        type: "tool_result",
        callId: "c0",
        output: "finished late",
      },
      {
        seq: 2,
        ts: localIso(2026, 12, 10, 9, 0),
        turnId: "turn_1",
        type: "user_message",
        id: "u1",
        text: "Morning",
      },
      {
        seq: 3,
        ts: localIso(2026, 12, 10, 9, 5),
        turnId: "turn_1",
        type: "assistant_text",
        id: "a1",
        text: "Morning reply",
      },
      {
        seq: 4,
        ts: localIso(2026, 12, 10, 13, 0),
        turnId: "turn_2",
        type: "user_message",
        id: "u2",
        text: "Follow-up 30m after tool",
      },
    ];

    const recentUsers = userBlocks(buildTranscriptBlocks(recentPriorTurnTool));
    expect(recentUsers.map((u) => [u.id, u.showTimeDivider])).toEqual([
      ["u1", true],
      ["u2", false],
    ]);

    // Case C: Same-ms tool result belonging to a *different* turn (turn_1) counts as
    // prior activity and suppresses the divider.
    const diffTurnSameMs: UnifiedEvent[] = [
      {
        seq: 1,
        ts: localIso(2026, 12, 10, 13, 0),
        turnId: "turn_1",
        type: "tool_result",
        callId: "c0",
        output: "done at 13:00",
      },
      {
        seq: 2,
        ts: localIso(2026, 12, 10, 9, 0),
        turnId: "turn_1",
        type: "user_message",
        id: "u1",
        text: "Morning",
      },
      {
        seq: 3,
        ts: localIso(2026, 12, 10, 9, 5),
        turnId: "turn_1",
        type: "assistant_text",
        id: "a1",
        text: "Morning reply",
      },
      {
        seq: 4,
        ts: localIso(2026, 12, 10, 13, 0),
        turnId: "turn_2",
        type: "user_message",
        id: "u2",
        text: "Immediate follow-up",
      },
    ];

    const diffTurnUsers = userBlocks(buildTranscriptBlocks(diffTurnSameMs));
    expect(diffTurnUsers.map((u) => [u.id, u.showTimeDivider])).toEqual([
      ["u1", true],
      ["u2", false],
    ]);
  });

  it("handles invalid timestamps and backdated same-day user messages without spurious dividers", () => {
    const events: UnifiedEvent[] = [
      {
        seq: 1,
        ts: "not-a-timestamp",
        type: "user_message",
        id: "u-bad",
        text: "Corrupt ts",
      },
      {
        seq: 2,
        ts: localIso(2026, 12, 10, 10, 5),
        type: "user_message",
        id: "u1",
        text: "First valid",
      },
      {
        seq: 3,
        ts: localIso(2026, 12, 10, 10, 0),
        type: "user_message",
        id: "u2",
        text: "Backdated same day",
      },
    ];

    const users = userBlocks(buildTranscriptBlocks(events));
    expect(users.map((u) => [u.id, u.showTimeDivider])).toEqual([
      ["u-bad", false],
      ["u1", true],
      ["u2", false],
    ]);
  });

  it("promotes untagged pre-tool assistant_text into work_log and keeps trailing reply as assistant_final", () => {
    const events: UnifiedEvent[] = [
      {
        seq: 1,
        ts: localIso(2026, 12, 10, 10, 0),
        turnId: "t1",
        type: "user_message",
        id: "u1",
        text: "Check files",
      },
      {
        seq: 2,
        ts: localIso(2026, 12, 10, 10, 0, 1),
        turnId: "t1",
        type: "assistant_text",
        id: "a1",
        text: "Let me inspect the repo first.",
      },
      {
        seq: 3,
        ts: localIso(2026, 12, 10, 10, 0, 2),
        turnId: "t1",
        type: "tool_call",
        callId: "call-1",
        name: "read_file",
        kind: "file_read",
        summary: "Read README.md",
        status: "running",
      },
      {
        seq: 4,
        ts: localIso(2026, 12, 10, 10, 0, 3),
        turnId: "t1",
        type: "tool_result",
        callId: "call-1",
        output: "# Agent Maestro",
      },
      {
        seq: 5,
        ts: localIso(2026, 12, 10, 10, 0, 4),
        turnId: "t1",
        type: "assistant_text",
        id: "a2",
        text: "All looks good.",
      },
    ];

    const blocks = buildTranscriptBlocks(events);
    expect(blocks.map((b) => b.kind)).toEqual([
      "user_message",
      "work_log",
      "assistant_final",
    ]);
    const workLog = blocks[1];
    expect(workLog.kind).toBe("work_log");
    if (workLog.kind === "work_log") {
      expect(workLog.steps.map((s) => s.kind)).toEqual(["commentary", "tool"]);
      expect(workLog.steps[1].kind).toBe("tool");
      if (workLog.steps[1].kind === "tool") {
        expect(workLog.steps[1].status).toBe("done");
        expect(workLog.steps[1].output).toBe("# Agent Maestro");
      }
    }
  });
});

describe("TranscriptBlockView", () => {
  it("formats centered divider vs hover timestamp explicitly by slot and hides divider when showTimeDivider is false", () => {
    const now = new Date(2026, 11, 11, 15, 0);
    const todayTs = localIso(2026, 12, 11, 14, 5);
    const yesterdayTs = localIso(2026, 12, 10, 23, 15);

    const { container, rerender } = render(
      <TranscriptBlockView
        block={{
          kind: "user_message",
          seq: 1,
          ts: todayTs,
          id: "u1",
          text: "Today message",
          showTimeDivider: true,
        }}
        now={now}
      />,
    );

    // First <time> is the centered divider; second <time> is the hover action bar timestamp.
    const todayTimes = container.querySelectorAll("time");
    expect(todayTimes).toHaveLength(2);
    expect(todayTimes[0].textContent).toBe("14:05");
    expect(todayTimes[1].textContent).toBe("12/11/26 14:05");

    // When showTimeDivider is false, only the hover timestamp renders.
    rerender(
      <TranscriptBlockView
        block={{
          kind: "user_message",
          seq: 2,
          ts: todayTs,
          id: "u2",
          text: "No divider",
          showTimeDivider: false,
        }}
        now={now}
      />,
    );
    const noDividerTimes = container.querySelectorAll("time");
    expect(noDividerTimes).toHaveLength(1);
    expect(noDividerTimes[0].textContent).toBe("12/11/26 14:05");

    // Yesterday's divider includes the date prefix in both slots.
    rerender(
      <TranscriptBlockView
        block={{
          kind: "user_message",
          seq: 3,
          ts: yesterdayTs,
          id: "u3",
          text: "Yesterday message",
          showTimeDivider: true,
        }}
        now={now}
      />,
    );
    const yesterdayTimes = container.querySelectorAll("time");
    expect(yesterdayTimes).toHaveLength(2);
    expect(yesterdayTimes[0].textContent).toBe("12/10/26 23:15");
    expect(yesterdayTimes[1].textContent).toBe("12/10/26 23:15");
  });

  it("copies message text via navigator.clipboard, resets feedback after 1500ms, and extends timer on repeat click", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    render(
      <TranscriptBlockView
        block={{
          kind: "assistant_final",
          seq: 1,
          ts: localIso(2026, 12, 11, 9, 30),
          id: "a1",
          text: "Copy me",
        }}
      />,
    );

    const button = screen.getByRole("button", { name: "Copy message" });
    await act(async () => {
      fireEvent.click(button);
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(writeText).toHaveBeenCalledWith("Copy me");
    expect(button.getAttribute("title")).toBe("Copied");
    expect(screen.getByText("Copied to clipboard")).toBeTruthy();

    // Advance 1000ms (not yet expired) and click again — timer must restart for another 1500ms.
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(button.getAttribute("title")).toBe("Copied");

    await act(async () => {
      fireEvent.click(button);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(writeText).toHaveBeenCalledTimes(2);

    // Still "Copied" right up to 1499ms after the second click, then resets at 1500ms.
    act(() => {
      vi.advanceTimersByTime(1499);
    });
    expect(button.getAttribute("title")).toBe("Copied");

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(button.getAttribute("title")).toBe("Copy");
    expect(screen.queryByText("Copied to clipboard")).toBeNull();
  });

  it("falls back to execCommand on clipboard failure, selects text, restores focus, and removes temporary textarea", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    let copiedValue = "";
    let selectionRange: [number | null, number | null] = [null, null];
    const execCommand = vi.fn(() => {
      const temp = document.body.querySelector(":scope > textarea");
      if (temp instanceof HTMLTextAreaElement) {
        copiedValue = temp.value;
        selectionRange = [temp.selectionStart, temp.selectionEnd];
      }
      return true;
    });
    Object.defineProperty(document, "execCommand", {
      value: execCommand,
      configurable: true,
    });

    render(
      <TranscriptBlockView
        block={{
          kind: "user_message",
          seq: 1,
          ts: localIso(2026, 12, 11, 9, 30),
          id: "u1",
          text: "Fallback text",
          showTimeDivider: false,
        }}
      />,
    );

    const button = screen.getByRole("button", { name: "Copy message" });
    button.focus();
    expect(document.activeElement).toBe(button);

    fireEvent.click(button);

    await waitFor(() => {
      expect(execCommand).toHaveBeenCalledWith("copy");
      expect(button.getAttribute("title")).toBe("Copied");
    });
    expect(copiedValue).toBe("Fallback text");
    expect(selectionRange).toEqual([0, "Fallback text".length]);
    expect(document.activeElement).toBe(button);
    expect(document.body.querySelector(":scope > textarea")).toBeNull();
  });

  it("surfaces Copy failed when both navigator.clipboard and execCommand fail", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const execCommand = vi.fn().mockReturnValue(false);
    Object.defineProperty(document, "execCommand", {
      value: execCommand,
      configurable: true,
    });

    render(
      <TranscriptBlockView
        block={{
          kind: "user_message",
          seq: 1,
          ts: localIso(2026, 12, 11, 9, 30),
          id: "u1",
          text: "Cannot copy",
          showTimeDivider: false,
        }}
      />,
    );

    const button = screen.getByRole("button", { name: "Copy message" });
    fireEvent.click(button);

    await waitFor(() => {
      expect(execCommand).toHaveBeenCalledWith("copy");
      expect(button.getAttribute("title")).toBe("Copy failed");
    });
    expect(screen.getByText("Failed to copy to clipboard")).toBeTruthy();
    expect(document.body.querySelector(":scope > textarea")).toBeNull();
  });

  it("copies each payload independently and keeps the exit code outside the copied output", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const input = { command: "pnpm test", cwd: "/web" };
    const output = "first line\nsecond line\n";
    const call: UnifiedEvent = {
      type: "tool_call",
      ts: "",
      seq: 1,
      callId: "c",
      name: "shell",
      kind: "command",
      input,
      status: "running",
    };
    const show = (result?: UnifiedEvent) => (
      <TranscriptBlockView
        block={buildTranscriptBlocks(result ? [call, result] : [call], true)[0]}
      />
    );
    const { rerender } = render(show());
    fireEvent.click(screen.getByRole("button", { name: "Running pnpm test" }));
    const copyInput = screen.getByRole("button", { name: "Copy input" });
    expect(screen.queryByRole("button", { name: "Copy output" })).toBeNull();
    expect(screen.queryByText(/exit 0/)).toBeNull();
    const result: UnifiedEvent = {
      type: "tool_result",
      ts: "",
      seq: 2,
      callId: "c",
      output,
    };
    rerender(show(result));
    expect(screen.queryByText(/exit 0/)).toBeNull();
    rerender(show({ ...result, exitCode: 0 }));
    const block = screen.getByRole("group", { name: "Output" });
    expect(block.lastElementChild?.textContent).toBe("exit 0");
    const copyOutput = screen.getByRole("button", { name: "Copy output" });
    await act(async () => {
      fireEvent.click(copyInput);
    });
    expect(copyInput.title).toBe("Copied");
    expect(copyOutput.title).toBe("Copy");
    await act(async () => {
      fireEvent.click(copyOutput);
    });
    expect(writeText.mock.calls).toEqual([
      [JSON.stringify(input, null, 2)],
      [output],
    ]);
    expect(copyOutput.title).toBe("Copied");
    rerender(show({ ...result, output: "", exitCode: 2 }));
    expect(
      screen.getByRole("group", { name: "Error output" }).lastElementChild
        ?.textContent,
    ).toBe("exit 2");
    expect(screen.queryByRole("button", { name: "Copy output" })).toBeNull();
  });

  it("renders DiffView lazily on tool expand with Diff/Raw toggle, output summary, error output, and streaming updates", () => {
    const initialEvents: UnifiedEvent[] = [
      {
        seq: 1,
        ts: localIso(2026, 12, 11, 10, 0),
        turnId: "t1",
        type: "tool_call",
        callId: "edit-1",
        name: "Edit",
        kind: "file_edit",
        summary: "Edit src/app.ts",
        input: {
          file_path: "src/app.ts",
          old_string: "const a = 1;",
          new_string: "const a = 2;",
        },
        status: "running",
      },
    ];

    const blocks1 = buildTranscriptBlocks(initialEvents, true);
    const { rerender } = render(<TranscriptBlockView block={blocks1[0]} />);

    // Collapsed tool step does NOT mount DiffView lazily.
    expect(screen.queryByTestId("diff-view")).toBeNull();

    // Expand tool step -> mounts DiffView + Diff/Raw toggle.
    const editButton = screen.getByRole("button", {
      name: "Editing src/app.ts",
    });
    expect(editButton.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(editButton);
    expect(editButton.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("diff-view")).toBeTruthy();
    expect(screen.getByTestId("tool-diff-toggle")).toBeTruthy();
    expect(screen.getByTestId("diff-view").textContent).toContain(
      "const a = 2;",
    );

    // Streaming tool_call update + tool_result while turn is still active updates
    // the already-expanded row immutably without collapsing the WorkLogCard.
    const completedEvents: UnifiedEvent[] = [
      ...initialEvents,
      {
        seq: 2,
        ts: localIso(2026, 12, 11, 10, 0, 1),
        turnId: "t1",
        type: "tool_call",
        callId: "edit-1",
        name: "Edit",
        kind: "file_edit",
        summary: "Edit src/app.ts",
        input: {
          file_path: "src/app.ts",
          old_string: "const a = 1;",
          new_string: "const a = 3;",
        },
        status: "running",
      },
      {
        seq: 3,
        ts: localIso(2026, 12, 11, 10, 0, 2),
        turnId: "t1",
        type: "tool_result",
        callId: "edit-1",
        output: "Updated src/app.ts successfully\nExtra line",
      },
    ];
    const blocks2 = buildTranscriptBlocks(completedEvents, true);
    rerender(<TranscriptBlockView block={blocks2[0]} />);
    expect(screen.getByTestId("diff-view").textContent).toContain(
      "const a = 3;",
    );
    expect(screen.getByTestId("tool-diff-output-summary").textContent).toBe(
      "Updated src/app.ts successfully",
    );

    // Toggle to Raw shows original JSON input + full Output.
    fireEvent.click(screen.getByRole("button", { name: "Raw" }));
    expect(screen.queryByTestId("diff-view")).toBeNull();
    expect(screen.getByText(/Extra line/)).toBeTruthy();

    // Toggle back to Diff and verify error output stays visible prominently.
    fireEvent.click(screen.getByRole("button", { name: "Diff" }));
    const errorEvents: UnifiedEvent[] = [
      ...initialEvents,
      {
        seq: 2,
        ts: localIso(2026, 12, 11, 10, 0, 1),
        turnId: "t1",
        type: "tool_result",
        callId: "edit-1",
        isError: true,
        output: "Error: patch context mismatch",
      },
    ];
    const blocks3 = buildTranscriptBlocks(errorEvents, true);
    rerender(<TranscriptBlockView block={blocks3[0]} />);
    expect(screen.getByTestId("diff-view")).toBeTruthy();
    expect(screen.getByText("Error output")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy output" })).toBeTruthy();
    expect(screen.getByText("Error: patch context mismatch")).toBeTruthy();
  });

  it("dispatches Markdown fenced diff/mermaid blocks while keeping normal fences and inline code untouched", async () => {
    const validSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60" width="120" height="60"><rect width="120" height="60" fill="#fff"/></svg>';
    const renderer = vi.fn(() => validSvg);
    __setMermaidRendererForTests(renderer);

    let blobCounter = 0;
    const createUrlSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockImplementation(() => `blob:http://127.0.0.1/t-${++blobCounter}`);
    const revokeUrlSpy = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => undefined);

    const markdown = [
      "Inline `mermaid` and `diff` stay inline.",
      "",
      "```diff",
      "--- a/demo.ts",
      "+++ b/demo.ts",
      "@@ -1,1 +1,1 @@",
      "-oldLine()",
      "+newLine()",
      "```",
      "",
      "```mermaid",
      "flowchart LR",
      "  A --> B",
      "```",
      "",
      "```ts",
      "const untouched = 42;",
      "```",
    ].join("\n");

    const { container, rerender } = render(
      <TranscriptBlockView
        block={{
          kind: "assistant_final",
          seq: 10,
          ts: localIso(2026, 12, 11, 10, 5),
          id: "a-rich",
          text: markdown,
        }}
        resolvedTheme="light"
      />,
    );

    expect(screen.getByTestId("diff-view")).toBeTruthy();
    expect(screen.getByTestId("mermaid-block")).toBeTruthy();
    await screen.findByTestId("mermaid-svg-container");
    expect(container.querySelector("code.language-ts")?.textContent).toContain(
      "const untouched = 42;",
    );
    expect(screen.getAllByTestId("diff-view")).toHaveLength(1);
    expect(screen.getAllByTestId("mermaid-block")).toHaveLength(1);

    // Re-rendering with unchanged Mermaid source & theme must NOT remount MermaidBlock
    // or trigger a redundant renderer call (validates module-level MARKDOWN_COMPONENTS).
    expect(renderer).toHaveBeenCalledTimes(1);
    rerender(
      <TranscriptBlockView
        block={{
          kind: "assistant_final",
          seq: 10,
          ts: localIso(2026, 12, 11, 10, 5),
          id: "a-rich",
          text: `${markdown}\n\nTrailing paragraph added.`,
        }}
        resolvedTheme="light"
      />,
    );
    await waitFor(() => {
      expect(screen.getByText("Trailing paragraph added.")).toBeTruthy();
    });
    expect(renderer).toHaveBeenCalledTimes(1);

    createUrlSpy.mockRestore();
    revokeUrlSpy.mockRestore();
  });

  it("shows progress inline without a second scroll area", () => {
    const { container } = render(
      <TranscriptBlockView
        block={{
          kind: "work_log",
          key: "w",
          steps: Array.from({ length: 18 }, (_, seq) => ({
            kind: "commentary",
            id: String(seq),
            seq,
            ts: "",
            text: "Entry " + seq,
          })),
        }}
      />,
    );
    expect(screen.getByText("Entry 17")).toBeTruthy();
    expect(container.querySelectorAll("[data-reading-step]")).toHaveLength(18);
    expect(container.querySelector("[data-work-steps],button")).toBeNull();
  });

  it("keeps inline targets and long unbroken user messages constrained against mobile horizontal overflow", () => {
    const workBlock: TranscriptBlock = {
      kind: "work_log",
      key: "work-mobile-1",

      steps: [
        {
          kind: "tool",
          seq: 1,
          ts: localIso(2026, 12, 14, 11, 0),
          callId: "c1",
          name: "edit",
          toolKind: "file_edit",
          status: "done",
        },
        {
          kind: "tool",
          seq: 2,
          ts: localIso(2026, 12, 14, 11, 0),
          callId: "c2",
          name: "cmd",
          toolKind: "command",
          status: "done",
        },
        {
          kind: "tool",
          seq: 3,
          ts: localIso(2026, 12, 14, 11, 0),
          callId: "c3",
          name: "read",
          toolKind: "file_read",
          status: "done",
        },
        {
          kind: "tool",
          seq: 4,
          ts: localIso(2026, 12, 14, 11, 0),
          callId: "c4",
          name: "web",
          toolKind: "web",
          status: "done",
        },
      ],
    };

    const { container: workContainer } = render(
      <TranscriptBlockView block={workBlock} />,
    );
    const target = workContainer.querySelector("bdi");
    expect(target?.className).toContain("truncate");
    expect(target?.className).toContain("min-w-0");
    const longToken = "https://example.com/" + "a".repeat(160);
    const { container: userContainer } = render(
      <TranscriptBlockView
        block={{
          kind: "user_message",
          seq: 5,
          ts: localIso(2026, 12, 14, 11, 1),
          id: "u-long",
          text: longToken,
          showTimeDivider: false,
        }}
      />,
    );
    const bubble = userContainer.querySelector("div.wrap-anywhere");
    expect(bubble?.textContent).toBe(longToken);
    expect(bubble?.className).toContain("max-w-full");
  });

  it("marks hidden inline activity ranges with data-reading-hidden and renders tool diffs in compact mode", () => {
    const events: UnifiedEvent[] = [
      {
        seq: 1,
        ts: localIso(2026, 12, 14, 12, 0),
        turnId: "t-compact",
        type: "tool_call",
        callId: "edit-compact",
        name: "Edit",
        kind: "file_edit",
        summary: "Edit src/compact.ts",
        input: {
          file_path: "src/compact.ts",
          old_string: "const x = 1;",
          new_string: "const x = 2;",
        },
        status: "running",
      },
      {
        seq: 2,
        ts: localIso(2026, 12, 14, 12, 0, 1),
        turnId: "t-compact",
        type: "tool_result",
        callId: "edit-compact",
        output: "Updated src/compact.ts",
      },
    ];
    const [workBlock] = buildTranscriptBlocks(events, false);
    const { container, rerender } = render(
      <TranscriptBlockView block={workBlock} hidden />,
    );
    expect(container.querySelector("[data-reading-hidden]")).toBeTruthy();
    expect(container.querySelector("[data-reading-group]")).toBeNull();

    rerender(<TranscriptBlockView block={workBlock} hidden={false} />);
    expect(container.querySelector("[data-reading-hidden]")).toBeNull();
    expect(container.querySelector("[data-reading-group]")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "Edited src/compact.ts" }),
    );
    expect(screen.getByTestId("diff-view").hasAttribute("data-compact")).toBe(
      true,
    );
  });
});
