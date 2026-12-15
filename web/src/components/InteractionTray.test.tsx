import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import type { PendingInteraction } from "../types";
import { InteractionTray } from "./InteractionTray";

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

it("sends only the chosen decision on the visible request and keeps failures actionable", async () => {
  const respond = vi.fn().mockRejectedValue(new Error("Try again"));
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
  expect(
    panel.queryByRole("button", { name: "Accept for session" }),
  ).toBeNull();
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

it.each([
  ["codex:a", "Accept for session"],
  ["claude:b", "Accept for session"],
  ["ep:peer1234:copilot:c", "Allow and remember"],
  ["antigravity:d", "Allow and remember"],
])(
  "discloses the actual permission scope for %s without submitting on open or close",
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
    const more = screen.getByRole("button", { name: "More approval options" });
    fireEvent.click(more);
    const sheet = within(screen.getByRole("dialog"));
    expect(sheet.getByText("Allow project test commands")).toBeTruthy();
    expect(sheet.getByRole("button", { name: "Cancel turn" })).toBeTruthy();
    fireEvent.click(sheet.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(respond).not.toHaveBeenCalled();
    fireEvent.click(more);
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: label }),
    );
    expect(respond).toHaveBeenCalledExactlyOnceWith("first", {
      kind: "approval",
      decision: "accept_session",
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  },
);
