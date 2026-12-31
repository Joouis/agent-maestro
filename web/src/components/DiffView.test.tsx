import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { extractToolStepDiff, parseUnifiedDiff } from "../utils/diff";
import { DiffView } from "./DiffView";

describe("DiffView", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders truthful headers, gutters, +/- stats, selectable signs, and uses zero <table> elements", () => {
    const parsed = parseUnifiedDiff(
      [
        "--- a/src/demo.ts",
        "+++ b/src/demo.ts",
        "@@ -1,2 +1,2 @@",
        "-const a = 1;",
        "+const a = 2;",
        " const b = 3;",
      ].join("\n"),
    )!;

    const { container } = render(<DiffView diff={parsed} />);
    expect(container.querySelector("table")).toBeNull();
    expect(screen.getByTestId("diff-file-header").textContent).toContain(
      "src/demo.ts",
    );
    expect(screen.getByTestId("diff-file-stats").textContent).toContain("+1");
    expect(screen.getByTestId("diff-file-stats").textContent).toContain("-1");

    const delRow = container.querySelector('[data-diff-kind="del"]');
    expect(delRow?.textContent).toContain("-const a = 1;");
  });

  it("omits +N/-M stats and gutters on Write/replace_all/snippet previews", () => {
    const parsed = extractToolStepDiff({
      name: "Edit",
      toolKind: "file_edit",
      input: {
        file_path: "src/app.ts",
        old_string: "foo",
        new_string: "bar",
        replace_all: true,
      },
    })!;

    render(<DiffView diff={parsed} />);
    expect(screen.queryByTestId("diff-file-stats")).toBeNull();
    expect(screen.getByTestId("diff-file-header").textContent).toContain(
      "replace all",
    );
  });

  it("collapses large diffs (>120 lines) to 80 lines and expands on click", () => {
    const bigContent = Array.from(
      { length: 150 },
      (_, i) => `line-${i + 1}`,
    ).join("\n");
    const parsed = extractToolStepDiff({
      name: "create",
      toolKind: "file_edit",
      input: { path: "big.txt", file_text: bigContent },
    })!;

    const { container } = render(<DiffView diff={parsed} />);
    expect(container.querySelectorAll('[data-diff-kind="add"]').length).toBe(
      80,
    );
    const toggle = screen.getByTestId("diff-expand-all");
    expect(toggle.textContent).toContain("Show all 150 lines");

    fireEvent.click(toggle);
    expect(container.querySelectorAll('[data-diff-kind="add"]').length).toBe(
      150,
    );
    expect(toggle.textContent).toContain("Collapse diff");
  });

  it("copies unified diff text when Copy button is clicked", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const parsed = extractToolStepDiff({
      name: "Edit",
      toolKind: "file_edit",
      input: { file_path: "a.ts", old_string: "x", new_string: "y" },
    })!;
    render(<DiffView diff={parsed} />);

    fireEvent.click(screen.getByTestId("diff-copy-button"));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        "--- a/a.ts\n+++ b/a.ts\n-x\n+y\n",
      );
    });
  });

  it("keeps standard spacing by default and applies compact styling only when requested", () => {
    const parsed = extractToolStepDiff({
      name: "Edit",
      toolKind: "file_edit",
      input: { file_path: "a.ts", old_string: "x", new_string: "y" },
    })!;

    const { rerender } = render(<DiffView diff={parsed} />);
    const standard = screen.getByTestId("diff-view");
    expect(standard.hasAttribute("data-compact")).toBe(false);
    expect(standard.className).toContain("my-2");
    const standardToggle = screen.getByRole("button", { name: /a\.ts/ });
    expect(standardToggle.className).toContain("min-h-11");
    expect(standardToggle.className).toContain("pointer-fine:min-h-9");
    expect(screen.getByTestId("diff-copy-button").className).toContain(
      "size-11",
    );

    rerender(<DiffView diff={parsed} compact />);
    const compact = screen.getByTestId("diff-view");
    expect(compact.hasAttribute("data-compact")).toBe(true);
    expect(compact.className).toContain("my-1.5");
    const compactToggle = screen.getByRole("button", { name: /a\.ts/ });
    expect(compactToggle.className).toContain("min-h-8");
    expect(compactToggle.className).toContain("pointer-fine:min-h-7");
    expect(screen.getByTestId("diff-copy-button").className).toContain(
      "size-8",
    );
    expect(screen.getByTestId("diff-copy-button").className).toContain(
      "pointer-fine:size-7",
    );
  });
});
