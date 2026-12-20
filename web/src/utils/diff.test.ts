import { describe, expect, it } from "vitest";

import { buildTranscriptBlocks } from "../components/TranscriptItem";
import type { UnifiedEvent } from "../types";
import {
  MAX_BATCH_EDITS,
  MAX_DIFF_FILES,
  MAX_DIFF_INPUT_CHARS,
  MAX_TOTAL_RENDER_LINES,
  computeLineDiff,
  extractToolStepDiff,
  formatParsedDiffForCopy,
  parseCodexApplyPatch,
  parseFencedDiff,
  parseUnifiedDiff,
  splitDiffLines,
} from "./diff";

describe("diff utilities", () => {
  it("splitDiffLines handles empty strings, CRLF, and preserves intentional trailing blank lines", () => {
    expect(splitDiffLines("")).toEqual([]);
    expect(splitDiffLines("a\r\nb\r\n")).toEqual(["a", "b"]);
    expect(splitDiffLines("a\n\n")).toEqual(["a", ""]);
    expect(splitDiffLines("\n")).toEqual([""]);
  });

  it("computeLineDiff preserves trailing-newline additions and removals", () => {
    const addedNl = computeLineDiff("return x;", "return x;\n");
    expect(addedNl.additions).toBe(1);
    expect(addedNl.deletions).toBe(0);
    expect(addedNl.lines).toEqual([
      { kind: "context", text: "return x;" },
      { kind: "add", text: "" },
    ]);

    const removedNl = computeLineDiff("return x;\n", "return x;");
    expect(removedNl.additions).toBe(0);
    expect(removedNl.deletions).toBe(1);
    expect(removedNl.lines).toEqual([
      { kind: "context", text: "return x;" },
      { kind: "del", text: "" },
    ]);

    // When both sides end with a single newline, avoid spurious trailing empty context lines.
    const unchanged = computeLineDiff("return x;\n", "return x;\n");
    expect(unchanged.lines).toEqual([]);

    // Pure insertion/deletion of a newline-terminated line counts as one line, not two.
    const insertedLine = computeLineDiff("", "return x;\n");
    expect(insertedLine.additions).toBe(1);
    expect(insertedLine.lines).toEqual([{ kind: "add", text: "return x;" }]);
  });

  it("parses multi-file unified diffs with accurate line numbers, rename/add/delete statuses, and hunk-count verification", () => {
    const patch = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -10,3 +10,4 @@ function greet() {",
      " const x = 1;",
      "-const y = 2;",
      "+const y = 3;",
      "+const z = 4;",
      " return x + y;",
      "diff --git a/src/new.ts b/src/new.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/new.ts",
      "@@ -0,0 +1,2 @@",
      "+export const a = 1;",
      "+export const b = 2;",
      "diff --git a/src/old.ts b/src/renamed.ts",
      "rename from src/old.ts",
      "rename to src/renamed.ts",
    ].join("\n");

    const parsed = parseUnifiedDiff(patch);
    expect(parsed).not.toBeNull();
    expect(parsed!.files).toHaveLength(3);
    expect(parsed!.hasExactTotalStats).toBe(true);
    expect(parsed!.totalAdditions).toBe(4);
    expect(parsed!.totalDeletions).toBe(1);

    const [a, n, r] = parsed!.files;
    expect(a.path).toBe("src/a.ts");
    expect(a.status).toBe("modified");
    expect(a.hasLineNumbers).toBe(true);
    expect(a.hasExactDiffStats).toBe(true);
    expect(a.lines[1]).toEqual({
      kind: "context",
      text: "const x = 1;",
      oldLine: 10,
      newLine: 10,
    });
    expect(a.lines[2]).toEqual({
      kind: "del",
      text: "const y = 2;",
      oldLine: 11,
    });
    expect(a.lines[3]).toEqual({
      kind: "add",
      text: "const y = 3;",
      newLine: 11,
    });

    expect(n.status).toBe("added");
    expect(n.additions).toBe(2);
    expect(r.status).toBe("renamed");
    expect(r.oldPath).toBe("src/old.ts");
    expect(r.path).toBe("src/renamed.ts");
  });

  it("suppresses hasExactDiffStats when a unified hunk terminates early before satisfying declared counts", () => {
    const truncatedHunk = [
      "--- a/foo.ts",
      "+++ b/foo.ts",
      "@@ -1,5 +1,6 @@",
      " line1",
      "-line2",
      "+line2b",
    ].join("\n");

    const parsed = parseUnifiedDiff(truncatedHunk);
    expect(parsed).not.toBeNull();
    expect(parsed!.files[0].hasExactDiffStats).toBe(false);
    expect(parsed!.hasExactTotalStats).toBe(false);
  });

  it("enforces strict headerless rules for Markdown fences and rejects plain bullet lists", () => {
    const bulletList = "- first item\n- second item\n- third item";
    expect(parseFencedDiff(bulletList)).toBeNull();

    const headerless = " const a = 1;\n-const b = 2;\n+const b = 3;";
    expect(parseUnifiedDiff(headerless, { allowHeaderless: false })).toBeNull();
    const fenced = parseFencedDiff(headerless);
    expect(fenced).not.toBeNull();
    expect(fenced!.files[0].hasLineNumbers).toBe(false);
    expect(fenced!.files[0].additions).toBe(1);
    expect(fenced!.files[0].deletions).toBe(1);
  });

  it("parses Codex apply_patch (Update, Move to, Add, Delete, End of File, bare @@, heredoc, streaming unclosed)", () => {
    const fullPatch = [
      "apply_patch <<'EOF'",
      "*** Begin Patch",
      "*** Update File: src/app.ts",
      "*** Move to: src/app2.ts",
      "@@",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
      "*** End of File",
      "*** Add File: src/fresh.ts",
      "+export const fresh = true;",
      "*** Delete File: src/obsolete.ts",
      "*** End Patch",
      "EOF",
    ].join("\r\n");

    const parsed = parseCodexApplyPatch(fullPatch);
    expect(parsed).not.toBeNull();
    expect(parsed!.files).toHaveLength(3);
    expect(parsed!.files[0].status).toBe("renamed");
    expect(parsed!.files[0].oldPath).toBe("src/app.ts");
    expect(parsed!.files[0].path).toBe("src/app2.ts");
    expect(parsed!.files[0].hasLineNumbers).toBe(false);
    expect(parsed!.files[0].hasExactDiffStats).toBe(true);

    expect(parsed!.files[1].status).toBe("added");
    expect(parsed!.files[1].hasLineNumbers).toBe(true);
    expect(parsed!.files[1].lines[0].newLine).toBe(1);

    // Contentless delete suppresses exact stats.
    expect(parsed!.files[2].status).toBe("deleted");
    expect(parsed!.files[2].hasExactDiffStats).toBe(false);

    // Missing *** End Patch marks truncated and suppresses exact totals.
    const unclosed = "*** Begin Patch\n*** Update File: a.ts\n@@\n-x\n+y";
    const parsedUnclosed = parseCodexApplyPatch(unclosed);
    expect(parsedUnclosed).not.toBeNull();
    expect(parsedUnclosed!.truncated).toBe(true);
    expect(parsedUnclosed!.files[0].hasExactDiffStats).toBe(false);
  });

  it("extracts diffs across all 4 agent driver payload shapes truthfully and fails closed for unrelated tools", () => {
    // 1. Codex shell-wrapped argv array with apply_patch heredoc
    const codexShell = extractToolStepDiff({
      name: "shell",
      toolKind: "command",
      input: {
        command: [
          "/bin/bash",
          "-lc",
          "apply_patch <<'EOF'\n*** Begin Patch\n*** Update File: x.ts\n@@\n-old\n+new\n*** End Patch\nEOF",
        ],
      },
    });
    expect(codexShell?.files[0].path).toBe("x.ts");
    expect(codexShell?.files[0].additions).toBe(1);

    // Unrelated MCP tool named edit_issue must fail closed even if output contains `@@`.
    const unrelatedMcp = extractToolStepDiff({
      name: "mcp__github__edit_issue",
      toolKind: "file_edit",
      input: { issue_number: 42, body: "updated" },
      output: "@@ -1,1 +1,1 @@\n-a\n+b",
    });
    expect(unrelatedMcp).toBeNull();

    // 2. Claude Edit (single + replace_all), MultiEdit (even with toolKind="other"), Write, NotebookEdit
    const claudeEdit = extractToolStepDiff({
      name: "Edit",
      toolKind: "file_edit",
      input: {
        file_path: "/repo/a.ts",
        old_string: "foo",
        new_string: "bar",
        replace_all: true,
      },
    });
    expect(claudeEdit?.files[0].hasLineNumbers).toBe(false);
    expect(claudeEdit?.files[0].hasExactDiffStats).toBe(false);
    expect(claudeEdit?.files[0].badgeNote).toBe("replace all");

    const claudeMulti = extractToolStepDiff({
      name: "MultiEdit",
      toolKind: "other",
      input: {
        file_path: "/repo/b.ts",
        edits: [
          { old_string: "a", new_string: "b" },
          { old_string: "c", new_string: "d" },
        ],
      },
    });
    expect(claudeMulti?.files[0].hasExactDiffStats).toBe(false);
    expect(claudeMulti?.files[0].hasLineNumbers).toBe(false);
    expect(claudeMulti?.files[0].lines.some((l) => l.kind === "hunk")).toBe(
      true,
    );

    const claudeWrite = extractToolStepDiff({
      name: "Write",
      toolKind: "file_edit",
      input: { file_path: "/repo/c.ts", content: "line1\nline2\n" },
    });
    expect(claudeWrite?.files[0].status).toBe("write");
    expect(claudeWrite?.files[0].hasExactDiffStats).toBe(false);
    expect(claudeWrite?.files[0].hasLineNumbers).toBe(true);

    const claudeNbDelete = extractToolStepDiff({
      name: "NotebookEdit",
      toolKind: "file_edit",
      input: {
        notebook_path: "/repo/nb.ipynb",
        new_source: "",
        edit_mode: "delete",
      },
    });
    expect(claudeNbDelete?.files[0].status).toBe("cell_edit");
    expect(claudeNbDelete?.files[0].badgeNote).toBe("delete cell");
    expect(claudeNbDelete?.files[0].hasExactDiffStats).toBe(false);

    // 3. Copilot JSON-string arguments & str_replace_editor
    const copilotJsonStr = extractToolStepDiff({
      name: "edit",
      toolKind: "file_edit",
      input: JSON.stringify({
        path: "src/cop.ts",
        old_str: "x = 1",
        new_str: "x = 2",
      }),
    });
    expect(copilotJsonStr?.files[0].path).toBe("src/cop.ts");
    expect(copilotJsonStr?.files[0].hasExactDiffStats).toBe(true);
    expect(copilotJsonStr?.files[0].hasLineNumbers).toBe(false);

    const copilotInsert = extractToolStepDiff({
      name: "str_replace_editor",
      toolKind: "file_edit",
      input: {
        command: "insert",
        path: "src/cop.ts",
        insert_line: 12,
        new_str: "console.log('hi');",
      },
    });
    expect(copilotInsert?.files[0].badgeNote).toBe("insert at L12");

    // 4. Antigravity write_file stringified booleans + JSON-decoded Content + edit_file
    const agyOverwrite = extractToolStepDiff({
      name: "write_file",
      toolKind: "file_edit",
      input: {
        Path: "/repo/cfg.json",
        Content: { port: 23333 },
        Overwrite: "true",
      },
    });
    expect(agyOverwrite?.files[0].status).toBe("write");
    expect(agyOverwrite?.files[0].badgeNote).toBe("formatted JSON preview");
    expect(agyOverwrite?.files[0].hasExactDiffStats).toBe(false);
    expect(agyOverwrite?.files[0].hasLineNumbers).toBe(false);

    const agyAppend = extractToolStepDiff({
      name: "write_file",
      toolKind: "file_edit",
      input: { Path: "/repo/log.txt", Content: "next line\n", Append: "true" },
    });
    expect(agyAppend?.files[0].status).toBe("append");
    expect(agyAppend?.files[0].hasExactDiffStats).toBe(false);
    expect(agyAppend?.files[0].hasLineNumbers).toBe(false);

    const agyMultiReplace = extractToolStepDiff({
      name: "multi_replace_file_content",
      toolKind: "file_edit",
      input: {
        TargetFile: "/repo/app.ts",
        ReplacementChunks: [
          { TargetContent: "v1", ReplacementContent: "v2" },
          { TargetContent: "v3", ReplacementContent: "v4" },
        ],
      },
    });
    expect(agyMultiReplace?.files[0].path).toBe("/repo/app.ts");
    expect(agyMultiReplace?.files[0].hasExactDiffStats).toBe(false);
  });

  it("enforces aggregate DoS budgets (batch edits, input chars, files, rendered rows, LCS cells)", () => {
    // Batch edits cap (> MAX_BATCH_EDITS empty edits)
    const hugeBatch = Array.from({ length: MAX_BATCH_EDITS + 50 }, (_, i) =>
      i === 0
        ? { old_string: "a", new_string: "b" }
        : { old_string: "", new_string: "" },
    );
    const batchDiff = extractToolStepDiff({
      name: "MultiEdit",
      toolKind: "file_edit",
      input: { file_path: "big.ts", edits: hugeBatch },
    });
    expect(batchDiff?.truncated).toBe(true);
    expect(batchDiff?.hasExactTotalStats).toBe(false);

    // Input char cap
    const giantContent = `${"a".repeat(200)}\n`.repeat(
      Math.ceil(MAX_DIFF_INPUT_CHARS / 200) + 10,
    );
    const giantDiff = extractToolStepDiff({
      name: "create",
      toolKind: "file_edit",
      input: { path: "giant.txt", file_text: giantContent },
    });
    expect(giantDiff?.truncated).toBe(true);
    expect(giantDiff!.files[0].lines.length).toBeLessThanOrEqual(
      MAX_TOTAL_RENDER_LINES,
    );

    // Multi-file cap
    const manyFiles = Array.from(
      { length: MAX_DIFF_FILES + 10 },
      (_, i) => `*** Add File: f${i}.ts\n+const x = ${i};`,
    ).join("\n");
    const manyParsed = parseCodexApplyPatch(
      `*** Begin Patch\n${manyFiles}\n*** End Patch`,
    );
    expect(manyParsed!.files.length).toBe(MAX_DIFF_FILES);
    expect(manyParsed!.truncated).toBe(true);

    // Bounded LCS falls back cleanly to O(N) block diff without throwing AND
    // marks exact=false so single-chunk stats are suppressed when approximate.
    const oldBig = Array.from({ length: 505 }, (_, i) =>
      i === 0 ? "old-first" : i === 504 ? "old-last" : `same-${i}`,
    ).join("\n");
    const newBig = Array.from({ length: 505 }, (_, i) =>
      i === 0 ? "new-first" : i === 504 ? "new-last" : `same-${i}`,
    ).join("\n");
    const lcs = computeLineDiff(oldBig, newBig);
    expect(lcs.exact).toBe(false);
    expect(lcs.additions).toBe(505);
    expect(lcs.deletions).toBe(505);
    const approxEdit = extractToolStepDiff({
      name: "Edit",
      toolKind: "file_edit",
      input: { file_path: "big.ts", old_string: oldBig, new_string: newBig },
    });
    expect(approxEdit).not.toBeNull();
    expect(approxEdit!.files[0].hasExactDiffStats).toBe(false);
    expect(approxEdit!.hasExactTotalStats).toBe(false);

    // Oversized Copilot JSON-string argument falls back safely to null (Raw view).
    const giantJsonArg = `{"path":"a.ts","old_str":"a","new_str":"${"x".repeat(MAX_DIFF_INPUT_CHARS * 2 + 10)}"}`;
    expect(
      extractToolStepDiff({
        name: "edit",
        toolKind: "file_edit",
        input: giantJsonArg,
      }),
    ).toBeNull();

    // Oversized Antigravity JSON object Content uses bounded pretty-printer.
    const hugeObj: Record<string, string> = {};
    for (let i = 0; i < 4000; i++) {
      hugeObj[`key_${i}`] = "v".repeat(100);
    }
    const agyBigJson = extractToolStepDiff({
      name: "write_file",
      toolKind: "file_edit",
      input: { Path: "big.json", Content: hugeObj },
    });
    expect(agyBigJson?.truncated).toBe(true);
    expect(agyBigJson?.files[0].badgeNote).toBe("formatted JSON preview");
  });

  it("preserves exact stats on complete multi-file Codex patches and suppresses them when incomplete or on contentless Delete File", () => {
    const twoFileComplete = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "@@",
      "-oldA()",
      "+newA()",
      "*** Add File: src/b.ts",
      "+export const b = 1;",
      "*** End Patch",
    ].join("\n");
    const parsedComplete = parseCodexApplyPatch(twoFileComplete);
    expect(parsedComplete).not.toBeNull();
    expect(parsedComplete!.files).toHaveLength(2);
    expect(parsedComplete!.files[0].hasExactDiffStats).toBe(true);
    expect(parsedComplete!.files[1].hasExactDiffStats).toBe(true);
    expect(parsedComplete!.hasExactTotalStats).toBe(true);
    expect(parsedComplete!.totalAdditions).toBe(2);
    expect(parsedComplete!.totalDeletions).toBe(1);

    const twoFileIncomplete = twoFileComplete.replace("\n*** End Patch", "");
    const parsedIncomplete = parseCodexApplyPatch(twoFileIncomplete);
    expect(parsedIncomplete!.files[0].hasExactDiffStats).toBe(false);
    expect(parsedIncomplete!.files[1].hasExactDiffStats).toBe(false);
    expect(parsedIncomplete!.hasExactTotalStats).toBe(false);

    // Contentless Delete File followed by Update File suppresses exact stats on Delete only.
    const deleteThenUpdate = [
      "*** Begin Patch",
      "*** Delete File: src/gone.ts",
      "*** Update File: src/kept.ts",
      "@@",
      "-a",
      "+b",
      "*** End Patch",
    ].join("\n");
    const parsedDel = parseCodexApplyPatch(deleteThenUpdate);
    expect(parsedDel!.files[0].status).toBe("deleted");
    expect(parsedDel!.files[0].hasExactDiffStats).toBe(false);
    expect(parsedDel!.files[1].hasExactDiffStats).toBe(true);
    expect(parsedDel!.hasExactTotalStats).toBe(false);

    // Unified diff short hunk followed immediately by `--- `/`+++ ` advances cleanly.
    const shortHunkMulti = [
      "--- a/first.ts",
      "+++ b/first.ts",
      "@@ -1,5 +1,5 @@",
      "-old1",
      "+new1",
      "--- a/second.ts",
      "+++ b/second.ts",
      "@@ -1,1 +1,1 @@",
      "-old2",
      "+new2",
    ].join("\n");
    const parsedMulti = parseUnifiedDiff(shortHunkMulti);
    expect(parsedMulti!.files).toHaveLength(2);
    expect(parsedMulti!.files[0].hasExactDiffStats).toBe(false);
    expect(parsedMulti!.files[1].path).toBe("second.ts");
    expect(parsedMulti!.files[1].hasExactDiffStats).toBe(true);
    // Headered unified diff without `@@` hunk headers (e.g. copied snippet or model output)
    // still preserves lines cleanly instead of dropping them.
    const noHunkHeaderAdded = [
      "--- /dev/null",
      "+++ b/src/no-hunk.ts",
      "+const a = 1;",
      "+const b = 2;",
    ].join("\n");
    const parsedNoHunk = parseUnifiedDiff(noHunkHeaderAdded);
    expect(parsedNoHunk).not.toBeNull();
    expect(parsedNoHunk!.files[0].status).toBe("added");
    expect(parsedNoHunk!.files[0].additions).toBe(2);
    expect(parsedNoHunk!.files[0].lines).toHaveLength(2);
    expect(parsedNoHunk!.files[0].hasLineNumbers).toBe(false);

    // Symmetric char budget prevents oversized oldText from starving newText into false deletions.
    const sharedPrefix = `${"const keep = 1;\n".repeat(10_000)}`; // ~160 KB
    const symmetricEdit = extractToolStepDiff({
      name: "Edit",
      toolKind: "file_edit",
      input: {
        file_path: "src/huge.ts",
        old_string: `${sharedPrefix}const tail = 'old';\n`,
        new_string: `${sharedPrefix}const tail = 'new';\n`,
      },
    });
    // Both sides truncate identically at the half-budget boundary -> no spurious mass deletion.
    expect(symmetricEdit).toBeNull();

    // Non-apply_patch shell commands mentioning apply_patch + *** Begin Patch fail closed.
    expect(
      extractToolStepDiff({
        name: "shell",
        toolKind: "command",
        input: {
          command:
            "cat <<'EOF' > fixture.txt\napply_patch\n*** Begin Patch\n*** Add File: x.ts\n+1\n*** End Patch\nEOF",
        },
      }),
    ).toBeNull();

    // Unknown file_edit tool with `{ content }` and no path fails closed to Raw.
    expect(
      extractToolStepDiff({
        name: "custom_patch_note",
        toolKind: "file_edit",
        input: { content: "just a note" },
      }),
    ).toBeNull();
  });

  it("serializes ParsedDiff to clean unified diff text with valid numeric hunk headers on complete additions", () => {
    const parsed = extractToolStepDiff({
      name: "Edit",
      toolKind: "file_edit",
      input: {
        file_path: "src/index.ts",
        old_string: "a\nb",
        new_string: "a\nc",
      },
    });
    expect(parsed).not.toBeNull();
    const text = formatParsedDiffForCopy(parsed!);
    expect(text).toContain("--- a/src/index.ts");
    expect(text).toContain("+++ b/src/index.ts");
    expect(text).toContain(" a");
    expect(text).toContain("-b");
    expect(text).toContain("+c");

    // Active numeric hunk replacing `-- old` with `++ new` keeps both lines
    // intact instead of misparsing them as `--- `/`+++ ` file headers.
    const dashPlusEdit = [
      "--- a/sql.txt",
      "+++ b/sql.txt",
      "@@ -1,1 +1,1 @@",
      "--- old comment",
      "+++ new header",
    ].join("\n");
    const parsedDashPlus = parseUnifiedDiff(dashPlusEdit);
    expect(parsedDashPlus).not.toBeNull();
    expect(parsedDashPlus!.files).toHaveLength(1);
    expect(parsedDashPlus!.files[0].path).toBe("sql.txt");
    expect(parsedDashPlus!.files[0].deletions).toBe(1);
    expect(parsedDashPlus!.files[0].additions).toBe(1);
    expect(parsedDashPlus!.files[0].hasExactDiffStats).toBe(true);

    // Two-hunk diff where `-- old` -> `++ new` completes hunk 1 right before hunk 2
    // keeps both hunks on the same file with exact counts and lossless copy.
    const twoHunkDashPlus = [
      "--- a/sql.txt",
      "+++ b/sql.txt",
      "@@ -1,1 +1,1 @@",
      "--- old comment",
      "+++ new header",
      "@@ -10,1 +10,1 @@",
      "-keepOld",
      "+keepNew",
    ].join("\n");
    const parsedTwoHunk = parseUnifiedDiff(twoHunkDashPlus);
    expect(parsedTwoHunk).not.toBeNull();
    expect(parsedTwoHunk!.files).toHaveLength(1);
    expect(parsedTwoHunk!.files[0].path).toBe("sql.txt");
    expect(parsedTwoHunk!.files[0].deletions).toBe(2);
    expect(parsedTwoHunk!.files[0].additions).toBe(2);
    expect(parsedTwoHunk!.files[0].hasExactDiffStats).toBe(true);
    expect(formatParsedDiffForCopy(parsedTwoHunk!)).toBe(
      `${twoHunkDashPlus}\n`,
    );

    // Complete added file WITHOUT trailing LF emits `\ No newline at end of file`
    // so `git apply` preserves exact bytes (without silently appending `\n`).
    const addedNoLf = extractToolStepDiff({
      name: "create",
      toolKind: "file_edit",
      input: { path: "src/nolf.txt", file_text: "hello" },
    });
    expect(formatParsedDiffForCopy(addedNoLf!)).toBe(
      "--- /dev/null\n+++ b/src/nolf.txt\n@@ -0,0 +1,1 @@\n+hello\n\\ No newline at end of file\n",
    );

    // Headerless fenced diff deleting a `-- comment` line still renders as a diff.
    const sqlCommentFenced = parseFencedDiff(
      "--- old sql comment\n+-- new sql comment",
    );
    expect(sqlCommentFenced).not.toBeNull();
    expect(sqlCommentFenced!.files[0].deletions).toBe(1);
    expect(sqlCommentFenced!.files[0].additions).toBe(1);

    // Complete added file emits valid `@@ -0,0 +1,N @@` hunk + trailing LF so it is git-apply compatible.
    const added = extractToolStepDiff({
      name: "create",
      toolKind: "file_edit",
      input: { path: "src/fresh.ts", file_text: "line1\nline2\n" },
    });
    const addedCopy = formatParsedDiffForCopy(added!);
    expect(addedCopy).toBe(
      "--- /dev/null\n+++ b/src/fresh.ts\n@@ -0,0 +1,2 @@\n+line1\n+line2\n",
    );
    const reparsed = parseUnifiedDiff(addedCopy);
    expect(reparsed).not.toBeNull();
    expect(reparsed!.files[0].status).toBe("added");
    expect(reparsed!.files[0].additions).toBe(2);
    expect(reparsed!.files[0].hasExactDiffStats).toBe(true);

    // Multi-file formatParsedDiffForCopy output with blank line separators round-trips with exact stats.
    const multiCopied = formatParsedDiffForCopy({
      files: [
        ...reparsed!.files,
        {
          path: "src/second.ts",
          status: "added",
          hasExactDiffStats: true,
          hasLineNumbers: true,
          additions: 1,
          deletions: 0,
          lines: [{ kind: "add", text: "export const s = 2;", newLine: 1 }],
        },
      ],
      totalAdditions: 3,
      totalDeletions: 0,
      hasExactTotalStats: true,
    });
    const reparsedMulti = parseUnifiedDiff(multiCopied);
    expect(reparsedMulti).not.toBeNull();
    expect(reparsedMulti!.files).toHaveLength(2);
    expect(reparsedMulti!.hasExactTotalStats).toBe(true);
    expect(reparsedMulti!.totalAdditions).toBe(3);
  });

  it("pairs normalized events immutably through buildTranscriptBlocks -> extractToolStepDiff", () => {
    const events: UnifiedEvent[] = [
      {
        seq: 1,
        ts: "2026-12-11T10:00:00.000Z",
        type: "tool_call",
        callId: "c1",
        name: "edit_file",
        kind: "file_edit",
        input: { Path: "/repo/a.ts", Target: "old", Replacement: "new" },
        status: "running",
      },
    ];
    const blocks1 = buildTranscriptBlocks(events, true);
    const step1 =
      blocks1[0].kind === "work_log" ? blocks1[0].steps[0] : undefined;

    const events2: UnifiedEvent[] = [
      ...events,
      {
        seq: 2,
        ts: "2026-12-11T10:00:01.000Z",
        type: "tool_result",
        callId: "c1",
        output: "Made 1 replacement in /repo/a.ts",
        isError: false,
      },
    ];
    const blocks2 = buildTranscriptBlocks(events2, false);
    const step2 =
      blocks2[0].kind === "work_log" ? blocks2[0].steps[0] : undefined;

    expect(step1).not.toBe(step2);
    expect(step2?.kind).toBe("tool");
    if (step2?.kind === "tool") {
      const diff = extractToolStepDiff(step2);
      expect(diff?.files[0].path).toBe("/repo/a.ts");
      expect(diff?.files[0].additions).toBe(1);
      expect(diff?.files[0].deletions).toBe(1);
    }
  });
});
