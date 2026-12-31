import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { TurnNavigator } from "./TurnNavigator";

afterEach(cleanup);
it("closes on reset and reopens with the current prompt after replay", () => {
  const p = {
    id: "1",
    seq: 5,
    turn: 1,
    occurrence: 1,
    ts: "2026-12-15T00:00:00Z",
    preview: "same",
  };
  const jump = vi.fn();
  const props = {
    prompts: [p, { ...p, id: "2", seq: 7, occurrence: 2, ts: "bad" }],
    current: () => 5,
    jump,
    remember: vi.fn(),
  };
  const { rerender } = render(<TurnNavigator {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "Turns" }));
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(
    screen.getByText("1.2").closest("button")?.querySelector("time"),
  ).toBeNull();
  rerender(<TurnNavigator {...props} prompts={[{ ...p, id: "changed" }]} />);
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Turns" }));
  rerender(<TurnNavigator {...props} prompts={[]} />);
  expect(screen.queryByRole("dialog")).toBeNull();
  rerender(<TurnNavigator {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "Turns" }));
  fireEvent.click(screen.getByRole("button", { name: "Next prompt" }));
  expect(jump).toHaveBeenCalledWith(props.prompts[1]);
});
