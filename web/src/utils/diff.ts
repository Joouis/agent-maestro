import type { ToolKind } from "../types";

export const MAX_DIFF_INPUT_CHARS = 250_000;
export const MAX_BATCH_EDITS = 100;
export const MAX_DIFF_FILES = 64;
export const MAX_TOTAL_RENDER_LINES = 2_000;
export const MAX_LCS_LINES_PER_SIDE = 500;
export const MAX_TOTAL_LCS_CELLS = 250_000;
const CONTEXT_LINES = 3;

export type DiffLineKind = "context" | "add" | "del" | "hunk" | "meta";

export type DiffFileStatus =
  | "modified"
  | "added"
  | "deleted"
  | "renamed"
  | "write"
  | "append"
  | "cell_edit";

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface DiffFile {
  path: string;
  oldPath?: string;
  status: DiffFileStatus;
  /** True ONLY when payload establishes exact net file-level +/- counts. */
  hasExactDiffStats: boolean;
  /** True ONLY when absolute file line numbers are genuinely known. */
  hasLineNumbers: boolean;
  /** True when a complete whole-file payload has no trailing newline at EOF. */
  noTrailingNewline?: boolean;
  badgeNote?: string;
  additions: number;
  deletions: number;
  lines: DiffLine[];
  truncated?: boolean;
}

export interface ParsedDiff {
  files: DiffFile[];
  totalAdditions: number;
  totalDeletions: number;
  hasExactTotalStats: boolean;
  truncated?: boolean;
}

export interface ToolStepDiffInput {
  name: string;
  toolKind: ToolKind;
  input?: unknown;
  output?: string;
}

const EDIT_TOOL_ALLOWLIST = new Set([
  "apply_patch",
  "edit",
  "multiedit",
  "write",
  "notebookedit",
  "create",
  "str_replace_editor",
  "replace_string_in_file",
  "edit_file",
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function isTruthyFlag(value: unknown): boolean {
  if (value === true) {
    return true;
  }
  if (typeof value === "string") {
    return value.trim().toLowerCase() === "true";
  }
  return false;
}

export function isEditTool(name: string) {
  return EDIT_TOOL_ALLOWLIST.has(normalizeToolName(name));
}
export function normalizeToolName(name: string): string {
  const lower = name.trim().toLowerCase();
  const colonIdx = lower.lastIndexOf(":");
  const base = colonIdx >= 0 ? lower.slice(colonIdx + 1) : lower;
  return base;
}

/**
 * Splits text into lines safely: returns `[]` for `""` (never `[""]`),
 * normalizes CRLF -> LF, and removes at most ONE single trailing newline while
 * preserving intentional extra trailing blank lines.
 */
export function splitDiffLines(text: string): string[] {
  if (text.length === 0) {
    return [];
  }
  const normalized = text.replace(/\r\n?/g, "\n");
  const withoutSingleTrailing = normalized.endsWith("\n")
    ? normalized.slice(0, -1)
    : normalized;
  if (withoutSingleTrailing.length === 0) {
    return [""];
  }
  return withoutSingleTrailing.split("\n");
}

function boundInputText(
  text: string,
  budget: { charsRemaining: number },
): { text: string; truncated: boolean } {
  if (budget.charsRemaining <= 0) {
    return { text: "", truncated: text.length > 0 };
  }
  if (text.length <= budget.charsRemaining) {
    budget.charsRemaining -= text.length;
    return { text, truncated: false };
  }
  let cut = budget.charsRemaining;
  const lastNl = text.lastIndexOf("\n", cut);
  if (lastNl > 0) {
    cut = lastNl;
  }
  budget.charsRemaining = 0;
  return { text: text.slice(0, cut), truncated: true };
}

function finalizeParsedDiff(
  files: DiffFile[],
  truncated: boolean,
): ParsedDiff | null {
  if (files.length === 0) {
    return null;
  }
  let totalAdditions = 0;
  let totalDeletions = 0;
  let hasExactTotalStats = !truncated;
  for (const file of files) {
    if (file.truncated) {
      hasExactTotalStats = false;
    }
    if (!file.hasExactDiffStats) {
      hasExactTotalStats = false;
    } else {
      totalAdditions += file.additions;
      totalDeletions += file.deletions;
    }
  }
  return {
    files,
    totalAdditions,
    totalDeletions,
    hasExactTotalStats,
    ...(truncated || files.some((f) => f.truncated) ? { truncated: true } : {}),
  };
}

function stripDiffPrefix(rawPath: string): string {
  const cleaned = rawPath
    .split("\t")[0]
    .trim()
    .replace(/^"(.*)"$/, "$1");
  if (cleaned === "/dev/null") {
    return cleaned;
  }
  if (cleaned.startsWith("a/") || cleaned.startsWith("b/")) {
    return cleaned.slice(2);
  }
  return cleaned;
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/;

export interface ParseUnifiedDiffOptions {
  /** Allow headerless `+`/`-`/` ` diffs (ONLY for fenced Markdown `diff`/`patch` blocks). */
  allowHeaderless?: boolean;
}

/**
 * Parses standard unified diff text (git diff, `diff -u`, or strict headerless
 * Markdown `diff` fences) within aggregate char/file/row budgets.
 */
export function parseUnifiedDiff(
  rawText: string,
  options: ParseUnifiedDiffOptions = {},
): ParsedDiff | null {
  if (!rawText || !rawText.trim()) {
    return null;
  }
  const budget = { charsRemaining: MAX_DIFF_INPUT_CHARS };
  const bounded = boundInputText(rawText, budget);
  const rawLines = bounded.text.replace(/\r\n?/g, "\n").split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const hasExplicitHeaders = rawLines.some(
    (l, idx) =>
      l.startsWith("diff --git ") ||
      HUNK_HEADER_RE.test(l) ||
      (l.startsWith("--- ") && rawLines[idx + 1]?.startsWith("+++ ")),
  );

  if (!hasExplicitHeaders) {
    if (!options.allowHeaderless) {
      return null;
    }
    return parseHeaderlessUnifiedDiff(rawLines, bounded.truncated);
  }

  const files: DiffFile[] = [];
  let totalRenderedLines = 0;
  let globalTruncated = bounded.truncated;

  let current: DiffFile | null = null;
  let pendingOldPath: string | undefined;
  let pendingRenameFrom: string | undefined;
  let inHunk = false;
  let oldLineNum = 0;
  let newLineNum = 0;
  let hunkExpectedOld: number | undefined;
  let hunkExpectedNew: number | undefined;
  let hunkSeenOld = 0;
  let hunkSeenNew = 0;

  const verifyCurrentHunkCounts = () => {
    if (!current || !inHunk) {
      return;
    }
    if (
      (hunkExpectedOld !== undefined && hunkSeenOld !== hunkExpectedOld) ||
      (hunkExpectedNew !== undefined && hunkSeenNew !== hunkExpectedNew)
    ) {
      current.hasExactDiffStats = false;
    }
    hunkExpectedOld = undefined;
    hunkExpectedNew = undefined;
    hunkSeenOld = 0;
    hunkSeenNew = 0;
  };

  const pushCurrentFile = () => {
    verifyCurrentHunkCounts();
    if (
      current &&
      (current.lines.length > 0 ||
        current.status === "renamed" ||
        current.status === "deleted" ||
        current.status === "added")
    ) {
      if (globalTruncated) {
        current.hasExactDiffStats = false;
      }
      files.push(current);
    }
    current = null;
    inHunk = false;
  };

  const ensureFile = (filePath: string): DiffFile | null => {
    if (current) {
      return current;
    }
    if (files.length >= MAX_DIFF_FILES) {
      globalTruncated = true;
      return null;
    }
    current = {
      path: filePath,
      status: "modified",
      hasExactDiffStats: !globalTruncated,
      hasLineNumbers: false,
      additions: 0,
      deletions: 0,
      lines: [],
    };
    return current;
  };

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (line.startsWith("diff --git ")) {
      pushCurrentFile();
      pendingOldPath = undefined;
      pendingRenameFrom = undefined;
      if (files.length >= MAX_DIFF_FILES) {
        globalTruncated = true;
        break;
      }
      const match =
        /^diff --git\s+(?:"a\/([^"]+)"|a\/(\S+))\s+(?:"b\/([^"]+)"|b\/(\S+))/.exec(
          line,
        );
      const aPath = match ? (match[1] ?? match[2]) : undefined;
      const bPath = match ? (match[3] ?? match[4]) : undefined;
      current = {
        path: bPath ?? aPath ?? "diff",
        ...(aPath && bPath && aPath !== bPath ? { oldPath: aPath } : {}),
        status: "modified",
        hasExactDiffStats: !globalTruncated,
        hasLineNumbers: false,
        additions: 0,
        deletions: 0,
        lines: [],
      };
      continue;
    }

    if (line.startsWith("new file mode ")) {
      if (current) {
        current.status = "added";
      }
      continue;
    }
    if (line.startsWith("deleted file mode ")) {
      if (current) {
        current.status = "deleted";
      }
      continue;
    }
    if (line.startsWith("rename from ")) {
      pendingRenameFrom = line.slice("rename from ".length).trim();
      if (current) {
        current.oldPath = pendingRenameFrom;
        current.status = "renamed";
      }
      continue;
    }
    if (line.startsWith("rename to ")) {
      const target = line.slice("rename to ".length).trim();
      if (current) {
        current.path = target;
        current.status = "renamed";
        if (pendingRenameFrom) {
          current.oldPath = pendingRenameFrom;
        }
      }
      continue;
    }
    if (
      !inHunk &&
      (line.startsWith("index ") ||
        line.startsWith("old mode ") ||
        line.startsWith("new mode ") ||
        line.startsWith("similarity index ") ||
        line.startsWith("Binary files "))
    ) {
      if (line.startsWith("Binary files ") && current) {
        current.hasExactDiffStats = false;
        if (totalRenderedLines < MAX_TOTAL_RENDER_LINES) {
          current.lines.push({ kind: "meta", text: line });
          totalRenderedLines += 1;
        }
      }
      continue;
    }

    if (line.startsWith("--- ") && !inHunk) {
      const parsedOld = stripDiffPrefix(line.slice(4));
      if (current && current.lines.length > 0) {
        pushCurrentFile();
      }
      pendingOldPath = parsedOld;
      if (parsedOld === "/dev/null" && current) {
        current.status = "added";
      }
      continue;
    }

    if (line.startsWith("+++ ") && !inHunk) {
      const parsedNew = stripDiffPrefix(line.slice(4));
      const targetPath =
        parsedNew === "/dev/null"
          ? pendingOldPath && pendingOldPath !== "/dev/null"
            ? pendingOldPath
            : "deleted file"
          : parsedNew;
      const file = ensureFile(targetPath);
      if (!file) {
        break;
      }
      file.path = targetPath;
      if (pendingOldPath === "/dev/null") {
        file.status = "added";
      } else if (parsedNew === "/dev/null") {
        file.status = "deleted";
      } else if (pendingOldPath && pendingOldPath !== parsedNew) {
        file.oldPath = pendingOldPath;
        file.status = "renamed";
      }
      pendingOldPath = undefined;
      continue;
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      verifyCurrentHunkCounts();
      const file = ensureFile("diff");
      if (!file) {
        break;
      }
      oldLineNum = Number.parseInt(hunkMatch[1], 10);
      hunkExpectedOld =
        hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      newLineNum = Number.parseInt(hunkMatch[3], 10);
      hunkExpectedNew =
        hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
      hunkSeenOld = 0;
      hunkSeenNew = 0;
      file.hasLineNumbers = true;
      inHunk = true;

      if (totalRenderedLines < MAX_TOTAL_RENDER_LINES) {
        file.lines.push({ kind: "hunk", text: line });
        totalRenderedLines += 1;
      } else {
        file.truncated = true;
        file.hasExactDiffStats = false;
        globalTruncated = true;
      }
      continue;
    }

    // Handle headered diffs without `@@` hunk headers (e.g. snippet copies from
    // `formatParsedDiffForCopy` or model-emitted `--- /dev/null\n+++ b/f\n+line`).
    if (
      !inHunk &&
      current &&
      (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ")) &&
      !line.startsWith("--- ") &&
      !line.startsWith("+++ ")
    ) {
      inHunk = true;
      current.hasLineNumbers = false;
      hunkExpectedOld = undefined;
      hunkExpectedNew = undefined;
      hunkSeenOld = 0;
      hunkSeenNew = 0;
    }

    if (inHunk && current) {
      const nextLine = rawLines[i + 1];
      const nextNextLine = rawLines[i + 2];
      const hasExpectedCounts =
        hunkExpectedOld !== undefined && hunkExpectedNew !== undefined;
      const hunkCountsSatisfied =
        hasExpectedCounts &&
        hunkSeenOld >= hunkExpectedOld! &&
        hunkSeenNew >= hunkExpectedNew!;

      // Blank separator line between files after a satisfied numeric hunk
      // (or right before a new file header in a headerless hunk) terminates
      // the hunk without injecting a spurious context line.
      if (
        line === "" &&
        (hunkCountsSatisfied ||
          (!hasExpectedCounts &&
            (nextLine === undefined ||
              nextLine.startsWith("diff --git ") ||
              (nextLine.startsWith("--- ") &&
                nextNextLine?.startsWith("+++ ")))))
      ) {
        verifyCurrentHunkCounts();
        inHunk = false;
        continue;
      }

      // Start a new file when `--- ` appears after a satisfied hunk, in a
      // headerless hunk paired with `+++ `, OR inside an unsatisfied hunk ONLY
      // when consuming `--- ` + `+++ ` would NOT satisfy outstanding hunk lines
      // and the pair looks like an explicit unified file header (`a/`/`/dev/null`
      // + `b/`/`/dev/null`) followed immediately by an `@@ ` hunk header.
      // This ensures valid `-- old` -> `++ new` edits right before a second
      // `@@` hunk in the same file are never misparsed as a file boundary.
      const pairCompletesCurrentHunk =
        hasExpectedCounts &&
        hunkSeenOld + 1 === hunkExpectedOld! &&
        hunkSeenNew + 1 === hunkExpectedNew!;
      const looksLikeExplicitFilePair =
        /^--- (?:\/dev\/null|a\/)/.test(line) &&
        /^\+\+\+ (?:\/dev\/null|b\/)/.test(nextLine ?? "");
      const isNewFileHeader =
        line.startsWith("--- ") &&
        (hunkCountsSatisfied ||
          (!hasExpectedCounts && nextLine?.startsWith("+++ ")) ||
          (!pairCompletesCurrentHunk &&
            looksLikeExplicitFilePair &&
            nextNextLine !== undefined &&
            HUNK_HEADER_RE.test(nextNextLine)));
      if (isNewFileHeader) {
        pushCurrentFile();
        pendingOldPath = stripDiffPrefix(line.slice(4));
        continue;
      }

      if (line.startsWith("\\ No newline at end of file")) {
        if (totalRenderedLines < MAX_TOTAL_RENDER_LINES) {
          current.lines.push({ kind: "meta", text: line });
          totalRenderedLines += 1;
        }
        continue;
      }

      const prefix = line[0];
      if (prefix === "+") {
        current.additions += 1;
        hunkSeenNew += 1;
        if (totalRenderedLines < MAX_TOTAL_RENDER_LINES) {
          current.lines.push({
            kind: "add",
            text: line.slice(1),
            ...(current.hasLineNumbers ? { newLine: newLineNum } : {}),
          });
          totalRenderedLines += 1;
        } else {
          current.truncated = true;
          current.hasExactDiffStats = false;
          globalTruncated = true;
        }
        newLineNum += 1;
        continue;
      }
      if (prefix === "-") {
        current.deletions += 1;
        hunkSeenOld += 1;
        if (totalRenderedLines < MAX_TOTAL_RENDER_LINES) {
          current.lines.push({
            kind: "del",
            text: line.slice(1),
            ...(current.hasLineNumbers ? { oldLine: oldLineNum } : {}),
          });
          totalRenderedLines += 1;
        } else {
          current.truncated = true;
          current.hasExactDiffStats = false;
          globalTruncated = true;
        }
        oldLineNum += 1;
        continue;
      }
      if (prefix === " " || line === "") {
        hunkSeenOld += 1;
        hunkSeenNew += 1;
        if (totalRenderedLines < MAX_TOTAL_RENDER_LINES) {
          current.lines.push({
            kind: "context",
            text: prefix === " " ? line.slice(1) : "",
            ...(current.hasLineNumbers
              ? { oldLine: oldLineNum, newLine: newLineNum }
              : {}),
          });
          totalRenderedLines += 1;
        } else {
          current.truncated = true;
          current.hasExactDiffStats = false;
          globalTruncated = true;
        }
        oldLineNum += 1;
        newLineNum += 1;
        continue;
      }

      // Unrecognized line terminates hunk cleanly.
      verifyCurrentHunkCounts();
      inHunk = false;
    }
  }

  pushCurrentFile();
  return finalizeParsedDiff(files, globalTruncated);
}

function parseHeaderlessUnifiedDiff(
  rawLines: string[],
  inputTruncated: boolean,
): ParsedDiff | null {
  let additions = 0;
  let deletions = 0;
  let nonEmptyCount = 0;
  let bulletLikeMinusCount = 0;
  const lines: DiffLine[] = [];
  let truncated = inputTruncated;

  for (const line of rawLines) {
    if (line.length === 0) {
      if (lines.length < MAX_TOTAL_RENDER_LINES) {
        lines.push({ kind: "context", text: "" });
      } else {
        truncated = true;
      }
      continue;
    }
    nonEmptyCount += 1;
    if (line.startsWith("\\ No newline at end of file")) {
      if (lines.length < MAX_TOTAL_RENDER_LINES) {
        lines.push({ kind: "meta", text: line });
      } else {
        truncated = true;
      }
      continue;
    }
    const ch = line[0];
    if (ch === "+") {
      additions += 1;
      if (lines.length < MAX_TOTAL_RENDER_LINES) {
        lines.push({ kind: "add", text: line.slice(1) });
      } else {
        truncated = true;
      }
    } else if (ch === "-") {
      if (line.startsWith("- ")) {
        bulletLikeMinusCount += 1;
      }
      deletions += 1;
      if (lines.length < MAX_TOTAL_RENDER_LINES) {
        lines.push({ kind: "del", text: line.slice(1) });
      } else {
        truncated = true;
      }
    } else if (ch === " ") {
      if (lines.length < MAX_TOTAL_RENDER_LINES) {
        lines.push({ kind: "context", text: line.slice(1) });
      } else {
        truncated = true;
      }
    } else {
      // Any unprefixed line rejects headerless diff detection.
      return null;
    }
  }

  if (nonEmptyCount === 0 || (additions === 0 && deletions === 0)) {
    return null;
  }
  // Reject plain Markdown `- bullet` lists accidentally wrapped in ```diff.
  if (additions === 0 && bulletLikeMinusCount === deletions) {
    return null;
  }

  return finalizeParsedDiff(
    [
      {
        path: "diff",
        status: "modified",
        hasExactDiffStats: !truncated,
        hasLineNumbers: false,
        additions,
        deletions,
        lines,
        ...(truncated ? { truncated: true } : {}),
      },
    ],
    truncated,
  );
}

/**
 * Extracts `*** Begin Patch ...` from raw Codex `apply_patch` text or shell
 * heredoc wrappers (`apply_patch <<'EOF' ... EOF`, `bash -lc "apply_patch ..."`).
 * Bounds slice size BEFORE newline normalization so huge payloads never allocate
 * an unbounded copy.
 */
export function unwrapCodexPatchText(raw: string): string | null {
  const startIdx = raw.indexOf("*** Begin Patch");
  if (startIdx < 0) {
    return null;
  }
  return raw.slice(startIdx);
}

/**
 * Parses Codex's `*** Begin Patch` ... `*** End Patch` patch format.
 */
export function parseCodexApplyPatch(rawText: string): ParsedDiff | null {
  const unwrapped = unwrapCodexPatchText(rawText);
  if (!unwrapped) {
    return null;
  }
  const budget = { charsRemaining: MAX_DIFF_INPUT_CHARS };
  const bounded = boundInputText(unwrapped, budget);
  const rawLines = bounded.text.replace(/\r\n?/g, "\n").split("\n");

  const files: DiffFile[] = [];
  let current: DiffFile | null = null;
  let totalRenderedLines = 0;
  let sawEndPatch = false;
  let globalTruncated = bounded.truncated;
  let addLineNumber = 1;

  const pushCurrent = () => {
    if (!current) {
      return;
    }
    // Defer patch completeness (`!sawEndPatch`) until the loop ends; apply
    // per-file rules (`deleted` without body, or per-file truncation) here.
    if (
      (current.status === "deleted" && current.deletions === 0) ||
      current.truncated
    ) {
      current.hasExactDiffStats = false;
    }
    files.push(current);
    current = null;
  };

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (i === 0 && line.trim() === "*** Begin Patch") {
      continue;
    }
    if (line.trim() === "*** End Patch") {
      sawEndPatch = true;
      break;
    }
    if (line.startsWith("*** Update File: ")) {
      pushCurrent();
      if (files.length >= MAX_DIFF_FILES) {
        globalTruncated = true;
        break;
      }
      const filePath = line.slice("*** Update File: ".length).trim();
      current = {
        path: filePath || "file",
        status: "modified",
        hasExactDiffStats: true,
        hasLineNumbers: false,
        additions: 0,
        deletions: 0,
        lines: [],
      };
      continue;
    }
    if (line.startsWith("*** Move to: ") && current) {
      const target = line.slice("*** Move to: ".length).trim();
      if (target && target !== current.path) {
        current.oldPath = current.path;
        current.path = target;
        current.status = "renamed";
      }
      continue;
    }
    if (line.startsWith("*** Add File: ")) {
      pushCurrent();
      if (files.length >= MAX_DIFF_FILES) {
        globalTruncated = true;
        break;
      }
      const filePath = line.slice("*** Add File: ".length).trim();
      addLineNumber = 1;
      current = {
        path: filePath || "new file",
        status: "added",
        hasExactDiffStats: true,
        hasLineNumbers: true,
        additions: 0,
        deletions: 0,
        lines: [],
      };
      continue;
    }
    if (line.startsWith("*** Delete File: ")) {
      pushCurrent();
      if (files.length >= MAX_DIFF_FILES) {
        globalTruncated = true;
        break;
      }
      const filePath = line.slice("*** Delete File: ".length).trim();
      current = {
        path: filePath || "deleted file",
        status: "deleted",
        hasExactDiffStats: true,
        hasLineNumbers: false,
        additions: 0,
        deletions: 0,
        lines: [],
      };
      continue;
    }
    if (line.trim() === "*** End of File") {
      if (current && totalRenderedLines < MAX_TOTAL_RENDER_LINES) {
        current.lines.push({ kind: "meta", text: "\\ End of file" });
        totalRenderedLines += 1;
      }
      continue;
    }
    if (!current) {
      continue;
    }
    if (line === "@@" || line.startsWith("@@ ")) {
      if (totalRenderedLines < MAX_TOTAL_RENDER_LINES) {
        current.lines.push({ kind: "hunk", text: line });
        totalRenderedLines += 1;
      } else {
        current.truncated = true;
        globalTruncated = true;
      }
      continue;
    }
    if (line.startsWith("+")) {
      current.additions += 1;
      if (totalRenderedLines < MAX_TOTAL_RENDER_LINES) {
        current.lines.push({
          kind: "add",
          text: line.slice(1),
          ...(current.status === "added" ? { newLine: addLineNumber } : {}),
        });
        totalRenderedLines += 1;
      } else {
        current.truncated = true;
        globalTruncated = true;
      }
      if (current.status === "added") {
        addLineNumber += 1;
      }
      continue;
    }
    if (line.startsWith("-")) {
      current.deletions += 1;
      if (totalRenderedLines < MAX_TOTAL_RENDER_LINES) {
        current.lines.push({ kind: "del", text: line.slice(1) });
        totalRenderedLines += 1;
      } else {
        current.truncated = true;
        globalTruncated = true;
      }
      continue;
    }
    if (line.startsWith(" ")) {
      if (totalRenderedLines < MAX_TOTAL_RENDER_LINES) {
        current.lines.push({ kind: "context", text: line.slice(1) });
        totalRenderedLines += 1;
      } else {
        current.truncated = true;
        globalTruncated = true;
      }
    }
  }

  pushCurrent();

  // Apply incomplete-patch / contentless-delete accuracy rules across all files.
  if (!sawEndPatch) {
    globalTruncated = true;
  }
  for (const file of files) {
    if (
      !sawEndPatch ||
      globalTruncated ||
      file.truncated ||
      (file.status === "deleted" && file.deletions === 0)
    ) {
      file.hasExactDiffStats = false;
    }
  }

  return finalizeParsedDiff(files, globalTruncated);
}

/**
 * Computes a bounded line-level diff between `oldText` and `newText`.
 * Strips common prefix/suffix in O(N) first; uses DP LCS only when the
 * remaining core fits inside `MAX_LCS_LINES_PER_SIDE` and the shared
 * `lcsBudget.cellsRemaining`, falling back cleanly to an O(N) block replacement.
 */
export function computeLineDiff(
  oldText: string,
  newText: string,
  lcsBudget: { cellsRemaining: number } = {
    cellsRemaining: MAX_TOTAL_LCS_CELLS,
  },
): { lines: DiffLine[]; additions: number; deletions: number; exact: boolean } {
  const keepTrailingNl =
    oldText.length > 0 &&
    newText.length > 0 &&
    /[\r\n]$/.test(oldText) !== /[\r\n]$/.test(newText);
  const oldLines = keepTrailingNl
    ? oldText.replace(/\r\n?/g, "\n").split("\n")
    : splitDiffLines(oldText);
  const newLines = keepTrailingNl
    ? newText.replace(/\r\n?/g, "\n").split("\n")
    : splitDiffLines(newText);

  if (oldLines.length === 0 && newLines.length === 0) {
    return { lines: [], additions: 0, deletions: 0, exact: true };
  }

  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] ===
      newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const oldCore = oldLines.slice(prefix, oldLines.length - suffix);
  const newCore = newLines.slice(prefix, newLines.length - suffix);

  const rawOps: Array<{ kind: "context" | "add" | "del"; text: string }> = [];
  for (let i = 0; i < prefix; i++) {
    rawOps.push({ kind: "context", text: oldLines[i] });
  }

  const m = oldCore.length;
  const n = newCore.length;
  const cells = m * n;
  let exact = true;

  if (m === 0) {
    for (const line of newCore) {
      rawOps.push({ kind: "add", text: line });
    }
  } else if (n === 0) {
    for (const line of oldCore) {
      rawOps.push({ kind: "del", text: line });
    }
  } else if (
    m <= MAX_LCS_LINES_PER_SIDE &&
    n <= MAX_LCS_LINES_PER_SIDE &&
    cells <= lcsBudget.cellsRemaining
  ) {
    lcsBudget.cellsRemaining -= cells;
    // Standard O(m*n) LCS DP table stored in a flat Int32Array for low GC overhead.
    const cols = n + 1;
    const dp = new Int32Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i--) {
      const rowOffset = i * cols;
      const nextRowOffset = (i + 1) * cols;
      for (let j = n - 1; j >= 0; j--) {
        if (oldCore[i] === newCore[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
        } else {
          const down = dp[nextRowOffset + j];
          const right = dp[rowOffset + j + 1];
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (oldCore[i] === newCore[j]) {
        rawOps.push({ kind: "context", text: oldCore[i] });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
        rawOps.push({ kind: "del", text: oldCore[i] });
        i += 1;
      } else {
        rawOps.push({ kind: "add", text: newCore[j] });
        j += 1;
      }
    }
    while (i < m) {
      rawOps.push({ kind: "del", text: oldCore[i] });
      i += 1;
    }
    while (j < n) {
      rawOps.push({ kind: "add", text: newCore[j] });
      j += 1;
    }
  } else {
    // O(N) block-replacement fallback when core exceeds LCS cell budget:
    // internal identical lines may be counted as deleted + added, so stats are approximate.
    exact = false;
    for (const line of oldCore) {
      rawOps.push({ kind: "del", text: line });
    }
    for (const line of newCore) {
      rawOps.push({ kind: "add", text: line });
    }
  }

  for (let i = oldLines.length - suffix; i < oldLines.length; i++) {
    rawOps.push({ kind: "context", text: oldLines[i] });
  }

  // Collapse long unchanged runs to CONTEXT_LINES around actual changes.
  const changeIndices: number[] = [];
  for (let idx = 0; idx < rawOps.length; idx++) {
    if (rawOps[idx].kind !== "context") {
      changeIndices.push(idx);
    }
  }
  if (changeIndices.length === 0) {
    return { lines: [], additions: 0, deletions: 0, exact: true };
  }

  const ranges: Array<[number, number]> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - CONTEXT_LINES);
    const end = Math.min(rawOps.length - 1, idx + CONTEXT_LINES);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  const lines: DiffLine[] = [];
  let additions = 0;
  let deletions = 0;
  for (let r = 0; r < ranges.length; r++) {
    const [start, end] = ranges[r];
    if (r > 0) {
      lines.push({ kind: "hunk", text: "@@" });
    }
    for (let idx = start; idx <= end; idx++) {
      const op = rawOps[idx];
      if (op.kind === "add") {
        additions += 1;
      } else if (op.kind === "del") {
        deletions += 1;
      }
      lines.push({ kind: op.kind, text: op.text });
    }
  }

  return { lines, additions, deletions, exact };
}

function buildWholeContentDiff(
  filePath: string,
  content: string,
  status: DiffFileStatus,
  options: {
    hasLineNumbers: boolean;
    hasExactDiffStats: boolean;
    badgeNote?: string;
    lineKind?: "add" | "del" | "context";
  },
): ParsedDiff | null {
  const budget = { charsRemaining: MAX_DIFF_INPUT_CHARS };
  const bounded = boundInputText(content, budget);
  const rawLines = splitDiffLines(bounded.text);
  const lineKind = options.lineKind ?? "add";
  let truncated = bounded.truncated;
  const noTrailingNewline =
    !truncated &&
    rawLines.length > 0 &&
    !content.endsWith("\n") &&
    !content.endsWith("\r");

  const lines: DiffLine[] = [];
  let additions = 0;
  let deletions = 0;

  for (let i = 0; i < rawLines.length; i++) {
    if (lineKind === "add") {
      additions += 1;
    } else if (lineKind === "del") {
      deletions += 1;
    }
    if (lines.length < MAX_TOTAL_RENDER_LINES) {
      lines.push({
        kind: lineKind,
        text: rawLines[i],
        ...(options.hasLineNumbers ? { newLine: i + 1 } : {}),
      });
    } else {
      truncated = true;
    }
  }

  return finalizeParsedDiff(
    [
      {
        path: filePath,
        status,
        hasExactDiffStats: options.hasExactDiffStats && !truncated,
        hasLineNumbers: options.hasLineNumbers,
        ...(noTrailingNewline && !truncated ? { noTrailingNewline: true } : {}),
        ...(options.badgeNote ? { badgeNote: options.badgeNote } : {}),
        additions,
        deletions,
        lines,
        ...(truncated ? { truncated: true } : {}),
      },
    ],
    truncated,
  );
}

function buildMultiChunkEditDiff(
  filePath: string,
  chunks: Array<{ oldText: string; newText: string }>,
  options: {
    replaceAll?: boolean;
    batchTruncated?: boolean;
  } = {},
): ParsedDiff | null {
  const charBudget = { charsRemaining: MAX_DIFF_INPUT_CHARS };
  const lcsBudget = { cellsRemaining: MAX_TOTAL_LCS_CELLS };
  const lines: DiffLine[] = [];
  let additions = 0;
  let deletions = 0;
  let truncated = Boolean(options.batchTruncated);
  let allChunksExact = true;

  for (let idx = 0; idx < chunks.length; idx++) {
    if (lines.length >= MAX_TOTAL_RENDER_LINES) {
      truncated = true;
      break;
    }
    const rawOld = chunks[idx].oldText;
    const rawNew = chunks[idx].newText;
    // Allocate budget symmetrically when `oldText + newText` exceeds the remaining
    // char budget so an oversized `oldText` can never starve `newText` into false deletions.
    let oldBounded: { text: string; truncated: boolean };
    let newBounded: { text: string; truncated: boolean };
    if (rawOld.length + rawNew.length <= charBudget.charsRemaining) {
      charBudget.charsRemaining -= rawOld.length + rawNew.length;
      oldBounded = { text: rawOld, truncated: false };
      newBounded = { text: rawNew, truncated: false };
    } else {
      const half = Math.floor(charBudget.charsRemaining / 2);
      const oldSubBudget = { charsRemaining: half };
      const newSubBudget = {
        charsRemaining: charBudget.charsRemaining - half,
      };
      oldBounded = boundInputText(rawOld, oldSubBudget);
      newBounded = boundInputText(rawNew, newSubBudget);
      charBudget.charsRemaining =
        oldSubBudget.charsRemaining + newSubBudget.charsRemaining;
    }
    if (oldBounded.truncated || newBounded.truncated) {
      truncated = true;
    }
    const computed = computeLineDiff(
      oldBounded.text,
      newBounded.text,
      lcsBudget,
    );
    if (!computed.exact) {
      allChunksExact = false;
    }
    if (computed.lines.length === 0) {
      continue;
    }
    additions += computed.additions;
    deletions += computed.deletions;
    if (lines.length > 0) {
      if (lines.length < MAX_TOTAL_RENDER_LINES) {
        lines.push({ kind: "hunk", text: "@@" });
      } else {
        truncated = true;
        break;
      }
    }
    for (const line of computed.lines) {
      if (lines.length < MAX_TOTAL_RENDER_LINES) {
        lines.push(line);
      } else {
        truncated = true;
        break;
      }
    }
    if (
      lines.length >= MAX_TOTAL_RENDER_LINES ||
      (truncated && charBudget.charsRemaining === 0)
    ) {
      if (idx + 1 < chunks.length) {
        truncated = true;
      }
      break;
    }
  }

  if (lines.length === 0) {
    return null;
  }

  const isMultiChunk = chunks.length > 1;
  const hasExactDiffStats =
    !truncated && !isMultiChunk && !options.replaceAll && allChunksExact;

  return finalizeParsedDiff(
    [
      {
        path: filePath,
        status: "modified",
        hasExactDiffStats,
        hasLineNumbers: false,
        ...(options.replaceAll ? { badgeNote: "replace all" } : {}),
        additions,
        deletions,
        lines,
        ...(truncated ? { truncated: true } : {}),
      },
    ],
    truncated,
  );
}

/** Parses fenced Markdown ` ```diff ` or ` ```patch ` code blocks. */
export function parseFencedDiff(codeText: string): ParsedDiff | null {
  if (!codeText || !codeText.trim()) {
    return null;
  }
  if (codeText.includes("*** Begin Patch")) {
    const codex = parseCodexApplyPatch(codeText);
    if (codex) {
      return codex;
    }
  }
  return parseUnifiedDiff(codeText, { allowHeaderless: true });
}

function extractCommandString(
  input: Record<string, unknown>,
): string | undefined {
  const cmd = input.command ?? input.cmd;
  if (typeof cmd === "string") {
    return cmd;
  }
  if (Array.isArray(cmd)) {
    const parts = cmd.filter(
      (item): item is string => typeof item === "string",
    );
    if (parts.length > 0) {
      return parts.join(" ");
    }
  }
  return undefined;
}

/**
 * Bounded pretty-printer for JSON-decoded structured file content (e.g. Antigravity
 * `write_file` where `unwrapAgyToolArgs` parsed JSON content into an object) so
 * oversized nested objects never block the main thread via unbounded `JSON.stringify`.
 */
function boundedJsonPrettyPrint(
  value: unknown,
  maxChars: number,
): { text: string; truncated: boolean } {
  let out = "";
  let truncated = false;
  const seen = new WeakSet<object>();

  const append = (chunk: string): boolean => {
    if (truncated) {
      return false;
    }
    if (out.length + chunk.length > maxChars) {
      const remaining = Math.max(0, maxChars - out.length);
      if (remaining > 0) {
        out += chunk.slice(0, remaining);
      }
      truncated = true;
      return false;
    }
    out += chunk;
    return true;
  };

  const visit = (val: unknown, depth: number): boolean => {
    if (truncated) {
      return false;
    }
    if (val === null) {
      return append("null");
    }
    const t = typeof val;
    if (t === "string") {
      const remaining = Math.max(0, maxChars - out.length);
      if ((val as string).length > remaining) {
        const sliced = (val as string).slice(0, remaining);
        append(JSON.stringify(sliced));
        truncated = true;
        return false;
      }
      return append(JSON.stringify(val));
    }
    if (t === "number" || t === "boolean") {
      return append(String(val));
    }
    if (t !== "object") {
      return append("null");
    }
    if (seen.has(val as object)) {
      return append('"[Circular]"');
    }
    seen.add(val as object);

    const indent = "  ".repeat(depth);
    const childIndent = "  ".repeat(depth + 1);

    if (Array.isArray(val)) {
      if (val.length === 0) {
        seen.delete(val);
        return append("[]");
      }
      if (!append("[\n")) {
        seen.delete(val);
        return false;
      }
      for (let i = 0; i < val.length; i++) {
        if (!append(childIndent) || !visit(val[i], depth + 1)) {
          seen.delete(val);
          return false;
        }
        if (i + 1 < val.length && !append(",")) {
          seen.delete(val);
          return false;
        }
        if (!append("\n")) {
          seen.delete(val);
          return false;
        }
      }
      seen.delete(val);
      return append(`${indent}]`);
    }

    const appendBoundedJsonString = (str: string): boolean => {
      const remaining = Math.max(0, maxChars - out.length);
      if (str.length > remaining) {
        const sliced = str.slice(0, remaining);
        append(JSON.stringify(sliced));
        truncated = true;
        return false;
      }
      return append(JSON.stringify(str));
    };

    const obj = val as Record<string, unknown>;
    let emittedAny = false;
    for (const k in obj) {
      if (!Object.prototype.hasOwnProperty.call(obj, k)) {
        continue;
      }
      const v = obj[k];
      if (v === undefined || typeof v === "function" || typeof v === "symbol") {
        continue;
      }
      if (!emittedAny) {
        if (!append("{\n")) {
          seen.delete(val as object);
          return false;
        }
        emittedAny = true;
      } else if (!append(",\n")) {
        seen.delete(val as object);
        return false;
      }
      if (
        !append(childIndent) ||
        !appendBoundedJsonString(k) ||
        !append(": ") ||
        !visit(v, depth + 1)
      ) {
        seen.delete(val as object);
        return false;
      }
    }
    seen.delete(val as object);
    if (!emittedAny) {
      return append("{}");
    }
    return append(`\n${indent}}`);
  };

  visit(value, 0);
  return { text: out, truncated };
}

export function isShellPatch(step: ToolStepDiffInput) {
  const SHELL_APPLY_PATCH_HEREDOC_RE =
    /^\s*(?:(?:\/[\w./-]+\/)?(?:env\s+)?(?:ba|z|da)?sh\s+-[a-z]*c\s+['"]?)?(?:\/[\w./-]+\/)?apply_patch\b[^\n]*<</;

  const rec = asRecord(step.input);
  const cmd = rec ? extractCommandString(rec) : asString(step.input);
  return (
    !!cmd &&
    SHELL_APPLY_PATCH_HEREDOC_RE.test(cmd.slice(0, 4096)) &&
    cmd.includes("*** Begin Patch")
  );
}

/**
 * Extracts a structured `ParsedDiff` from an expanded agent tool step across
 * Codex, Claude Code, GitHub Copilot CLI, and Antigravity (`agy`). Returns
 * `null` when the payload cannot establish a safe, unambiguous diff/preview.
 */
export function extractToolStepDiff(
  step: ToolStepDiffInput,
): ParsedDiff | null {
  const normName = normalizeToolName(step.name);
  const isKnownEditTool = EDIT_TOOL_ALLOWLIST.has(normName);

  // Allow Codex CommandExecution shell calls explicitly invoking `apply_patch <<'EOF'`
  // (optionally wrapped in `bash -lc "apply_patch ..."`), not arbitrary commands mentioning it.
  if (step.toolKind === "command" && !isKnownEditTool) {
    const rec = asRecord(step.input);
    const cmdStr = rec ? extractCommandString(rec) : asString(step.input);
    if (cmdStr && isShellPatch(step)) {
      return parseCodexApplyPatch(cmdStr);
    }
    return null;
  }

  if (step.toolKind !== "file_edit" && !isKnownEditTool) {
    return null;
  }

  // Unwrap JSON-encoded object strings (e.g. Copilot `data.arguments`) within budget
  // so oversized raw strings do not block the UI thread in `JSON.parse`.
  const MAX_JSON_ARG_PARSE_CHARS = MAX_DIFF_INPUT_CHARS * 2;
  let rawInput: unknown = step.input;
  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim();
    if (trimmed.startsWith("{")) {
      if (trimmed.length > MAX_JSON_ARG_PARSE_CHARS) {
        return null;
      }
      try {
        const parsed = JSON.parse(trimmed);
        if (asRecord(parsed)) {
          rawInput = parsed;
        }
      } catch {
        // Keep raw string for patch/unified diff parsing below.
      }
    }
  }

  // 1. Raw string payload -> Codex apply_patch or headered unified diff.
  if (typeof rawInput === "string") {
    const fromCodex = parseCodexApplyPatch(rawInput);
    if (fromCodex) {
      return fromCodex;
    }
    const fromUnified = parseUnifiedDiff(rawInput, { allowHeaderless: false });
    if (fromUnified) {
      return fromUnified;
    }
  }

  const rec = asRecord(rawInput);
  if (rec) {
    // 1b. Object carrying `patch` / `diff` / `input` string.
    const patchCandidate =
      asString(rec.patch) ?? asString(rec.diff) ?? asString(rec.input);
    if (patchCandidate) {
      const fromCodex = parseCodexApplyPatch(patchCandidate);
      if (fromCodex) {
        return fromCodex;
      }
      const fromUnified = parseUnifiedDiff(patchCandidate, {
        allowHeaderless: false,
      });
      if (fromUnified) {
        return fromUnified;
      }
    }

    const explicitFilePath =
      asNonEmptyString(rec.file_path) ??
      asNonEmptyString(rec.path) ??
      asNonEmptyString(rec.Path) ??
      asNonEmptyString(rec.TargetFile) ??
      asNonEmptyString(rec.AbsolutePath) ??
      asNonEmptyString(rec.notebook_path);
    const filePath = explicitFilePath ?? "file";

    // 2. Multi-chunk batches: Claude MultiEdit, Agy edit_file.Edits, Agy multi_replace_file_content.
    const rawEdits = Array.isArray(rec.edits)
      ? rec.edits
      : Array.isArray(rec.Edits)
        ? rec.Edits
        : Array.isArray(rec.ReplacementChunks)
          ? rec.ReplacementChunks
          : undefined;

    if (rawEdits && rawEdits.length > 0) {
      const batchTruncated = rawEdits.length > MAX_BATCH_EDITS;
      const limit = Math.min(rawEdits.length, MAX_BATCH_EDITS);
      const chunks: Array<{ oldText: string; newText: string }> = [];
      let anyReplaceAll = false;
      for (let i = 0; i < limit; i++) {
        const item = asRecord(rawEdits[i]);
        if (!item) {
          continue;
        }
        const oldText =
          asString(item.old_string) ??
          asString(item.old_str) ??
          asString(item.Target) ??
          asString(item.TargetContent);
        const newText =
          asString(item.new_string) ??
          asString(item.new_str) ??
          asString(item.Replacement) ??
          asString(item.ReplacementContent);
        if (oldText !== undefined && newText !== undefined) {
          chunks.push({ oldText, newText });
          if (isTruthyFlag(item.replace_all)) {
            anyReplaceAll = true;
          }
        }
      }
      if (chunks.length > 0) {
        return buildMultiChunkEditDiff(filePath, chunks, {
          replaceAll: anyReplaceAll,
          batchTruncated: batchTruncated || chunks.length !== limit,
        });
      }
    }

    // 3. Copilot `str_replace_editor` command variants.
    const editorCommand = asNonEmptyString(rec.command)?.toLowerCase();
    if (normName === "str_replace_editor" && editorCommand) {
      if (editorCommand === "create") {
        const fileText = asString(rec.file_text);
        if (fileText !== undefined) {
          return buildWholeContentDiff(filePath, fileText, "added", {
            hasLineNumbers: true,
            hasExactDiffStats: true,
          });
        }
      } else if (editorCommand === "insert") {
        const newStr = asString(rec.new_str);
        if (newStr !== undefined) {
          const insertLine =
            typeof rec.insert_line === "number"
              ? `insert at L${rec.insert_line}`
              : "insert";
          return buildWholeContentDiff(filePath, newStr, "modified", {
            hasLineNumbers: false,
            hasExactDiffStats: true,
            badgeNote: insertLine,
            lineKind: "add",
          });
        }
      }
      // `str_replace` falls through to step 4 (`old_str` / `new_str`).
    }

    // 4. Single snippet replacement across Claude / Copilot / Agy / Codex.
    const oldSingle =
      asString(rec.old_string) ??
      asString(rec.old_str) ??
      asString(rec.oldString) ??
      asString(rec.Target) ??
      asString(rec.TargetContent);
    const newSingle =
      asString(rec.new_string) ??
      asString(rec.new_str) ??
      asString(rec.newString) ??
      asString(rec.Replacement) ??
      asString(rec.ReplacementContent);

    if (oldSingle !== undefined && newSingle !== undefined) {
      return buildMultiChunkEditDiff(
        filePath,
        [{ oldText: oldSingle, newText: newSingle }],
        { replaceAll: isTruthyFlag(rec.replace_all) },
      );
    }

    // 5. Claude `NotebookEdit` (`notebook_path`, `new_source`, `edit_mode`).
    if (
      normName === "notebookedit" ||
      (rec.notebook_path !== undefined && rec.new_source !== undefined)
    ) {
      const editMode =
        asNonEmptyString(rec.edit_mode)?.toLowerCase() ?? "replace";
      const newSource = asString(rec.new_source) ?? "";
      if (editMode === "delete") {
        const preview = newSource || "(notebook cell deleted)";
        return buildWholeContentDiff(filePath, preview, "cell_edit", {
          hasLineNumbers: false,
          hasExactDiffStats: false,
          badgeNote: "delete cell",
          lineKind: "del",
        });
      }
      return buildWholeContentDiff(filePath, newSource, "cell_edit", {
        hasLineNumbers: false,
        hasExactDiffStats: false,
        badgeNote: editMode === "insert" ? "insert cell" : "replace cell",
        lineKind: editMode === "insert" ? "add" : "context",
      });
    }

    // 6. Full-file write / create / append (`Write`, `create`, `write_file`).
    // Require either an explicit file path or a known allowlisted edit tool so
    // arbitrary custom tools with `{ content: "..." }` fail closed to Raw view.
    const rawContentVal =
      rec.content !== undefined
        ? rec.content
        : rec.Content !== undefined
          ? rec.Content
          : rec.file_text;

    if (rawContentVal !== undefined && (explicitFilePath || isKnownEditTool)) {
      let contentStr: string | undefined;
      let isFormattedJsonPreview = false;
      let preTruncated = false;
      if (typeof rawContentVal === "string") {
        contentStr = rawContentVal;
      } else if (rawContentVal !== null && typeof rawContentVal === "object") {
        // Antigravity `unwrapAgyToolArgs` JSON-parses JSON file contents into objects.
        const serialized = boundedJsonPrettyPrint(
          rawContentVal,
          MAX_DIFF_INPUT_CHARS,
        );
        contentStr = serialized.text;
        preTruncated = serialized.truncated;
        isFormattedJsonPreview = true;
      }

      if (contentStr !== undefined) {
        const isAppend = isTruthyFlag(rec.Append) || isTruthyFlag(rec.append);
        const isOverwrite =
          isTruthyFlag(rec.Overwrite) || isTruthyFlag(rec.overwrite);

        const applyPreTruncated = (
          res: ParsedDiff | null,
        ): ParsedDiff | null => {
          if (!res || !preTruncated) {
            return res;
          }
          for (const f of res.files) {
            f.truncated = true;
            f.hasExactDiffStats = false;
          }
          res.truncated = true;
          res.hasExactTotalStats = false;
          return res;
        };

        if (isAppend) {
          return applyPreTruncated(
            buildWholeContentDiff(filePath, contentStr, "append", {
              hasLineNumbers: false,
              hasExactDiffStats: false,
              ...(isFormattedJsonPreview
                ? { badgeNote: "formatted JSON preview" }
                : {}),
              lineKind: "add",
            }),
          );
        }

        const isCreate =
          normName === "create" || (normName === "write_file" && !isOverwrite);

        if (isCreate) {
          return applyPreTruncated(
            buildWholeContentDiff(filePath, contentStr, "added", {
              hasLineNumbers: !isFormattedJsonPreview,
              hasExactDiffStats: !isFormattedJsonPreview,
              ...(isFormattedJsonPreview
                ? { badgeNote: "formatted JSON preview" }
                : {}),
              lineKind: "add",
            }),
          );
        }

        // Unknown-preimage full-file write (`Write`, `write_file` with `Overwrite: true`).
        return applyPreTruncated(
          buildWholeContentDiff(filePath, contentStr, "write", {
            hasLineNumbers: !isFormattedJsonPreview,
            hasExactDiffStats: false,
            ...(isFormattedJsonPreview
              ? { badgeNote: "formatted JSON preview" }
              : {}),
            lineKind: "context",
          }),
        );
      }
    }
  }

  // 7. Restricted output fallback ONLY for `apply_patch` tool calls.
  if (normName === "apply_patch" && step.output) {
    const fromCodex = parseCodexApplyPatch(step.output);
    if (fromCodex) {
      return fromCodex;
    }
    return parseUnifiedDiff(step.output, { allowHeaderless: false });
  }

  return null;
}

/**
 * Serializes a `ParsedDiff` to clean unified diff text (with `+`/`-`/` `
 * prefixes and no line-number gutters) for the Copy button.
 */
export function formatParsedDiffForCopy(diff: ParsedDiff): string {
  const blocks: string[] = [];
  for (const file of diff.files) {
    const header: string[] = [];
    if (file.status === "added") {
      header.push("--- /dev/null", `+++ b/${file.path}`);
    } else if (file.status === "deleted") {
      header.push(`--- a/${file.path}`, "+++ /dev/null");
    } else if (file.status === "renamed" && file.oldPath) {
      header.push(`--- a/${file.oldPath}`, `+++ b/${file.path}`);
    } else {
      header.push(`--- a/${file.path}`, `+++ b/${file.path}`);
    }

    const hasExistingHunk = file.lines.some((l) => l.kind === "hunk");
    // Synthesize a valid numeric hunk header for complete whole-file additions
    // (or deletions with body) whose line offsets are known from line 1, so the
    // copied unified diff can be applied directly by `git apply` / `patch`.
    if (!hasExistingHunk && file.lines.length > 0 && !file.truncated) {
      if (
        file.status === "added" &&
        file.hasLineNumbers &&
        file.lines.every((l) => l.kind === "add")
      ) {
        header.push(`@@ -0,0 +1,${file.lines.length} @@`);
      } else if (
        file.status === "deleted" &&
        file.hasLineNumbers &&
        file.lines.every((l) => l.kind === "del")
      ) {
        header.push(`@@ -1,${file.lines.length} +0,0 @@`);
      }
    }

    const body = file.lines.map((line) => {
      switch (line.kind) {
        case "add":
          return `+${line.text}`;
        case "del":
          return `-${line.text}`;
        case "context":
          return ` ${line.text}`;
        case "hunk":
        case "meta":
          return line.text;
      }
    });
    if (
      file.noTrailingNewline &&
      !file.truncated &&
      body.length > 0 &&
      !body[body.length - 1].startsWith("\\ No newline at end of file")
    ) {
      body.push("\\ No newline at end of file");
    }
    blocks.push([...header, ...body].join("\n"));
  }
  return blocks.length > 0 ? `${blocks.join("\n\n")}\n` : "";
}
