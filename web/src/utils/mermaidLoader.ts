import type { ResolvedTheme } from "../theme";
import { type SanitizedSvgResult, sanitizeMermaidSvg } from "./svgSanitize";

export const MAX_MERMAID_SOURCE_CHARS = 20_000;
export const MAX_MERMAID_LINES = 400;
export const MAX_MERMAID_EDGES = 250;
export const MAX_MERMAID_STATEMENTS = 350;
export const MAX_MERMAID_NODES = 350;
export const MAX_MERMAID_SUBGRAPHS = 40;
export const MAX_MERMAID_SUBGRAPH_DEPTH = 10;
export const MAX_PENDING_MERMAID_JOBS = 24;

export class MermaidRenderError extends Error {
  readonly code: "size_limit" | "queue_full" | "cancelled" | "render_failed";

  constructor(
    message: string,
    code:
      | "size_limit"
      | "queue_full"
      | "cancelled"
      | "render_failed" = "render_failed",
  ) {
    super(message);
    this.name = "MermaidRenderError";
    this.code = code;
  }
}

export interface MermaidRenderResult extends SanitizedSvgResult {
  theme: ResolvedTheme;
}

type SvgRenderer =
  (typeof import("beautiful-mermaid"))["renderMermaidSVGAsync"];

type MermaidThemeOptions = {
  bg: string;
  fg: string;
  line: string;
  accent: string;
  surface: string;
  border: string;
  muted: string;
  font: string;
  transparent: boolean;
};

const LIGHT_THEME_OPTIONS: MermaidThemeOptions = {
  bg: "#ffffff",
  fg: "#0f172a",
  line: "#64748b",
  accent: "#4f46e5",
  surface: "#f8fafc",
  border: "#cbd5e1",
  muted: "#64748b",
  font: "Instrument Sans",
  transparent: false,
};

const DARK_THEME_OPTIONS: MermaidThemeOptions = {
  bg: "#0f172a",
  fg: "#f1f5f9",
  line: "#94a3b8",
  accent: "#818cf8",
  surface: "#1e293b",
  border: "#334155",
  muted: "#94a3b8",
  font: "Instrument Sans",
  transparent: false,
};

/**
 * Longest-match regex for Mermaid edge/relationship operators across flowchart,
 * sequence, state, class, and ER diagrams. ER cardinality runs are strictly
 * bounded (`{1,2}`) so long non-matching labels run in guaranteed O(N) time
 * without quadratic backtracking.
 */
const EDGE_OPERATOR_RE =
  /[|o}{]{1,2}(?:--|\.\.)[|o}{]{1,2}|<===|<-->|<==>|<\.->|-\.->|-\.-|===|==>|==|-->>|--x|--\)|->>|-x|-\)|-->|---|<\|--|--\|>|\*--|--\*|o--|--o|\.\.>|\.\.\|>|<\|?\.\.|--|\.\.|->/g;

const TEXT_ARROW_OPENERS = ["-- ", "== ", "-. "] as const;
const TEXT_ARROW_CLOSERS = [
  " -->",
  " ---",
  " ==>",
  " ===",
  " .->",
  " .-",
  " -.-",
] as const;

/**
 * Collapses Flowchart text-arrow forms matching `beautiful-mermaid`'s
 * `TEXT_ARROW_REGEX` (any opener `--`/`==`/`-.` followed by whitespace, a
 * non-empty label, whitespace, and any valid closer `-->`/`---`/`==>`/`===`/`.->`/
 * `.-`/`-.-`) into a single canonical ` --> ` operator in guaranteed **O(N)**
 * single-pass time. Tab characters are normalized to spaces and each closer's
 * next index is cached monotonically so unmatched openers never rescan the tail.
 */
function normalizeFlowchartTextArrows(rawLine: string): string {
  const line = rawLine.includes("\t") ? rawLine.replace(/\t+/g, " ") : rawLine;
  if (!line.includes("-- ") && !line.includes("== ") && !line.includes("-. ")) {
    return line;
  }

  // Monotonically advancing next-match position per closer guarantees O(N) total scans.
  const nextCloserPos = TEXT_ARROW_CLOSERS.map((closer) =>
    line.indexOf(closer),
  );
  if (nextCloserPos.every((pos) => pos === -1)) {
    return line;
  }

  let out = "";
  let i = 0;
  while (i < line.length) {
    let matchedOpenerLen = 0;
    for (const opener of TEXT_ARROW_OPENERS) {
      if (line.startsWith(opener, i)) {
        matchedOpenerLen = opener.length;
        break;
      }
    }
    if (matchedOpenerLen > 0) {
      const afterOpen = i + matchedOpenerLen;
      let bestCloseIdx = -1;
      let bestCloseLen = 0;
      for (let c = 0; c < TEXT_ARROW_CLOSERS.length; c++) {
        let pos = nextCloserPos[c];
        if (pos === -1) {
          continue;
        }
        if (pos < afterOpen) {
          pos = line.indexOf(TEXT_ARROW_CLOSERS[c], afterOpen);
          nextCloserPos[c] = pos;
        }
        if (pos >= afterOpen && (bestCloseIdx === -1 || pos < bestCloseIdx)) {
          bestCloseIdx = pos;
          bestCloseLen = TEXT_ARROW_CLOSERS[c].length;
        }
      }
      if (bestCloseIdx >= afterOpen) {
        out += " --> ";
        i = bestCloseIdx + bestCloseLen;
        continue;
      }
      // No valid closer remains anywhere after `afterOpen`; copy tail verbatim in O(1).
      out += line.slice(i);
      break;
    }
    out += line[i];
    i += 1;
  }
  return out;
}

const NAMED_XML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/**
 * Decodes XML character/named entities (`&#10;`, `&#x3e;`, `&#X0A;`, `&amp;`,
 * `&gt;`, etc.) to mirror `beautiful-mermaid`'s internal `decodeXML()` step so
 * entity-encoded newlines or `&`/`-->` operators cannot evade line/edge limits.
 */
function decodeXmlEntitiesForValidation(raw: string): string {
  if (!raw.includes("&")) {
    return raw;
  }
  return raw.replace(
    /&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([A-Za-z]+));/g,
    (match, dec?: string, hex?: string, named?: string) => {
      if (dec !== undefined) {
        const cp = Number.parseInt(dec, 10);
        if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
          try {
            return String.fromCodePoint(cp);
          } catch {
            return match;
          }
        }
        return match;
      }
      if (hex !== undefined) {
        const cp = Number.parseInt(hex, 16);
        if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
          try {
            return String.fromCodePoint(cp);
          } catch {
            return match;
          }
        }
        return match;
      }
      if (named !== undefined) {
        return NAMED_XML_ENTITIES[named.toLowerCase()] ?? match;
      }
      return match;
    },
  );
}

/**
 * Normalizes line endings and strips leading blank lines, single-line `%%`
 * comments, and single- or multi-line `%%{init:...}%%` directive blocks so
 * `beautiful-mermaid`'s header detector recognizes `sequenceDiagram` /
 * `classDiagram` / `erDiagram` / `xychart-beta` cleanly.
 */
export function preprocessMermaidSource(raw: string): string {
  let text = raw.replace(/\r\n?/g, "\n");
  while (text.length > 0) {
    text = text.replace(/^[ \t]*\n/, "");
    const leadingWs = text.match(/^[ \t]*/)?.[0] ?? "";
    const rest = text.slice(leadingWs.length);
    if (rest.startsWith("%%{")) {
      const closeIdx = rest.indexOf("}%%", 3);
      if (closeIdx >= 0) {
        text = rest.slice(closeIdx + 3);
        continue;
      }
      // Unclosed directive: drop to end of line so malformed input surfaces an error.
      const nlIdx = rest.indexOf("\n");
      text = nlIdx >= 0 ? rest.slice(nlIdx + 1) : "";
      continue;
    }
    if (rest.startsWith("%%")) {
      const nlIdx = rest.indexOf("\n");
      text = nlIdx >= 0 ? rest.slice(nlIdx + 1) : "";
      continue;
    }
    break;
  }
  return text.trim();
}

/**
 * Scans `line` left-to-right for edge operators while skipping operator tokens
 * nested inside bracketed/parenthesized/quoted node labels (`[...]`, `(...)`,
 * `"..."`) and `|...|` edge labels immediately following an arrow, so crafted
 * labels like `L0 & ... & L49 -->|a->b| R0 & ... & R49` cannot split a grouped
 * Cartesian edge pair to undercount edges.
 */
function findTopLevelEdgeOperators(
  line: string,
): Array<{ index: number; end: number }> {
  const matches: Array<{ index: number; end: number }> = [];
  const stickyRe = new RegExp(EDGE_OPERATOR_RE.source, "y");
  let i = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let inDoubleQuote = false;

  while (i < line.length) {
    const ch = line[i];
    if (inDoubleQuote) {
      if (ch === "\\" && i + 1 < line.length) {
        i += 2;
        continue;
      }
      if (ch === '"') {
        inDoubleQuote = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDoubleQuote = true;
      i += 1;
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "]" && bracketDepth > 0) {
      bracketDepth -= 1;
      i += 1;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
      i += 1;
      continue;
    }

    if (bracketDepth === 0 && parenDepth === 0) {
      stickyRe.lastIndex = i;
      const m = stickyRe.exec(line);
      if (m) {
        let end = i + m[0].length;
        // Skip an immediately attached `|edge label|` after the arrow so
        // operators inside `-->|a->b|` do not split the right-hand node group.
        let ws = end;
        while (ws < line.length && (line[ws] === " " || line[ws] === "\t")) {
          ws += 1;
        }
        if (line[ws] === "|") {
          const closePipe = line.indexOf("|", ws + 1);
          if (closePipe > ws) {
            end = closePipe + 1;
          }
        }
        matches.push({ index: i, end });
        i = end;
        continue;
      }
    }
    i += 1;
  }

  return matches;
}

/**
 * Estimates the expanded edge count across a Mermaid source, including
 * Cartesian expansion of Mermaid `&` grouped endpoints (e.g. `A & B --> C & D`
 * expands to 2 * 2 = 4 edges) so grouped chains cannot bypass the layout cap.
 */
export function estimateMermaidEdgeCount(source: string): number {
  let totalEdges = 0;
  for (const rawLine of source.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("%%")) {
      continue;
    }
    const line = normalizeFlowchartTextArrows(trimmed);
    const matches = findTopLevelEdgeOperators(line);
    if (matches.length === 0) {
      continue;
    }
    // Split line into node-group segments around the matched edge operators.
    const segments: string[] = [];
    let cursor = 0;
    for (const op of matches) {
      segments.push(line.slice(cursor, op.index));
      cursor = op.end;
    }
    segments.push(line.slice(cursor));

    const groupSizes = segments.map((seg) => seg.split("&").length);

    let lineEdges = 0;
    for (let i = 0; i < matches.length; i++) {
      lineEdges += groupSizes[i] * groupSizes[i + 1];
    }

    // Belt-and-suspenders: if an unclosed bracket or diamond `{a->b}` still
    // splits a grouped edge pair, bound by the product of the two largest
    // `&`-groups on the line as well.
    let top1 = 0;
    let top2 = 0;
    for (const size of groupSizes) {
      if (size >= top1) {
        top2 = top1;
        top1 = size;
      } else if (size > top2) {
        top2 = size;
      }
    }
    totalEdges += Math.max(lineEdges, top1 * top2);
    if (totalEdges > MAX_MERMAID_EDGES) {
      return totalEdges;
    }
  }
  return totalEdges;
}

/**
 * Counts semicolon-separated statements, `&`-chained node entries, and
 * `subgraph` count / nesting depth so isolated-node semicolon or `&` bombs
 * (`n1;n2;...` or `n0&n1&...`) and deeply nested subgraphs cannot freeze
 * synchronous ELK layout.
 */
function validateMermaidStructuralLimits(decoded: string): void {
  let statements = 0;
  let nodeRefs = 0;
  let subgraphCount = 0;
  let subgraphDepth = 0;

  for (const rawLine of decoded.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("%%")) {
      continue;
    }
    for (const rawStmt of trimmed.split(";")) {
      const stmt = rawStmt.trim();
      if (!stmt) {
        continue;
      }
      statements += 1;
      if (statements > MAX_MERMAID_STATEMENTS) {
        throw new MermaidRenderError(
          `Diagram has too many statements to render safely (${statements}+ > ${MAX_MERMAID_STATEMENTS} limit) — switch to Source to inspect.`,
          "size_limit",
        );
      }
      nodeRefs += stmt.split("&").length;
      if (nodeRefs > MAX_MERMAID_NODES) {
        throw new MermaidRenderError(
          `Diagram has too many node entries to render safely (${nodeRefs}+ > ${MAX_MERMAID_NODES} limit) — switch to Source to inspect.`,
          "size_limit",
        );
      }
      if (/^subgraph\b/i.test(stmt)) {
        subgraphCount += 1;
        subgraphDepth += 1;
        if (subgraphCount > MAX_MERMAID_SUBGRAPHS) {
          throw new MermaidRenderError(
            `Diagram has too many subgraphs to render safely (${subgraphCount} > ${MAX_MERMAID_SUBGRAPHS} limit) — switch to Source to inspect.`,
            "size_limit",
          );
        }
        if (subgraphDepth > MAX_MERMAID_SUBGRAPH_DEPTH) {
          throw new MermaidRenderError(
            `Diagram exceeds subgraph nesting limit (depth ${subgraphDepth} > ${MAX_MERMAID_SUBGRAPH_DEPTH} limit) — switch to Source to inspect.`,
            "size_limit",
          );
        }
      } else if (/^end$/i.test(stmt) && subgraphDepth > 0) {
        subgraphDepth -= 1;
      }
    }
  }
}

export function validateMermaidRawLimits(raw: string): void {
  if (raw.length > MAX_MERMAID_SOURCE_CHARS) {
    throw new MermaidRenderError(
      `Diagram is too large to render safely (${raw.length.toLocaleString()} chars > ${MAX_MERMAID_SOURCE_CHARS.toLocaleString()} limit) — switch to Source to inspect.`,
      "size_limit",
    );
  }
  // Count newlines without allocating a full split array on oversized raw input.
  let lineCount = 1;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
    if (
      ch === 10 /* \n */ ||
      (ch === 13 /* \r */ && raw.charCodeAt(i + 1) !== 10)
    ) {
      lineCount += 1;
      if (lineCount > MAX_MERMAID_LINES) {
        throw new MermaidRenderError(
          `Diagram has too many lines to render safely (${lineCount}+ > ${MAX_MERMAID_LINES} limit) — switch to Source to inspect.`,
          "size_limit",
        );
      }
    }
  }
}

export function validateMermaidComplexity(source: string): void {
  if (!source) {
    throw new MermaidRenderError("Diagram source is empty", "render_failed");
  }
  validateMermaidRawLimits(source);
  const decoded = decodeXmlEntitiesForValidation(source);
  if (decoded !== source) {
    // Re-check line/char limits AFTER XML entity decoding because `beautiful-mermaid`
    // runs `decodeXML()` before parsing (`&#10;` / `&#X0A;` / `&#38;` / `&#62;`).
    validateMermaidRawLimits(decoded);
  }
  validateMermaidStructuralLimits(decoded);
  const edgeCount = estimateMermaidEdgeCount(decoded);
  if (edgeCount > MAX_MERMAID_EDGES) {
    throw new MermaidRenderError(
      `Diagram exceeds complexity limit (${edgeCount} edges > ${MAX_MERMAID_EDGES} limit) — switch to Source to inspect.`,
      "size_limit",
    );
  }
}

type RawRendererFn = (
  code: string,
  options: MermaidThemeOptions,
) => Promise<string> | string;

let rendererPromise: Promise<SvgRenderer> | null = null;
let testRendererOverride: RawRendererFn | null = null;

async function invokeRenderer(
  code: string,
  theme: ResolvedTheme,
  isCancelled: () => boolean,
): Promise<string> {
  const opts = theme === "dark" ? DARK_THEME_OPTIONS : LIGHT_THEME_OPTIONS;
  if (testRendererOverride) {
    if (isCancelled()) {
      throw new MermaidRenderError("Cancelled", "cancelled");
    }
    return await testRendererOverride(code, opts);
  }
  if (!rendererPromise) {
    rendererPromise = import("beautiful-mermaid")
      .then((module) => module.renderMermaidSVGAsync)
      .catch((err) => {
        rendererPromise = null;
        throw err;
      });
  }
  const renderSvg = await rendererPromise;
  if (isCancelled()) {
    throw new MermaidRenderError("Cancelled", "cancelled");
  }
  return await renderSvg(code, opts);
}

interface PendingJob {
  blockKey: string;
  preprocessedCode: string;
  theme: ResolvedTheme;
  cancelled: boolean;
  resolve: (result: MermaidRenderResult) => void;
  reject: (error: Error) => void;
}

const pendingJobs = new Map<string, PendingJob>();
const activeJobs = new Map<string, PendingJob>();
let workerRunning = false;

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

async function drainQueue(): Promise<void> {
  if (workerRunning) {
    return;
  }
  workerRunning = true;
  try {
    while (pendingJobs.size > 0) {
      const nextEntry = pendingJobs.entries().next().value as
        [string, PendingJob] | undefined;
      if (!nextEntry) {
        break;
      }
      const [key, job] = nextEntry;
      pendingJobs.delete(key);
      if (job.cancelled) {
        job.reject(new MermaidRenderError("Cancelled", "cancelled"));
        continue;
      }

      activeJobs.set(key, job);
      try {
        // Yield before running synchronous ELK layout so React can paint spinners
        // and keep scrolling/clicks responsive across multiple diagrams.
        await yieldToEventLoop();

        if (job.cancelled) {
          job.reject(new MermaidRenderError("Cancelled", "cancelled"));
          continue;
        }

        const rawSvg = await invokeRenderer(
          job.preprocessedCode,
          job.theme,
          () => job.cancelled,
        );
        if (job.cancelled) {
          job.reject(new MermaidRenderError("Cancelled", "cancelled"));
          continue;
        }
        const sanitized = sanitizeMermaidSvg(rawSvg);
        job.resolve({
          ...sanitized,
          theme: job.theme,
        });
      } catch (err) {
        if (err instanceof MermaidRenderError) {
          job.reject(err);
        } else {
          job.reject(
            new MermaidRenderError(
              err instanceof Error
                ? err.message
                : "Failed to render Mermaid diagram",
              "render_failed",
            ),
          );
        }
      } finally {
        if (activeJobs.get(key) === job) {
          activeJobs.delete(key);
        }
      }
    }
  } finally {
    workerRunning = false;
    if (pendingJobs.size > 0) {
      void drainQueue();
    }
  }
}

/**
 * Schedules a lazy, coalesced Mermaid diagram render for `blockKey`.
 * Calling again with the same `blockKey` supersedes any queued or yielding job
 * for that block (rejecting the superseded promise with code `"cancelled"`).
 */
export function scheduleMermaidRender(
  blockKey: string,
  code: string,
  theme: ResolvedTheme,
): Promise<MermaidRenderResult> {
  // Enforce raw bounds BEFORE preprocessing so massive leading comments/blanks
  // cannot bypass char/line caps or allocate huge split arrays.
  let preprocessed: string;
  try {
    validateMermaidRawLimits(code);
    preprocessed = preprocessMermaidSource(code);
    validateMermaidComplexity(preprocessed);
  } catch (err) {
    return Promise.reject(
      err instanceof MermaidRenderError
        ? err
        : new MermaidRenderError(
            err instanceof Error ? err.message : "Invalid Mermaid source",
            "render_failed",
          ),
    );
  }

  // Mark any currently yielding / loading job for this blockKey as superseded so
  // it skips synchronous ELK layout once control returns from the yield.
  const active = activeJobs.get(blockKey);
  if (active) {
    active.cancelled = true;
  }

  const existing = pendingJobs.get(blockKey);
  if (existing) {
    existing.cancelled = true;
    pendingJobs.delete(blockKey);
    existing.reject(new MermaidRenderError("Superseded render", "cancelled"));
  } else if (pendingJobs.size >= MAX_PENDING_MERMAID_JOBS) {
    return Promise.reject(
      new MermaidRenderError(
        "Too many diagrams rendering at once — click Retry or view Source.",
        "queue_full",
      ),
    );
  }

  return new Promise<MermaidRenderResult>((resolve, reject) => {
    pendingJobs.set(blockKey, {
      blockKey,
      preprocessedCode: preprocessed,
      theme,
      cancelled: false,
      resolve,
      reject,
    });
    void drainQueue();
  });
}

/** Cancels any queued or yielding render job for `blockKey` (e.g. on unmount). */
export function cancelMermaidRender(blockKey: string): void {
  const active = activeJobs.get(blockKey);
  if (active) {
    active.cancelled = true;
  }
  const existing = pendingJobs.get(blockKey);
  if (existing) {
    existing.cancelled = true;
    pendingJobs.delete(blockKey);
    existing.reject(new MermaidRenderError("Cancelled", "cancelled"));
  }
}

/** Test-only hook to inject a deterministic renderer and reset queue state. */
export function __setMermaidRendererForTests(fn: RawRendererFn | null): void {
  testRendererOverride = fn;
  for (const [, job] of activeJobs) {
    job.cancelled = true;
  }
  activeJobs.clear();
  for (const [, job] of pendingJobs) {
    job.cancelled = true;
    job.reject(new MermaidRenderError("Reset", "cancelled"));
  }
  pendingJobs.clear();
}
