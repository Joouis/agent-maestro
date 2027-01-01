import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { ApiError, respondToInteraction } from "../api";
import type { PendingInteraction } from "../types";
import { InteractionTray } from "./InteractionTray";
import { ReplyDrafts, requestSignature } from "./replyDrafts";

afterEach(cleanup);
const approval: PendingInteraction = {
  sessionId: "codex:a",
  ts: "2026-12-15T12:00:00Z",
  requestId: "first",
  kind: "command_approval",
  title: "Review command",
  command: "test ".repeat(500),
  actions: ["accept", "decline"],
};
const question: PendingInteraction = {
  ...approval,
  kind: "user_input",
  requestId: "second",
  title: "Question",
  questions: [
    {
      id: "q",
      header: "Folder",
      question: "Which folder?",
      options: [],
      allowCustomAnswer: true,
    },
  ],
};

it("pages between requests without submitting or losing an unfinished answer", () => {
  const onRespond = vi.fn();
  const interactions = [approval, question];
  const onSelect = vi.fn();
  const { rerender } = render(
    <InteractionTray
      interactions={interactions}
      onRespond={onRespond}
      onSelect={onSelect}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Next request" }));
  expect(onSelect).toHaveBeenCalledWith({
    sessionId: "codex:a",
    requestId: "second",
  });
  const input = screen.getByLabelText("Which folder?") as HTMLInputElement;
  fireEvent.change(input, { target: { value: "docs" } });
  fireEvent.click(screen.getByRole("button", { name: "Previous request" }));
  expect(screen.getByText("Request 1 of 2")).toBeTruthy();
  expect(onRespond).not.toHaveBeenCalled();
  rerender(
    <InteractionTray
      interactions={interactions}
      target={{ sessionId: "codex:a", requestId: "second" }}
      onRespond={onRespond}
    />,
  );
  expect(screen.getByText("Request 2 of 2")).toBeTruthy();
  expect(document.activeElement?.getAttribute("data-pending-request")).toBe(
    "second",
  );
  rerender(<InteractionTray interactions={[question]} onRespond={onRespond} />);
  expect(input.value).toBe("docs");
  expect(screen.queryByRole("button", { name: "Next request" })).toBeNull();
  expect(onRespond).not.toHaveBeenCalled();
});

it("shows only the active approval in the transcript and targets the matching request after paging", () => {
  const host = document.createElement("div");
  const respond = vi.fn().mockResolvedValue(undefined);
  const other = {
    ...approval,
    requestId: "last",
    title: "Other command",
    command: "pnpm test",
  };
  const { container, rerender } = render(
    <InteractionTray
      inlineApproval={{
        host,
        visible: true,
        isVisible: () => true,
        reveal: vi.fn(),
      }}
      interactions={[approval, question, other]}
      onRespond={respond}
    />,
  );
  expect(host.querySelectorAll("[data-approval-body]")).toHaveLength(1);
  expect(host.textContent).toContain(approval.command);
  const next = screen.getByRole("button", { name: "Next request" });
  fireEvent.click(next);
  expect(host.childElementCount).toBe(0);
  fireEvent.change(screen.getByLabelText("Which folder?"), {
    target: { value: "docs" },
  });
  fireEvent.click(next);
  expect(host.textContent).toContain(other.command);
  expect(host.textContent).not.toContain(approval.command);
  const actions = container.querySelector(
    '[data-pending-request="last"]',
  ) as HTMLElement;
  fireEvent.click(within(actions).getByRole("button", { name: "Allow once" }));
  expect(respond).toHaveBeenCalledExactlyOnceWith("last", {
    kind: "approval",
    decision: "accept",
  });
  rerender(
    <InteractionTray
      inlineApproval={{
        host,
        visible: true,
        isVisible: () => true,
        reveal: vi.fn(),
      }}
      interactions={[question]}
      onRespond={respond}
    />,
  );
  expect(host.childElementCount).toBe(0);
  expect(screen.getByLabelText("Which folder?")).toHaveProperty(
    "value",
    "docs",
  );
});

it("reveals an offscreen request before offering a decision", () => {
  const host = document.createElement("div"),
    onReveal = vi.fn(),
    onRespond = vi.fn();
  const show = (offscreen: boolean) => (
    <InteractionTray
      inlineApproval={{
        host,
        visible: !offscreen,
        isVisible: () => !offscreen,
        reveal: onReveal,
      }}
      interactions={[approval]}
      onRespond={onRespond}
    />
  );
  const view = render(show(true));
  expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Review request" }));
  expect(onReveal).toHaveBeenCalledOnce();
  expect(onRespond).not.toHaveBeenCalled();
  view.rerender(show(false));
  expect(screen.getByRole("button", { name: "Allow once" })).toBeTruthy();
});

it("checks visibility again if the command scrolls away before the observer runs", () => {
  const reveal = vi.fn();
  const respond = vi.fn();
  render(
    <InteractionTray
      interactions={[approval]}
      onRespond={respond}
      inlineApproval={{
        host: document.createElement("div"),
        visible: true,
        isVisible: () => false,
        reveal,
      }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Allow once" }), {
    detail: 0,
  });
  expect(reveal).toHaveBeenCalledExactlyOnceWith(true);
  expect(respond).not.toHaveBeenCalled();
});

it("binds an approval receipt to the command and permission scope", () => {
  const request: PendingInteraction = {
    ...approval,
    actions: ["accept", "accept_session", "decline"],
    sessionScopeRules: ["Allow tests"],
  };
  const signature = requestSignature(request);
  expect(requestSignature({ ...request, command: "pnpm lint" })).not.toBe(
    signature,
  );
  expect(
    requestSignature({ ...request, sessionScopeRules: ["Allow builds"] }),
  ).not.toBe(signature);
});

it("does not offer a conflicting decision when an approval replays mid-submit", async () => {
  const drafts = new ReplyDrafts();
  let finish!: () => void;
  const respond = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const open = () =>
    render(
      <InteractionTray
        drafts={drafts}
        interactions={[{ ...approval }]}
        onRespond={respond}
      />,
    );
  const first = open();
  fireEvent.click(screen.getByText("Allow once"));
  first.unmount();
  open();
  const decline = screen.getByRole("button", { name: "Decline" });
  expect(decline).toHaveProperty("disabled", true);
  fireEvent.click(decline);
  expect(respond).toHaveBeenCalledExactlyOnceWith("first", {
    kind: "approval",
    decision: "accept",
  });
  await act(async () => finish());
  expect(screen.getByRole("status").textContent).toContain("Decision sent");
  expect(screen.queryByText("Decline")).toBeNull();
});

it("sends only the chosen decision on the visible request and keeps failures actionable", async () => {
  const respond = vi.fn().mockRejectedValue(new ApiError(409, "Try again"));
  const file: PendingInteraction = {
    ...approval,
    kind: "file_change_approval",
    requestId: "other",
    title: "Review file",
  };
  render(
    <InteractionTray interactions={[approval, file]} onRespond={respond} />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Next request" }));
  const panel = within(screen.getByRole("region", { name: "Review file" }));
  expect(panel.queryByRole("button", { name: "Allow for session" })).toBeNull();
  expect(
    panel.queryByRole("button", { name: "More approval options" }),
  ).toBeNull();
  fireEvent.click(panel.getByRole("button", { name: "Decline" }));
  expect(respond).toHaveBeenCalledWith("other", {
    kind: "approval",
    decision: "decline",
  });
  expect(respond).toHaveBeenCalledTimes(1);
  expect(await panel.findByRole("alert")).toBeTruthy();
  expect(
    (panel.getByRole("button", { name: "Decline" }) as HTMLButtonElement)
      .disabled,
  ).toBe(false);
});

it.each([undefined, []])(
  "does not infer permissions when actions are %j",
  (actions) => {
    render(
      <InteractionTray
        interactions={[{ ...approval, actions }]}
        onRespond={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: /^Allow/ })).toBeNull();
    expect(
      screen.getByText("Review this request in the original client."),
    ).toBeTruthy();
  },
);

it.each([
  ["codex:a", "Allow for session"],
  ["claude:b", "Allow for session"],
  ["ep:peer1234:copilot:c", "Allow and remember"],
  ["antigravity:d", "Allow and remember"],
])(
  "discloses the actual permission scope for %s before a decision is made",
  async (sessionId, label) => {
    const item: PendingInteraction = {
      ...approval,
      sessionId,
      actions: ["accept", "accept_session", "decline", "cancel"],
      sessionScopeSummary: "Allow project test commands",
      sessionScopeRules: ["Allow project test commands"],
    };
    const respond = vi.fn().mockResolvedValue(undefined);
    render(<InteractionTray interactions={[item]} onRespond={respond} />);
    const sessionButton = screen.getByRole("button", { name: label });
    expect(
      screen.queryByText(
        "The agent decides how long this permission lasts.",
      ) !== null,
    ).toBe(label === "Allow and remember");
    const choices = sessionButton.closest("[data-approval-actions]")!;
    expect(
      Array.from(
        choices.querySelectorAll("button"),
        (button) =>
          button.getAttribute("aria-label") ?? button.textContent?.trim(),
      ),
    ).toEqual([label, "Allow once", "Decline", "Stop turn"]);
    expect(
      screen.getAllByText("Allow project test commands").length,
    ).toBeGreaterThan(0);
    expect(
      screen.queryByRole("button", { name: "More approval options" }),
    ).toBeNull();
    expect(respond).not.toHaveBeenCalled();
    fireEvent.click(sessionButton);
    expect(respond).toHaveBeenCalledExactlyOnceWith("first", {
      kind: "approval",
      decision: "accept_session",
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  },
);

const choose: PendingInteraction = {
  ...question,
  questions: [
    {
      ...question.questions![0],
      options: [
        { id: "a", label: "First" },
        { id: "b", label: "Second" },
      ],
    },
  ],
};

it("keeps a pending response across a detour and ignores completion after an owner change", async () => {
  const drafts = new ReplyDrafts();
  drafts.reconcile("first", []);
  let finish!: () => void;
  const respond = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const show = () =>
    render(
      <InteractionTray
        drafts={drafts}
        interactions={[choose]}
        onRespond={respond}
      />,
    );
  const view = show();
  // Single-choice question submits immediately when an option is clicked.
  fireEvent.click(screen.getByText("Second"));
  expect(respond).toHaveBeenCalledExactlyOnceWith("second", {
    kind: "user_input",
    answers: { q: ["b"] },
  });
  view.unmount();
  const restored = show();
  expect(screen.getByText("Submit")).toHaveProperty("disabled", true);
  expect(screen.getByText("Second").closest("button")).toHaveProperty(
    "disabled",
    true,
  );
  expect(respond).toHaveBeenCalledOnce();
  restored.unmount();
  drafts.reconcile("replacement", []);
  const other = show();
  expect(screen.getByText("Submit")).toHaveProperty("disabled", true);
  fireEvent.change(screen.getByLabelText("Which folder?"), {
    target: { value: "new draft" },
  });
  await act(async () => finish());
  other.unmount();
  show();
  expect(screen.getByLabelText("Which folder?")).toHaveProperty(
    "value",
    "new draft",
  );
  expect(screen.getByText("Submit")).toHaveProperty("disabled", false);
});

it.each([false, true])(
  "shows the confirmed decision on a replayed managed question (cancel %s)",
  async (cancel) => {
    const drafts = new ReplyDrafts();
    let finish!: () => void;
    const respond = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const open = () =>
      render(
        <InteractionTray
          drafts={drafts}
          interactions={[{ ...choose, actions: ["cancel"] }]}
          onRespond={respond}
        />,
      );
    const view = open();
    if (cancel) {
      fireEvent.click(screen.getByRole("button", { name: "Stop turn" }));
    } else {
      fireEvent.click(screen.getByText("Second"));
    }
    view.unmount();
    open();
    await act(async () => finish());
    expect(screen.getByRole("status").textContent).toContain(
      cancel ? "Cancellation sent" : "Answer sent",
    );
    expect(screen.queryByText("Submit")).toBeNull();
    expect(drafts.hasUnsavedWork()).toBe(false);
  },
);

it("drops public answers on a store reset even while the question stays mounted", () => {
  const drafts = new ReplyDrafts();
  render(
    <InteractionTray
      drafts={drafts}
      interactions={[choose]}
      onRespond={vi.fn()}
    />,
  );
  fireEvent.change(screen.getByLabelText("Which folder?"), {
    target: { value: "notes" },
  });
  act(() => drafts.clear());
  expect(screen.getByLabelText("Which folder?")).toHaveProperty("value", "");
  expect(screen.getByText("Submit")).toHaveProperty("disabled", true);
});

it("requires review after a stalled approval, even after leaving and returning", async () => {
  const drafts = new ReplyDrafts();
  const open = () =>
    render(
      <InteractionTray
        drafts={drafts}
        interactions={[approval]}
        onRespond={async (id, reply) => {
          await respondToInteraction(approval.sessionId, id, reply);
        }}
      />,
    );
  const post = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () =>
            reject(new Error("timeout")),
          ),
        ),
    );
  vi.useFakeTimers();
  try {
    const first = open();
    fireEvent.click(screen.getByText("Allow once"));
    first.unmount();
    open();
    expect(screen.getByText("Decline")).toHaveProperty("disabled", true);
    await act(async () => vi.advanceTimersByTimeAsync(90_000));
    expect(screen.getByText(/Delivery unconfirmed/)).toBeTruthy();
    expect(screen.getByText("Allow once")).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByText("Enable retry"));
    expect(screen.getByText("Allow once")).toHaveProperty("disabled", false);
    expect(post).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
    post.mockRestore();
  }
});

it("retains the delivery warning through clearing, editing and reopening an answer", async () => {
  const drafts = new ReplyDrafts();
  const respond = vi
    .fn()
    .mockRejectedValueOnce(new Error("lost response"))
    .mockResolvedValue(undefined);
  const open = () =>
    render(
      <InteractionTray
        drafts={drafts}
        interactions={[choose]}
        onRespond={respond}
      />,
    );
  const first = open();
  const input = screen.getByLabelText("Which folder?");
  fireEvent.change(input, { target: { value: "old" } });
  fireEvent.click(screen.getByText("Submit"));
  await screen.findByText(/Delivery unconfirmed/);
  fireEvent.change(input, { target: { value: "" } });
  fireEvent.change(input, { target: { value: "new" } });
  first.unmount();
  open();
  expect(screen.getByText(/Delivery unconfirmed/)).toBeTruthy();
  expect(screen.getByText("Submit")).toHaveProperty("disabled", true);
  fireEvent.click(screen.getByText("Enable retry"));
  expect(respond).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByText("Submit"));
  await screen.findByText("Answer sent.");
  expect(respond).toHaveBeenLastCalledWith(choose.requestId, {
    kind: "user_input",
    answers: { q: ["new"] },
  });
});

it("combines checked options with a custom answer and keeps selections after a failed submit", async () => {
  const respond = vi
    .fn()
    .mockRejectedValueOnce(new ApiError(409, "Could not send"))
    .mockResolvedValue(undefined);
  const multi = {
    ...choose,
    questions: [{ ...choose.questions![0], multiSelect: true }],
  };
  render(<InteractionTray interactions={[multi]} onRespond={respond} />);
  const group = within(screen.getByRole("group", { name: /Which folder/ }));
  expect(group.getByText("Select all that apply")).toBeTruthy();
  const first = group.getByRole("button", { name: "First" });
  const second = group.getByRole("button", { name: "Second" });
  fireEvent.click(first);
  fireEvent.click(second);
  const custom = screen.getByLabelText("Which folder?");
  fireEvent.change(custom, { target: { value: "notes" } });
  expect(respond).not.toHaveBeenCalled();
  const submit = screen.getByRole("button", { name: "Submit" });
  fireEvent.click(submit);
  expect(respond).toHaveBeenCalledWith("second", {
    kind: "user_input",
    answers: { q: ["a", "b", "notes"] },
  });
  await screen.findByRole("alert");
  expect(custom).toHaveProperty("value", "notes");
  expect(first.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(first);
  expect(first.getAttribute("aria-pressed")).toBe("false");
  expect(second.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(submit);
  expect(respond).toHaveBeenLastCalledWith("second", {
    kind: "user_input",
    answers: { q: ["b", "notes"] },
  });
});

it("steps through multi-question prompts one at a time, supports going back, and waits for every required answer", () => {
  const respond = vi.fn().mockResolvedValue(undefined);
  const request: PendingInteraction = {
    ...choose,
    actions: ["cancel"],
    questions: [
      { ...choose.questions![0], allowCustomAnswer: false },
      {
        ...question.questions![0],
        id: "name",
        header: "Report",
        question: "What name?",
      },
    ],
  };
  render(<InteractionTray interactions={[request]} onRespond={respond} />);
  expect(screen.getByText("Question 1 of 2")).toBeTruthy();
  const folder = within(screen.getByRole("group", { name: /Which folder/ }));
  expect(folder.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("group", { name: /What name/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "Previous" })).toBeNull();
  // Answering Q1 automatically advances to Q2 without submitting yet.
  fireEvent.click(folder.getByRole("button", { name: "Second" }));
  expect(respond).not.toHaveBeenCalled();
  expect(screen.getByText("Question 2 of 2")).toBeTruthy();
  const name = within(
    screen.getByRole("group", { name: /What name/ }),
  ).getByRole("textbox");
  const submit = screen.getByRole("button", { name: "Submit" });
  expect(submit).toHaveProperty("disabled", true);
  fireEvent.change(name, { target: { value: "draft" } });
  expect(submit).toHaveProperty("disabled", false);
  // Navigating back to Q1 preserves the choice and allows changing it.
  fireEvent.click(screen.getByRole("button", { name: "Previous" }));
  expect(screen.getByText("Question 1 of 2")).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Second" }).getAttribute("aria-pressed"),
  ).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "First" }));
  expect(screen.getByText("Question 2 of 2")).toBeTruthy();
  expect(screen.getByLabelText("What name?")).toHaveProperty("value", "draft");
  fireEvent.click(screen.getByRole("button", { name: "Submit" }));
  expect(respond).toHaveBeenCalledExactlyOnceWith("second", {
    kind: "user_input",
    answers: { q: ["a"], name: ["draft"] },
  });
});

it("restores only matching nonsecret question fields across multi-question steps", () => {
  const drafts = new ReplyDrafts();
  const respond = vi.fn().mockResolvedValue(undefined);
  const item = {
    ...choose,
    questions: [
      ...choose.questions!,
      {
        id: "key",
        header: "Secret",
        question: "Private answer",
        options: [],
        isSecret: true,
      },
    ],
  };
  const show = (value: PendingInteraction) =>
    render(
      <InteractionTray
        drafts={drafts}
        interactions={[value]}
        onRespond={respond}
      />,
    );
  const a = show(item);
  expect(screen.getByText("Question 1 of 2")).toBeTruthy();
  fireEvent.click(screen.getByText("Second"));
  expect(respond).not.toHaveBeenCalled();
  expect(screen.getByText("Question 2 of 2")).toBeTruthy();
  expect(screen.getByText("Submit")).toHaveProperty("disabled", true);
  fireEvent.change(screen.getByLabelText("Private answer"), {
    target: { value: "test only" },
  });
  expect(screen.getByText("Submit")).toHaveProperty("disabled", false);
  a.unmount();
  // Remounting restores Q1 selection and lands on unanswered secret Q2.
  const b = show(item);
  expect(screen.getByText("Question 2 of 2")).toBeTruthy();
  expect(screen.getByLabelText("Private answer")).toHaveProperty("value", "");
  expect(screen.getByText("Submit")).toHaveProperty("disabled", true);
  fireEvent.click(screen.getByRole("button", { name: "Previous" }));
  expect(
    screen.getByRole("button", { name: "Second" }).getAttribute("aria-pressed"),
  ).toBe("true");
  b.unmount();
  // A different question signature drops the saved draft.
  const c = show(choose);
  expect(
    screen.getByRole("button", { name: "Second" }).getAttribute("aria-pressed"),
  ).toBe("false");
  c.unmount();
  // A different session does not share answers.
  const d = show({ ...item, sessionId: "codex:other" });
  expect(screen.getByText("Question 1 of 2")).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Second" }).getAttribute("aria-pressed"),
  ).toBe("false");
  d.unmount();
  drafts.clear();
  show(item);
  expect(screen.getByText("Question 1 of 2")).toBeTruthy();
  expect(respond).not.toHaveBeenCalled();
});

it("clears the previous single choice when a custom answer is edited or erased in a multi-question prompt", async () => {
  const onRespond = vi.fn().mockResolvedValue(undefined);
  const twoStep: PendingInteraction = {
    ...choose,
    questions: [
      choose.questions![0],
      {
        id: "second_q",
        header: "Mode",
        question: "Which mode?",
        options: [
          { id: "fast", label: "Fast" },
          { id: "safe", label: "Safe" },
        ],
      },
    ],
  };
  render(<InteractionTray interactions={[twoStep]} onRespond={onRespond} />);
  fireEvent.click(screen.getByText("First"));
  // Advances to step 2; step back to step 1.
  fireEvent.click(screen.getByRole("button", { name: "Previous" }));
  expect(screen.queryByRole("button", { name: "Submit" })).toBeNull();
  const input = screen.getByLabelText("Which folder?");
  // Keyboard focus alone keeps the selected option intact; clicking into the input clears it.
  fireEvent.focus(input);
  expect(
    screen.getByRole("button", { name: "First" }).getAttribute("aria-pressed"),
  ).toBe("true");
  fireEvent.pointerDown(input);
  expect(
    screen.getByRole("button", { name: "First" }).getAttribute("aria-pressed"),
  ).toBe("false");
  expect(screen.getByRole("button", { name: "Next" })).toHaveProperty(
    "disabled",
    true,
  );
  fireEvent.change(input, { target: { value: "notes" } });
  fireEvent.change(input, { target: { value: "" } });
  expect(screen.getByRole("button", { name: "Next" })).toHaveProperty(
    "disabled",
    true,
  );
  fireEvent.click(screen.getByText("Second"));
  expect(screen.getByText("Question 2 of 2")).toBeTruthy();
  fireEvent.click(screen.getByText("Safe"));
  expect(onRespond).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Submit"));
  expect(onRespond).toHaveBeenCalledExactlyOnceWith("second", {
    kind: "user_input",
    answers: { q: ["b"], second_q: ["safe"] },
  });
});

it("does not re-submit a single-choice question on option click while delivery is uncertain", async () => {
  const drafts = new ReplyDrafts();
  const onRespond = vi
    .fn()
    .mockRejectedValueOnce(new Error("lost response"))
    .mockResolvedValue(undefined);
  render(
    <InteractionTray
      drafts={drafts}
      interactions={[choose]}
      onRespond={onRespond}
    />,
  );
  fireEvent.click(screen.getByText("First"));
  await screen.findByText(/Delivery unconfirmed/);
  expect(onRespond).toHaveBeenCalledOnce();
  expect(screen.getByText("Second").closest("button")).toHaveProperty(
    "disabled",
    true,
  );
  fireEvent.click(screen.getByText("Enable retry"));
  fireEvent.click(screen.getByText("Second"));
  await screen.findByText("Answer sent.");
  expect(onRespond).toHaveBeenLastCalledWith("second", {
    kind: "user_input",
    answers: { q: ["b"] },
  });
});

it("hides Submit on a single-choice question without a custom answer input", () => {
  const onRespond = vi.fn().mockResolvedValue(undefined);
  const presetOnly: PendingInteraction = {
    ...choose,
    questions: [{ ...choose.questions![0], allowCustomAnswer: false }],
  };
  render(<InteractionTray interactions={[presetOnly]} onRespond={onRespond} />);
  expect(screen.queryByRole("button", { name: "Submit" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "First" }));
  expect(onRespond).toHaveBeenCalledExactlyOnceWith("second", {
    kind: "user_input",
    answers: { q: ["a"] },
  });
});

it("labels the one-time decision and sends only accept", () => {
  const onRespond = vi.fn().mockResolvedValue(undefined);
  render(<InteractionTray interactions={[approval]} onRespond={onRespond} />);
  fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
  expect(onRespond).toHaveBeenCalledExactlyOnceWith("first", {
    kind: "approval",
    decision: "accept",
  });
});

it("allows skipping optional questions and submitting when all required fields are answered", () => {
  const onRespond = vi.fn().mockResolvedValue(undefined);
  const optionalForm: PendingInteraction = {
    ...choose,
    questions: [
      {
        id: "color",
        header: "Configure release",
        question: "Color",
        options: [
          { id: "blue", label: "Sky Blue" },
          { id: "green", label: "Forest Green" },
        ],
      },
      {
        id: "note",
        header: "Configure release",
        question: "Note",
        options: [],
        allowCustomAnswer: true,
        optional: true,
      },
    ],
  };
  render(
    <InteractionTray interactions={[optionalForm]} onRespond={onRespond} />,
  );
  // Picking the required option advances to the optional step; Submit is already enabled.
  fireEvent.click(screen.getByText("Sky Blue"));
  expect(screen.getByText("Question 2 of 2")).toBeTruthy();
  expect(screen.getByText("(optional)")).toBeTruthy();
  const submit = screen.getByRole("button", { name: "Submit" });
  expect(submit).toHaveProperty("disabled", false);
  fireEvent.click(submit);
  expect(onRespond).toHaveBeenCalledExactlyOnceWith("second", {
    kind: "user_input",
    answers: { color: ["blue"], note: [] },
  });
});

it("renders interactive subagent origin badge button when onOpenOrigin is provided", () => {
  const onRespond = vi.fn().mockResolvedValue(undefined);
  const onOpenOrigin = vi.fn();
  const childApproval: PendingInteraction = {
    ...approval,
    requestId: "child-req-1",
    origin: {
      taskId: "sub-worker-1",
      childSessionId: "codex:worker-1",
      label: "Hypatia",
    },
  };
  render(
    <InteractionTray
      interactions={[childApproval]}
      onRespond={onRespond}
      onOpenOrigin={onOpenOrigin}
    />,
  );
  const badge = screen.getByTestId("interaction-origin-label");
  expect(badge.tagName).toBe("BUTTON");
  expect(badge.textContent).toContain("From subagent Hypatia");
  fireEvent.click(badge);
  expect(onOpenOrigin).toHaveBeenCalledExactlyOnceWith(childApproval);
});
