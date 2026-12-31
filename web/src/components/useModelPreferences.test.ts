import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import * as api from "../api";
import type { ModelChoice, ModelPreferences } from "../types";
import { useModelPreferences } from "./useModelPreferences";

it("serializes consecutive edits and reads the primary again for the next draft", async () => {
  const neon = { model: "gemini-4-neon" };
  const high = { ...neon, effort: "high" };
  let finish!: (value: ModelChoice) => void;
  const first = new Promise<ModelChoice>((resolve) => {
    finish = resolve;
  });
  const save = vi
    .spyOn(api, "saveModelPreference")
    .mockReturnValueOnce(first)
    .mockResolvedValueOnce(high);
  const read = vi
    .spyOn(api, "fetchModelPreferences")
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce({ antigravity: high });
  const { result, rerender, unmount } = renderHook(
    (open: boolean) => useModelPreferences(open, "primary"),
    { initialProps: true },
  );
  await waitFor(() => expect(result.current.choices).toEqual({}));
  act(() => {
    result.current.remember("antigravity", neon);
    result.current.remember("antigravity", high);
  });
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  expect(result.current.choices).toEqual({ antigravity: high });
  rerender(false);
  rerender(true);
  expect(read).toHaveBeenCalledTimes(1);
  await act(async () => finish(neon));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  expect(save).toHaveBeenNthCalledWith(2, "antigravity", high);
  expect(result.current.choices).toEqual({ antigravity: high });
  unmount();
});

it("keeps an explicit choice when a slow read resolves and reports a failed save", async () => {
  let complete!: (value: ModelPreferences) => void;
  vi.spyOn(api, "fetchModelPreferences").mockImplementation(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  const save = vi
    .spyOn(api, "saveModelPreference")
    .mockRejectedValue(new Error("read only"));
  const { result, unmount } = renderHook(() =>
    useModelPreferences(true, "primary"),
  );
  await waitFor(() => expect(complete).toBeTypeOf("function"));
  expect(save).not.toHaveBeenCalled();
  const chosen = { model: "neon", effort: "high" };
  act(() => result.current.remember("antigravity", chosen));
  expect(result.current.choices).toBeNull();
  await act(async () =>
    complete({ antigravity: { model: "older" }, codex: { model: "other" } }),
  );
  await waitFor(() => expect(result.current.error).toMatch(/could not save/i));
  expect(result.current.choices).toEqual({
    antigravity: chosen,
    codex: { model: "other" },
  });
  save.mockResolvedValueOnce({ effort: "low" });
  await act(async () =>
    result.current.remember("antigravity", { effort: "low" }),
  );
  expect(result.current.error).toMatch(/could not save/i);
  act(() => result.current.dismissError());
  expect(result.current.error).toBe("");
  unmount();
});

it("merges a late successful model change with a newer effort-only edit", async () => {
  vi.spyOn(api, "fetchModelPreferences").mockResolvedValue({
    antigravity: { model: "old" },
  });
  const save = vi
    .spyOn(api, "saveModelPreference")
    .mockImplementation(async (_id, choice) => choice);
  const { result, unmount } = renderHook(() =>
    useModelPreferences(true, "primary"),
  );
  await waitFor(() => expect(result.current.choices).not.toBeNull());
  const first = result.current.beginChoice();
  await act(async () => {
    result.current.remember("antigravity", { effort: "low" });
    first("antigravity", { model: "neon", effort: "high" });
  });
  expect(save).toHaveBeenLastCalledWith("antigravity", {
    model: "neon",
    effort: "low",
  });
  expect(result.current.choices).toEqual({
    antigravity: { model: "old", effort: "low" },
  });
  unmount();
});

it("ignores an older session choice after a new selection or host switch", async () => {
  vi.spyOn(api, "fetchModelPreferences").mockResolvedValue({});
  const save = vi
    .spyOn(api, "saveModelPreference")
    .mockImplementation(async (_id, choice) => choice);
  const { result, rerender, unmount } = renderHook(
    (node: string) => useModelPreferences(true, node),
    { initialProps: "first" },
  );
  await waitFor(() => expect(result.current.choices).toEqual({}));
  const lateSession = result.current.beginChoice();
  const otherAgent = result.current.beginChoice();
  await act(async () => {
    result.current.remember("antigravity", { model: "neon" });
    lateSession("antigravity", { model: "older" });
    otherAgent("codex", { model: "other" });
  });
  expect(save).toHaveBeenCalledTimes(2);
  expect(save).toHaveBeenNthCalledWith(1, "antigravity", { model: "neon" });
  expect(save).toHaveBeenNthCalledWith(2, "codex", { model: "other" });
  expect(result.current.choices).toEqual({ antigravity: { model: "neon" } });
  const retired = result.current.beginChoice();
  rerender("second");
  await act(async () => retired("codex", { model: "retired" }));
  expect(save).toHaveBeenCalledTimes(2);
  unmount();
});
