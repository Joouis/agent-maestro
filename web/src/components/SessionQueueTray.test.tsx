import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { QueuedMessageItem, SessionQueueSnapshot } from "../types";
import { SessionQueueTray } from "./SessionQueueTray";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeItem(
  id: string,
  text: string,
  overrides: Partial<QueuedMessageItem> = {},
): QueuedMessageItem {
  return {
    id,
    text,
    status: "queued",
    createdAt: "2026-12-11T10:00:00.000Z",
    updatedAt: "2026-12-11T10:00:00.000Z",
    editable: true,
    ...overrides,
  };
}

function makeQueue(
  items: QueuedMessageItem[],
  overrides: Partial<SessionQueueSnapshot> = {},
): SessionQueueSnapshot {
  return {
    sessionId: "claude:s1",
    backend: "host",
    generation: "gen-1",
    revision: 1,
    items,
    paused: false,
    canResume: false,
    writable: true,
    canEnqueue: true,
    ...overrides,
  };
}

describe("SessionQueueTray", () => {
  it("renders FIFO items, supports inline edit, move up/down with focus retention, delete neighbor focus, and clear composer focus", async () => {
    const onUpdateItem = vi.fn().mockResolvedValue(undefined);
    const onDeleteItem = vi.fn().mockResolvedValue(undefined);
    const onReorderItems = vi.fn().mockResolvedValue(undefined);
    const onResumeQueue = vi.fn().mockResolvedValue(undefined);
    const onClearQueue = vi.fn().mockResolvedValue(undefined);
    const onFocusComposer = vi.fn();

    const item1 = makeItem("q1", "First task");
    const item2 = makeItem("q2", "Second task");
    const item3 = makeItem("q3", "With image", {
      editable: false,
      attachmentSummary: "1 image attachment",
    });

    const { rerender } = render(
      <SessionQueueTray
        queue={makeQueue([item1, item2, item3])}
        onUpdateItem={onUpdateItem}
        onDeleteItem={onDeleteItem}
        onReorderItems={onReorderItems}
        onResumeQueue={onResumeQueue}
        onClearQueue={onClearQueue}
        onFocusComposer={onFocusComposer}
      />,
    );

    expect(screen.getByText("Queued (3)")).toBeTruthy();
    expect(screen.getByText("First task")).toBeTruthy();
    expect(screen.getByText("Second task")).toBeTruthy();
    expect(screen.getByText("1 image attachment")).toBeTruthy();
    // Non-editable item must not show an Edit button.
    expect(
      screen.queryByRole("button", { name: "Edit queued message 3" }),
    ).toBeNull();

    // Inline edit item 1 and save.
    fireEvent.click(
      screen.getByRole("button", { name: "Edit queued message 1" }),
    );
    const editBox = screen.getByRole("textbox", {
      name: "Edit queued message 1",
    }) as HTMLTextAreaElement;
    expect(document.activeElement).toBe(editBox);
    fireEvent.change(editBox, { target: { value: "First task edited" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(onUpdateItem).toHaveBeenCalledWith("q1", "First task edited"),
    );

    // Move item 2 up -> invokes onReorderItems with swapped order and keeps focus on item 2's move button.
    fireEvent.click(
      screen.getByRole("button", { name: "Move queued message 2 up" }),
    );
    await waitFor(() =>
      expect(onReorderItems).toHaveBeenCalledWith(["q2", "q1", "q3"]),
    );
    rerender(
      <SessionQueueTray
        queue={makeQueue([item2, item1, item3], { revision: 2 })}
        onUpdateItem={onUpdateItem}
        onDeleteItem={onDeleteItem}
        onReorderItems={onReorderItems}
        onResumeQueue={onResumeQueue}
        onClearQueue={onClearQueue}
        onFocusComposer={onFocusComposer}
      />,
    );
    // Moved to index 0 -> down button takes focus because up is disabled at index 0.
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Move queued message 1 down" }),
    );

    // Delete item 2 (currently at index 0) -> focuses neighbor (item 1)'s remove button.
    fireEvent.click(
      screen.getByRole("button", { name: "Remove queued message 1" }),
    );
    await waitFor(() => expect(onDeleteItem).toHaveBeenCalledWith("q2"));
    rerender(
      <SessionQueueTray
        queue={makeQueue([item1, item3], { revision: 3 })}
        onUpdateItem={onUpdateItem}
        onDeleteItem={onDeleteItem}
        onReorderItems={onReorderItems}
        onResumeQueue={onResumeQueue}
        onClearQueue={onClearQueue}
        onFocusComposer={onFocusComposer}
      />,
    );
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Remove queued message 1" }),
    );

    // Clear queue -> returns focus to composer and announces status.
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(onClearQueue).toHaveBeenCalledOnce());
    rerender(
      <SessionQueueTray
        queue={makeQueue([], { revision: 4 })}
        onUpdateItem={onUpdateItem}
        onDeleteItem={onDeleteItem}
        onReorderItems={onReorderItems}
        onResumeQueue={onResumeQueue}
        onClearQueue={onClearQueue}
        onFocusComposer={onFocusComposer}
      />,
    );
    expect(onFocusComposer).toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toContain("Queue cleared");
  });

  it("preserves unsaved inline edit text with Copy and Dismiss when SSE dispatches or removes the item", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const item1 = makeItem("q1", "Original prompt");
    const baseProps = {
      onUpdateItem: vi.fn().mockResolvedValue(undefined),
      onDeleteItem: vi.fn().mockResolvedValue(undefined),
      onReorderItems: vi.fn().mockResolvedValue(undefined),
      onResumeQueue: vi.fn().mockResolvedValue(undefined),
      onClearQueue: vi.fn().mockResolvedValue(undefined),
    };

    const { rerender } = render(
      <SessionQueueTray queue={makeQueue([item1])} {...baseProps} />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Edit queued message 1" }),
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "Edit queued message 1" }),
      { target: { value: "My carefully revised prompt" } },
    );

    // SSE removes q1 (e.g. dispatched by host) while user is editing it.
    rerender(
      <SessionQueueTray
        queue={makeQueue([], { revision: 2 })}
        {...baseProps}
      />,
    );

    const preserved = screen.getByTestId("queue-preserved-edit");
    expect(preserved.textContent).toContain("My carefully revised prompt");

    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("My carefully revised prompt"),
    );
    expect(screen.getByText("Copied")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByTestId("queue-preserved-edit")).toBeNull();
  });

  it("renders paused banner with Continue (Host) / Start next (Codex) and deliveryUncertain Dismiss / Send again actions", async () => {
    const onDeleteItem = vi.fn().mockResolvedValue(undefined);
    const onResumeQueue = vi.fn().mockResolvedValue(undefined);
    const baseProps = {
      onUpdateItem: vi.fn().mockResolvedValue(undefined),
      onDeleteItem,
      onReorderItems: vi.fn().mockResolvedValue(undefined),
      onResumeQueue,
      onClearQueue: vi.fn().mockResolvedValue(undefined),
    };

    // 1. Paused Host queue -> Continue button + aria-live announcement on transition.
    const { rerender } = render(
      <SessionQueueTray
        queue={makeQueue([makeItem("q1", "Run tests")], {
          paused: false,
          canResume: false,
        })}
        {...baseProps}
      />,
    );
    rerender(
      <SessionQueueTray
        queue={makeQueue([makeItem("q1", "Run tests")], {
          revision: 2,
          paused: true,
          pauseReason: "turn_failed",
          lastError: "Model overloaded",
          canResume: true,
        })}
        {...baseProps}
      />,
    );
    expect(screen.getByTestId("queue-paused-banner").textContent).toContain(
      "Model overloaded",
    );
    expect(
      screen
        .getAllByRole("status")
        .some((el) => el.textContent?.includes("Queue paused")),
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(onResumeQueue).toHaveBeenCalledWith(undefined));

    // 2. Native Codex cold queue -> "Start next" button and Codex badge.
    rerender(
      <SessionQueueTray
        queue={makeQueue([makeItem("cx1", "Codex queued")], {
          sessionId: "codex:t1",
          backend: "native",
          revision: 1,
          paused: true,
          pauseReason: "native_resumes_on_load",
          canResume: true,
          canEnqueue: false,
        })}
        {...baseProps}
      />,
    );
    expect(screen.getByText(/· Codex queue/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Start next" })).toBeTruthy();

    // 3. deliveryUncertain head -> shows Dismiss + Send again (with confirmUncertainHead & expectedUncertainItemId), hides generic Continue.
    rerender(
      <SessionQueueTray
        queue={makeQueue(
          [makeItem("q-unc", "Maybe sent", { deliveryUncertain: true })],
          {
            sessionId: "claude:s2",
            backend: "host",
            revision: 1,
            paused: true,
            pauseReason: "delivery_uncertain",
            canResume: true,
          },
        )}
        {...baseProps}
      />,
    );
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Send again" }));
    await waitFor(() =>
      expect(onResumeQueue).toHaveBeenLastCalledWith({
        confirmUncertainHead: true,
        expectedUncertainItemId: "q-unc",
      }),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    });
    expect(onDeleteItem).toHaveBeenCalledWith("q-unc");
  });

  it("handles missing clipboard cleanly, avoids spurious preservedEdit on intentional Clear/Delete, and avoids duplicate Queue resumed announcements", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
    });

    const item1 = makeItem("q1", "Editable item");
    const item2 = makeItem("q2", "Second item");
    let currentQueue = makeQueue([item1, item2], {
      paused: true,
      canResume: true,
    });
    let rerenderFn!: (ui: React.ReactElement) => void;

    const onClearQueue = vi.fn().mockImplementation(async () => {
      // Simulate parent synchronously updating queue BEFORE onClearQueue resolves.
      currentQueue = makeQueue([], { revision: 2 });
      rerenderFn(buildEl());
    });
    const onResumeQueue = vi.fn().mockImplementation(async () => {
      currentQueue = makeQueue([item1, item2], {
        revision: 3,
        paused: false,
        canResume: false,
      });
      rerenderFn(buildEl());
    });
    const onFocusComposer = vi.fn();

    const buildEl = () => (
      <SessionQueueTray
        queue={currentQueue}
        onUpdateItem={vi.fn().mockResolvedValue(undefined)}
        onDeleteItem={vi.fn().mockResolvedValue(undefined)}
        onReorderItems={vi.fn().mockResolvedValue(undefined)}
        onResumeQueue={onResumeQueue}
        onClearQueue={onClearQueue}
        onFocusComposer={onFocusComposer}
      />
    );

    const view = render(buildEl());
    rerenderFn = view.rerender;

    // 1. Resume paused queue -> "Queue resumed" announced ONCE (no duplicate seq bump).
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    });
    const liveEl = document.querySelector("[aria-live='polite']")!;
    expect(liveEl.textContent).toBe("Queue resumed");
    const firstKey = liveEl.querySelector("span")?.textContent;
    expect(firstKey).toBe("Queue resumed");

    // 2. Intentional Clear while inline editing MUST NOT show preservedEdit banner,
    //    AND restores focus to composer even when queue updated synchronously inside onClearQueue.
    fireEvent.click(
      screen.getByRole("button", { name: "Edit queued message 1" }),
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "Edit queued message 1" }),
      { target: { value: "Unsaved draft" } },
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    });
    expect(screen.queryByTestId("queue-preserved-edit")).toBeNull();
    expect(onFocusComposer).toHaveBeenCalledTimes(1);

    // 3. When SSE removes an edited item and navigator.clipboard is missing,
    //    clicking Copy shows an error alert and does NOT mark Copied!
    currentQueue = makeQueue([item1], { revision: 4 });
    view.rerender(buildEl());
    fireEvent.click(
      screen.getByRole("button", { name: "Edit queued message 1" }),
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "Edit queued message 1" }),
      { target: { value: "Need to copy safely" } },
    );
    currentQueue = makeQueue([], { revision: 5 });
    view.rerender(buildEl());
    expect(screen.getByTestId("queue-preserved-edit")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    });
    expect(screen.queryByText("Copied")).toBeNull();
    expect(screen.getByText("Could not copy text to clipboard.")).toBeTruthy();
  });

  it("retains reorder focus across intermediate busy SSE frames and resets selfMutatingEditRef cleanly", async () => {
    const item1 = makeItem("q1", "First");
    const item2 = makeItem("q2", "Second");
    const item3 = makeItem("q3", "Third");

    let resolveReorder!: () => void;
    const onReorderItems = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveReorder = resolve;
        }),
    );
    const baseProps = {
      onUpdateItem: vi.fn().mockResolvedValue(undefined),
      onDeleteItem: vi.fn().mockResolvedValue(undefined),
      onReorderItems,
      onResumeQueue: vi.fn().mockResolvedValue(undefined),
      onClearQueue: vi.fn().mockResolvedValue(undefined),
    };

    const { rerender } = render(
      <SessionQueueTray
        queue={makeQueue([item1, item2, item3], { revision: 1 })}
        {...baseProps}
      />,
    );

    // Start moving item 2 up (q2 -> index 0, expectedOrder = ["q2", "q1", "q3"]).
    fireEvent.click(
      screen.getByRole("button", { name: "Move queued message 2 up" }),
    );
    await waitFor(() =>
      expect(onReorderItems).toHaveBeenCalledWith(["q2", "q1", "q3"]),
    );

    // While busyAction is STILL active (move button disabled), an intermediate SSE frame
    // arrives with the old order (or even the new order while controls are still disabled).
    rerender(
      <SessionQueueTray
        queue={makeQueue([item1, item2, item3], { revision: 2 })}
        {...baseProps}
      />,
    );
    rerender(
      <SessionQueueTray
        queue={makeQueue([item2, item1, item3], { revision: 3 })}
        {...baseProps}
      />,
    );
    const downBtnWhileBusy = screen.getByRole("button", {
      name: "Move queued message 1 down",
    }) as HTMLButtonElement;
    expect(downBtnWhileBusy.disabled).toBe(true);

    // Now the reorder request resolves -> busyAction clears -> pendingFocusRef MUST still be intact
    // and focus the re-enabled down button!
    await act(async () => {
      resolveReorder();
    });
    expect(
      (
        screen.getByRole("button", {
          name: "Move queued message 1 down",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Move queued message 1 down" }),
    );

    // Verify selfMutatingEditRef does not leak across session switches or blocked actions:
    // switch to another session, edit its item, and let SSE remove it -> preservedEdit MUST show!
    const otherItem = makeItem("other-1", "Other session prompt");
    rerender(
      <SessionQueueTray
        queue={makeQueue([otherItem], {
          sessionId: "claude:s-other",
          revision: 1,
        })}
        {...baseProps}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Edit queued message 1" }),
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "Edit queued message 1" }),
      { target: { value: "Edited in other session" } },
    );
    rerender(
      <SessionQueueTray
        queue={makeQueue([], { sessionId: "claude:s-other", revision: 2 })}
        {...baseProps}
      />,
    );
    expect(screen.getByTestId("queue-preserved-edit").textContent).toContain(
      "Edited in other session",
    );

    // Round 3 hardening: if Clear is in-flight on session A and the user switches
    // to session B and starts editing an item there, session A's Clear settling
    // MUST NOT erase session B's inline edit draft!
    let resolveClearA!: () => void;
    const onClearSlow = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveClearA = resolve;
        }),
    );
    const propsSlowClear = {
      ...baseProps,
      onClearQueue: onClearSlow,
    };
    rerender(
      <SessionQueueTray
        queue={makeQueue([makeItem("a1", "Session A item")], {
          sessionId: "claude:sess-a",
          revision: 1,
        })}
        {...propsSlowClear}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(onClearSlow).toHaveBeenCalledTimes(1));

    // Switch to session B BEFORE session A's Clear resolves and begin editing!
    rerender(
      <SessionQueueTray
        queue={makeQueue([makeItem("b1", "Session B item")], {
          sessionId: "claude:sess-b",
          revision: 1,
        })}
        {...propsSlowClear}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Edit queued message 1" }),
    );
    const bEditBox = screen.getByRole("textbox", {
      name: "Edit queued message 1",
    }) as HTMLTextAreaElement;
    fireEvent.change(bEditBox, {
      target: { value: "Session B unsaved draft" },
    });

    // Now session A's Clear resolves -> Session B's inline editor MUST remain intact!
    await act(async () => {
      resolveClearA();
    });
    expect(
      (
        screen.getByRole("textbox", {
          name: "Edit queued message 1",
        }) as HTMLTextAreaElement
      ).value,
    ).toBe("Session B unsaved draft");
  });

  it("disables the inline edit textarea while Save is in flight so keystrokes cannot be lost", async () => {
    let resolveUpdate!: () => void;
    const onUpdateItem = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveUpdate = resolve;
        }),
    );

    render(
      <SessionQueueTray
        queue={makeQueue([makeItem("q1", "Original prompt")])}
        onUpdateItem={onUpdateItem}
        onDeleteItem={vi.fn().mockResolvedValue(undefined)}
        onReorderItems={vi.fn().mockResolvedValue(undefined)}
        onResumeQueue={vi.fn().mockResolvedValue(undefined)}
        onClearQueue={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Edit queued message 1" }),
    );
    const editBox = screen.getByRole("textbox", {
      name: "Edit queued message 1",
    }) as HTMLTextAreaElement;
    fireEvent.change(editBox, { target: { value: "Updated prompt" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(onUpdateItem).toHaveBeenCalledWith("q1", "Updated prompt"),
    );
    expect(editBox.disabled).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    await act(async () => {
      resolveUpdate();
    });
    expect(
      screen.queryByRole("textbox", { name: "Edit queued message 1" }),
    ).toBeNull();
  });

  it("vertically centers the queue index badge with the message text and action buttons", () => {
    const { container } = render(
      <SessionQueueTray
        queue={makeQueue([
          makeItem("q1", "Single line queued prompt"),
          makeItem("q2", "First line\nSecond line", {
            attachmentSummary: "1 image attachment",
          }),
        ])}
        onUpdateItem={vi.fn().mockResolvedValue(undefined)}
        onDeleteItem={vi.fn().mockResolvedValue(undefined)}
        onReorderItems={vi.fn().mockResolvedValue(undefined)}
        onResumeQueue={vi.fn().mockResolvedValue(undefined)}
        onClearQueue={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    for (const [id, expectedIndex] of [
      ["q1", "1"],
      ["q2", "2"],
    ] as const) {
      const row = container.querySelector(`[data-queue-item-id="${id}"] > div`);
      expect(row?.className).toContain("items-center");
      expect(row?.className).not.toContain("items-start");

      const badge = row?.querySelector("span");
      expect(badge?.textContent).toBe(expectedIndex);
      expect(badge?.className).not.toContain("mt-0.5");
    }
  });
});
