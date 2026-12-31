import { describe, expect, it } from "vitest";

import type { UnifiedEvent } from "../types";
import { promptIndex } from "./promptIndex";

const user = (seq: number, turnId?: string, text = "same"): UnifiedEvent => ({
  seq,
  turnId,
  text,
  id: "again",
  type: "user_message",
  ts: "2026-12-15T00:00:00Z",
});
describe("Prompt navigation", () => {
  it("keeps every steering prompt even when IDs and previews repeat", () => {
    const prompts = promptIndex([
      user(1, "a"),
      user(2, "a"),
      user(3, "b", "  "),
      user(4),
      user(5),
    ]);
    expect(prompts.map((p) => [p.seq, p.turn])).toEqual([
      [1, 1],
      [2, 1],
      [3, 2],
      [4, 3],
      [5, 4],
    ]);
    expect(prompts.map((p) => p.occurrence)).toEqual([1, 2, 1, 1, 1]);
    expect(prompts[2].preview).toBe("Untitled prompt");
  });
  it("labels only loaded turns and bounds long previews", () => {
    expect(promptIndex([])).toEqual([]);
    expect(
      promptIndex([user(999, "t", "x".repeat(4000))])[0].preview.length,
    ).toBeLessThanOrEqual(240);
  });
});
