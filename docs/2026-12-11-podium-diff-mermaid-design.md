# Podium Diff Rendering & Mermaid Diagram Rendering Design

**Status:** Revision 3 (Final — addressing Round 2 Design Review Council feedback)
**Date:** 2026-12-11
**Scope:** Podium Web UI (`web/src/`, `web/index.html`, `web/public/theme-init.js`), Podium HTML CSP & static-file 404 handling (`src/server/routes/staticRoutes.ts`), `.agents/skills/podium-e2e/SKILL.md`, and Docs (`README.md`, `docs/README.md`)

---

## Goals & Non-Goals

### Goals

1. **Rich, Truthful Diff Rendering (`DiffView`):**
   - Automatically render structured unified diffs inside **expanded `file_edit` tool cards** (`ToolStepRow`) across all 4 supported agents, failing closed cleanly to raw `Input`/`Output` whenever a tool payload cannot establish an unambiguous diff:
     - **Codex:** `apply_patch` (`*** Begin Patch` ... `*** End Patch`, `*** Update File:`, `*** Add File:`, `*** Delete File:`, `*** Move to:`, `*** End of File`, bare or labeled `@@`, CRLF normalization, streaming/unclosed patch tolerance), whether `step.input` is a raw string, an object carrying `input` / `patch` / `diff` / `old_string`+`new_string`, or a `CommandExecution` shell call (`toolKind === "command"`) whose `command` string starts with `apply_patch` and embeds a `*** Begin Patch` heredoc.
     - **Claude Code:** `Edit` (`{ file_path, old_string, new_string, replace_all? }`), `MultiEdit` (`{ file_path, edits: [{ old_string, new_string, replace_all? }] }` — matched by normalized tool name as well as `toolKind === "file_edit"`), `Write` (`{ file_path, content }` — rendered as a **Write preview** with `hasExactDiffStats: false` because the preimage is unknown), and `NotebookEdit` (`{ notebook_path, new_source, edit_mode? }` — rendered as a **Cell edit preview** according to `edit_mode`).
     - **GitHub Copilot CLI:** `edit` (`{ path, old_str, new_str }` or `old_string`/`new_string`), `str_replace_editor` (`command: "str_replace" | "create" | "insert"`), `create` (`{ path, file_text }` or `content`), `apply_patch`, `replace_string_in_file`. Safely `JSON.parse`s object-shaped JSON strings when Copilot forwards raw `data.arguments` as a string.
     - **Antigravity (`agy`):** `edit_file` (`{ Path, Target, Replacement }` and `{ Path, Edits: [{ Target, Replacement }] }`), `write_file` (`{ Path, Content, Overwrite?, Append? }` — explicitly coerces stringified booleans `"true"`/`"false"` because `unwrapAgyToolArgs` leaves bare primitives as strings; distinguishes `Added`, `Write`, and `Append`; when `unwrapAgyToolArgs` JSON-parsed a `.json` file's `Content` into an object/array, renders a clearly labeled `"formatted JSON preview"` with `hasExactDiffStats: false`), `replace_file_content` (`{ TargetFile, TargetContent, ReplacementContent }`), and `multi_replace_file_content` (`{ TargetFile, ReplacementChunks: [{ TargetContent, ReplacementContent }] }`).
   - Automatically render fenced ` ```diff ` and ` ```patch ` code blocks inside assistant Markdown replies (`assistant_final`) using the same `DiffView` component.
   - Display **truthful** per-file headers: file path, status badge (`Added`, `Modified`, `Deleted`, `Renamed`, `Write`, `Append`, `Cell edit`), optional `badgeNote` (`replace all`, `formatted JSON preview`, `insert cell`, `delete cell`), and `+N`/`-M` totals **only when the payload establishes exact net counts** (suppressed for unknown-preimage writes, `replace_all`, multi-chunk edits where chunks may overlap, truncated/unclosed patches, and re-serialized JSON previews).
   - Display dual old/new line-number gutters (`aria-hidden="true"`, `select-none`) **only when absolute file line numbers are genuinely known** (unified diffs with `@@ -a,b +c,d @@` or full-file writes starting at line 1); omit gutters for snippet replacements and line-numberless `apply_patch` hunks so mid-file snippets are never falsely numbered starting at line 1.
   - Build rows with flex/CSS grid (`<div>`, never `<table>`, avoiding `.podium-markdown table` border/padding collisions), keep `+`/`-`/` ` signs selectable (not `select-none`), enforce aggregate input/batch/file/row/LCS budgets, support large-diff collapse (`> 120` lines -> initial `80` lines with **Show all** up to the hard cap), provide a **Copy** button (clean unified diff without gutters via shared `copyTextToClipboard` with `execCommand` fallback), and provide a **Diff / Raw** toggle on tool cards while preserving error & non-error tool output visibility.
2. **Zero-DOM, Sandboxed, Lazy-Loaded Mermaid Diagram Rendering (`MermaidBlock`):**
   - Render fenced ` ```mermaid ` blocks inside assistant Markdown replies (`assistant_final`) across the 6 core engineering diagram types: **Flowcharts (`graph`/`flowchart`), Sequence (`sequenceDiagram`), State (`stateDiagram` / `stateDiagram-v2`), Class (`classDiagram`), Entity-Relationship (`erDiagram`), and XY Charts (`xychart-beta`)**.
   - **Architecture Decision — `beautiful-mermaid@1.1.3` (zero-DOM pure-JS SVG generator) + strict XML/SVG allowlist sanitizer + `<img src={blobUrl}>` isolation boundary:**
     - `beautiful-mermaid` generates pure SVG strings without touching Podium's `document.body` (eliminating pre-sanitization DOM XSS/resource-fetch races, `<foreignObject>`, `<script>`, and `%%{init}%%` security overrides), and bundles via dynamic `import("beautiful-mermaid")` into **one single lazy chunk** (~1.5 MB minified / ~470 KB gzipped, **0 bytes** added to Podium's initial entry chunk and **<= +600 KB** compressed `.vsix` delta).
     - Before creating a `Blob` URL, `sanitizeMermaidSvg()` validates the XML with a **strict element + attribute + namespace allowlist** (explicitly dropping `xml:base`, `on*`, `foreignObject`, `script`, `image`, `a`, nested `<svg>`, any non-`#id` `url(...)`, and `beautiful-mermaid`'s default Google Fonts `@import`), and rejects zero-dimension / empty SVGs (`width <= 0 || height <= 0` or zero visible shape/text nodes) as render errors.
     - Displaying the sanitized SVG solely via `<img src={blobUrl}>` leverages browser SVG-as-Image isolation: **scripts cannot run**, **external subresources are blocked by the browser engine**, **diagram `<style>` cannot escape into Podium's UI**, and **zero SVG IDs enter Podium's DOM** (eliminating duplicate-ID lightbox bugs).
   - **Strict Podium HTML CSP (`src/server/routes/staticRoutes.ts` + `web/public/theme-init.js`):**
     - Move `web/index.html`'s tiny inline theme-boot `<script>` to `web/public/theme-init.js` (`<script src="/podium/theme-init.js"></script>`).
     - Serve every Podium HTML response (`targetPath === indexPath` AND `503 MISSING_UI_HTML`) with:
       ```
       Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; form-action 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'
       ```
     - Attach `X-Content-Type-Options: nosniff` on **all** static responses, and return `404` (never `index.html`) for missing static file requests (paths under `assets/` or ending in static file extensions like `.js`, `.css`, `.svg`, `.ico`, `.png`, `.json`, `.map`).
   - **Theme sync, accessibility, & interactive controls:** Sync light/dark theme via concrete color palettes passed to `beautiful-mermaid`, offer **Diagram / Source** toggle, **Copy source**, accessible hidden source reference (`aria-describedby`) for screen readers, **Expand** portal lightbox (`inert` on `#root`, body scroll lock, initial focus inside dialog, bidirectional `Tab`/`Shift+Tab` trap across enabled controls, `Escape`/backdrop close, visible focus restoration with `[data-modal-focus-fallback]`, explicit-width `50%`–`300%` zoom + reset), and graceful inline error fallback (`[data-testid="mermaid-error"]` + raw source) for syntax errors or unsupported diagram types (`pie`, `gantt`, `mindmap`, etc.).

### Non-Goals

- Side-by-side split diff viewer (unified diff works cleanly across desktop & mobile).
- General programming-language syntax highlighting for non-diff code fences (avoids Shiki/Prism bundle bloat).
- Clickable links or interactive JS callbacks inside Mermaid diagrams.
- Shipping full `mermaid@12.x` (40–60 chunks / multi-MB VSIX bloat + in-DOM rendering surface) for niche experimental diagram types (`mindmap`, `kanban`, `sankey`, `gitGraph`, `pie`, `gantt`). Unsupported Mermaid types gracefully show a clear notice + raw source.

---

## Implementation Spike Gate (First Step of Implementation)

Before building UI integration on top of `beautiful-mermaid@1.1.3`, immediately verify in the real repo build:

1. Install `beautiful-mermaid@^1.1.3` in `web/package.json` and run `pnpm --filter @agent-maestro/podium-web build`.
2. Verify **exact** emitted chunk layout under `dist/web/assets/`: confirm initial entry `index-*.js` has **0 bytes** of `beautiful-mermaid` / `elkjs` (no hoisted shared chunk or modulepreload pulling it into initial load) and record the exact minified + gzipped lazy chunk size.
3. Verify zero CSP violations under `script-src 'self'` (confirm `beautiful-mermaid` + `elkjs` use no `eval`, no `new Function`, and no `blob:` Web Workers).
4. Snapshot raw SVG output across all 6 diagram types (`flowchart`, `sequenceDiagram`, `stateDiagram-v2`, `classDiagram`, `erDiagram`, `xychart-beta`) to confirm every legitimate SVG element & attribute emitted by `beautiful-mermaid@1.1.3` is preserved by `svgSanitize.ts`'s strict allowlist.

---

## Architecture & Module Breakdown

```
src/server/routes/
  staticRoutes.ts         # CSP on all HTML responses (index.html + 503), nosniff on all responses,
                          # clean 404 for missing static extensions (.js/.css/.svg/etc.)
web/public/
  theme-init.js           # Extracted FOUC-free theme boot script loaded via /podium/theme-init.js
web/index.html            # Replaces inline <script> with <script src="/podium/theme-init.js"></script>
web/src/
  utils/
    clipboard.ts          # Shared copyTextToClipboard (navigator.clipboard + execCommand fallback)
    diff.ts               # Pure TS: unified diff parser, Codex apply_patch parser, bounded LCS diff,
                          # multi-agent file_edit tool extractor, unified diff serializer
    diff.test.ts          # Unit tests + real 4-driver normalizer-to-diff boundary fixtures
    svgSanitize.ts        # Strict allowlist XML/SVG sanitizer (elements, namespaces, attributes,
                          # CSS rule/property cleaner, fragment-only url(#id), parsererror + empty-SVG check)
    svgSanitize.test.ts   # Adversarial XSS, xml:base, CSS escape, fill=url(...), parsererror, empty-SVG tests
    mermaidLoader.ts      # Lazy `await import("beautiful-mermaid")`, leading %% comment strip,
                          # source/line/edge caps, bounded coalescing scheduler w/ unmount cancel & yield
    mermaidLoader.test.ts # Queue recovery, global queue cap, unmount cancel, %%{init}%%+sequenceDiagram,
                          # empty/malformed sequenceDiagram rejection, adversarial payload tests
  components/
    DiffView.tsx          # Grid/flex unified diff viewer (truthful headers/stats/gutters,
                          # large-diff collapse/expand, selectable +/- signs, Copy unified diff)
    DiffView.test.tsx     # Vitest tests for DiffView rendering, truncation, write/append/replace_all, copy
    MermaidBlock.tsx      # Lazy Mermaid block rendering via `<img src={blobUrl}>` + Diagram/Source toggle,
                          # Copy, accessible sr-only source, Portal Lightbox (inert + Tab trap + zoom)
    MermaidBlock.test.tsx # Vitest tests: success, error, unsupported type, toggle, theme switch race,
                          # stale discard, lightbox inert/initial-focus/Tab-trap/ESC/focus-restore
    MarkdownContent.tsx   # Stable React-Markdown v10 wrapper inspecting HAST `node` on `pre`
                          # + React Context for `resolvedTheme` / `isStreaming` (zero remounts)
    TranscriptItem.tsx    # Immutable step updates in buildTranscriptBlocks + mounted-on-expand
                          # ToolStepDetails (Diff/Raw toggle + output preservation) + MarkdownContent
    TranscriptPane.tsx    # Passes `resolvedTheme` and trailing-block `isStreaming` to TranscriptBlockView
  App.tsx                 # Passes `resolvedTheme` from `useTheme()` to TranscriptPane
```

---

## Detailed Design

### 1. Pure Diff Engine (`web/src/utils/diff.ts`)

#### Data Model & Truthful Semantics

```ts
export type DiffLineKind = "context" | "add" | "del" | "hunk" | "meta";

export type DiffFileStatus =
  | "modified"
  | "added"
  | "deleted"
  | "renamed"
  | "write" // Unknown-preimage full-file write (Claude Write, Agy write_file Overwrite)
  | "append" // File append (Agy write_file Append="true")
  | "cell_edit"; // Notebook cell edit (Claude NotebookEdit)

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
  /** Optional clarifying tag (e.g. "replace all", "formatted JSON preview", "insert cell"). */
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
  /** True only when every file has exact net diff stats and nothing was truncated. */
  hasExactTotalStats: boolean;
  truncated?: boolean;
}
```

#### Aggregate Resource & DoS Budgets (Checked BEFORE Splitting / Allocating)

- `MAX_DIFF_INPUT_CHARS = 250_000` (enforced across the entire payload / Markdown fence before splitting lines).
- `MAX_BATCH_EDITS = 100` (hard entry traversal cap on `edits` / `Edits` / `ReplacementChunks` arrays so batches of thousands of empty/no-op edits cannot spin the UI thread).
- `MAX_DIFF_FILES = 64` (remaining files omitted with `truncated: true`).
- `MAX_TOTAL_RENDER_LINES = 2_000` across **all files combined**.
- `MAX_LCS_LINES_PER_SIDE = 500` and `MAX_TOTAL_LCS_CELLS = 250_000` **aggregate across an entire batch** (after O(N) common prefix/suffix trimming; exceeding the cell cap falls back to O(N) single `-`/`+` block).
- Empty-string safety: `splitDiffLines("")` returns `[]` (never `[""]`); normalizes `\r\n` -> `\n` and strips at most one single trailing `\n` while preserving intentional trailing blank lines.

#### Parsers & Multi-Agent Extractor Rules

1. **Standard Unified Diff (`parseUnifiedDiff(text, { allowHeaderless })`):**
   - `allowHeaderless` is `true` **only** for fenced ` ```diff ` / ` ```patch ` Markdown blocks (never for tool outputs).
   - Headered unified diff requires `diff --git` or (`--- ` + `+++ `) or valid `@@ -a[,b] +c[,d] @@`. Sets `hasLineNumbers: true` when `@@` carries numeric offsets, and validates that every hunk's actual observed old/new line counts satisfy its declared `@@ -oldStart,oldCount +newStart,newCount @@` counts before setting `hasExactDiffStats: true` (a truncated hunk fails count validation and suppresses exact totals!).
   - Strict headerless mode (Markdown fences only): requires **every non-empty line** to start with `+`, `-`, ` `, or `\ `, at least one `+` line (or at least one `-` line without resembling a plain `- bullet` Markdown list with zero `+` lines), and sets `hasLineNumbers: false`, `hasExactDiffStats: !truncated`.
2. **Codex `apply_patch` (`parseCodexApplyPatch(text)`):**
   - Strips optional heredoc wrapper (`apply_patch <<'EOF' ... EOF` / `apply_patch <<"EOF" ... EOF` / `apply_patch <<EOF ... EOF`), including when wrapped inside `bash -lc "..."` or an argv array (`["bash", "-lc", "apply_patch <<'EOF'..."]`).
   - Parses `*** Begin Patch` ... `*** End Patch` (tolerant of missing `*** End Patch`, setting `truncated: true` and `hasExactDiffStats: false` if `*** End Patch` is absent so incomplete streaming patches never claim final totals), `*** Update File:`, `*** Move to:`, `*** Add File:`, `*** Delete File:`, `*** End of File`, and bare or labeled `@@`.
   - `*** Add File:` -> `status: "added"`, `hasLineNumbers: true` (`newLine: 1..N`).
   - `*** Update File:` -> `hasLineNumbers: false`.
   - `*** Delete File:` -> `hasLineNumbers: false`; sets `hasExactDiffStats: false` whenever the patch omits the deleted lines (zero `-` lines recorded).
3. **Multi-Agent Tool Extractor (`extractToolStepDiff(step)`):**
   - Runs when:
     - `step.toolKind === "file_edit"`, OR
     - `normalizeToolName(step.name)` is in the explicit edit tool allowlist (`apply_patch`, `edit`, `multiedit`, `write`, `notebookedit`, `create`, `str_replace_editor`, `replace_string_in_file`, `edit_file`, `write_file`, `replace_file_content`, `multi_replace_file_content`), OR
     - `step.toolKind === "command"` and `step.input` contains a command string (or joined argv array) containing `apply_patch` and `*** Begin Patch`.
   - Unwraps JSON-encoded object strings (`typeof step.input === "string"` starting with `{`) cleanly for Copilot `data.arguments`.
   - Coerces booleans via `isTruthyFlag(v)` (`v === true || v === "true"`) for Antigravity `unwrapAgyToolArgs`.
   - Truthful stats & gutter enforcement:
     - Single snippet replacement (`Edit`, `edit`, `edit_file`, `replace_file_content`, `str_replace_editor` `str_replace`) -> `hasLineNumbers: false`; `hasExactDiffStats: !truncated` (unless `replace_all` is truthy -> `hasExactDiffStats: false`, `badgeNote: "replace all"`).
     - Multi-chunk `MultiEdit` / `Edits` / `ReplacementChunks` with `> 1` chunk -> `hasExactDiffStats: false` (chunks may overlap), `hasLineNumbers: false`; single chunk without `replace_all` -> `hasExactDiffStats: !truncated`, `hasLineNumbers: false`.
     - `Write` or `write_file` (`Overwrite` truthy) -> `status: "write"`, `hasExactDiffStats: false`, `hasLineNumbers: true`.
     - `write_file` (`Append` truthy) -> `status: "append"`, `hasExactDiffStats: false`, `hasLineNumbers: false`.
     - `write_file` (new file) or `create` -> `status: "added"`, `hasExactDiffStats: !truncated`, `hasLineNumbers: true`.
     - Antigravity non-string `Content` (JSON-decoded object/array) -> `JSON.stringify(content, null, 2)`, `badgeNote: "formatted JSON preview"`, `hasExactDiffStats: false`, `hasLineNumbers: false` (synthetic line breaks!).
     - `NotebookEdit` -> `status: "cell_edit"`, `hasExactDiffStats: false`, `badgeNote: "insert cell" | "delete cell" | "replace cell"`.
     - Restricted output fallback: ONLY when normalized tool name is `apply_patch` and `step.input` produced no diff, check `step.output` for `*** Begin Patch` or headered unified diff (`allowHeaderless: false`).
   - `formatParsedDiffForCopy(diff)`: serializes any `ParsedDiff` to clean unified diff text (no gutter numbers, real `+`/`-`/` ` prefixes) for the **Copy** button.

### 2. Diff Viewer UI (`web/src/components/DiffView.tsx`) & `TranscriptItem.tsx`

- **Immutable step updates (`TranscriptItem.tsx`):** Update `buildTranscriptBlocks` so pairing `tool_result` or updating `tool_call` creates a fresh `PairedToolStep` object (never mutating `existing.input` or `existing.output` in place).
- **Mounted-on-expand `ToolStepDetails`:** Only rendered when `open === true` inside `ToolStepRow`, memoizing `extractToolStepDiff(step)` with deps `[step.name, step.toolKind, step.input, step.output]` so collapsed rows incur zero diff cost and streaming updates always re-compute cleanly.
- **Flex/Grid rows (`DiffView.tsx`):** Zero `<table>` markup inside `data-testid="diff-view"`.
  - File header (`data-testid="diff-file-header"`): path (+ rename arrow), status badge, optional `badgeNote`, `+N` / `-M` counters (rendered ONLY when `file.hasExactDiffStats`), and **Copy** button (`data-testid="diff-copy-button"`).
  - Line gutters (`aria-hidden="true"`, `select-none`) rendered ONLY when `file.hasLineNumbers`.
  - Sign column (`+`, `-`, ` `) NOT `select-none`.
  - `overflow-x-auto` container with `min-w-max` inner grid so horizontal scrolling stays inside the card on desktop and `390x844` mobile.
  - Large diff collapse: files with `> 120` lines show first `80` lines with `Show all N lines` (`data-testid="diff-expand-all"`) / `Collapse`.
  - In `ToolStepDetails` **Diff** mode: display prominent red error box if `step.isError || step.status === "error"`, or a compact muted 1-line output summary when non-error `step.output` is non-empty (plus **Diff / Raw** segmented toggle `data-testid="tool-diff-toggle"`).

### 3. Strict Allowlist SVG Sanitizer (`web/src/utils/svgSanitize.ts`)

`sanitizeMermaidSvg(rawSvg: string): SanitizedSvgResult` (`{ svg: string; width: number; height: number; ariaLabel?: string }`):

1. Parse with `new DOMParser().parseFromString(rawSvg, "image/svg+xml")`.
2. Fail closed (`throw new Error(...)`) if:
   - `doc.getElementsByTagName("parsererror").length > 0` (catches descendant `<parsererror>` in browsers & `happy-dom`), OR
   - `!root || root.localName !== "svg" || root.namespaceURI !== "http://www.w3.org/2000/svg"`.
3. **Strict element + namespace allowlist:** Keep ONLY elements in `http://www.w3.org/2000/svg` whose `localName` is in:
   `svg` (root only — strip nested `<svg>`), `g`, `defs`, `style`, `title`, `desc`, `path`, `rect`, `circle`, `ellipse`, `line`, `polyline`, `polygon`, `text`, `tspan`, `marker`, `clipPath`, `linearGradient`, `radialGradient`, `stop`, `pattern`, `symbol`, `use`.
   Everything else (`script`, `foreignObject`, `iframe`, `object`, `embed`, `image`, `feImage`, `a`, `animate*`, `set`, `handler`, `form`, etc.) is removed.
4. **Strict attribute + namespace allowlist:** On every kept element, inspect every attribute and **drop any attribute** unless:
   - Its namespace is `null` (or `xmlns` on root `<svg>`, or `http://www.w3.org/1999/xlink` ONLY for `href`), **explicitly dropping `xml:base`, `xml:*`, `on*`, and unknown namespaces/attributes**; AND
   - Its `localName` is in the strict allowlist:
     `xmlns`, `viewBox`, `width`, `height`, `x`, `y`, `x1`, `y1`, `x2`, `y2`, `cx`, `cy`, `r`, `rx`, `ry`, `d`, `points`, `transform`, `fill`, `fill-opacity`, `fill-rule`, `stroke`, `stroke-width`, `stroke-dasharray`, `stroke-dashoffset`, `stroke-linecap`, `stroke-linejoin`, `stroke-opacity`, `opacity`, `marker-start`, `marker-mid`, `marker-end`, `markerWidth`, `markerHeight`, `refX`, `refY`, `orient`, `markerUnits`, `id`, `class`, `style`, `text-anchor`, `dominant-baseline`, `alignment-baseline`, `dy`, `dx`, `font-family`, `font-size`, `font-weight`, `font-style`, `letter-spacing`, `clip-path`, `offset`, `stop-color`, `stop-opacity`, `gradientUnits`, `gradientTransform`, `preserveAspectRatio`, `role`, `aria-label`, `href`.
   - Value validation on allowed attributes:
     - `href` / `xlink:href`: MUST strictly match `^#[A-Za-z0-9_.:-]+$`, else dropped.
     - `style`: passed through strict CSS declaration sanitizer (below); if empty after cleaning, dropped.
     - All other attributes: if value contains `\` or `url(` (case-insensitive) or `expression(` or `javascript:`, drop unless every `url(...)` argument strictly matches `^#[A-Za-z0-9_.:-]+$` and no backslash/forbidden token is present.
5. **Strict `<style>` & inline CSS cleaner (`sanitizeSvgCss`):**
   - Strip all `/* ... */` comments.
   - Strip all `@import ...;` / `@font-face { ... }` / `@charset ...;` at-rules cleanly (preserving subsequent multi-line `svg { ... }` and `text { ... }` rules!).
   - Reject/drop any declaration containing `\`, `expression(`, `behavior`, `-moz-binding`, `javascript:`, `vbscript:`, `image-set(`, `cross-fade(`, or any `url(...)` whose unquoted trimmed argument does NOT match `^#[A-Za-z0-9_.:-]+$`.
   - Explicitly preserves CSS custom properties (`--bg`, `--fg`, `--_*`), `var(...)`, `color-mix(...)`, `font-family`, `background`, colors, strokes, and typography emitted by `beautiful-mermaid`.
6. **Non-empty & valid-dimension verification:**
   - Parse numeric `width` and `height` (falling back to `viewBox` `w`/`h`). Reject if `!(width > 0 && height > 0)`.
   - Verify at least one visible drawable/text element (`path`, `rect`, `circle`, `ellipse`, `line`, `polyline`, `polygon`, `text`, `use`) exists outside `<defs>` and `<style>` — catching `beautiful-mermaid`'s silent empty `0×0` SVGs on malformed `sequenceDiagram` / `classDiagram` / `erDiagram` inputs!
7. Ensure root `<svg>` has `xmlns="http://www.w3.org/2000/svg"`, extract optional `<title>` text as `ariaLabel`, and serialize with `XMLSerializer`.

### 4. Lazy Mermaid Loader & Bounded Scheduler (`web/src/utils/mermaidLoader.ts`)

- **Strict lazy import:** `import("beautiful-mermaid")` loaded ONLY on first diagram render.
- **Input preprocessing (fixes `beautiful-mermaid` header detection quirk):**
  - Normalize `\r\n` -> `\n`.
  - Strip leading blank lines and leading `%%...` comment / `%%{init:...}%%` directive lines before passing to `renderMermaidSVGAsync` so diagrams like `%%{init:...}%%\nsequenceDiagram\n...` detect cleanly as `sequenceDiagram` instead of falling back to `flowchart` and failing!
- **Complexity & DoS bounds (checked synchronously before invoking layout):**
  - `MAX_MERMAID_SOURCE_CHARS = 20_000`
  - `MAX_MERMAID_LINES = 400`
  - `MAX_MERMAID_EDGES = 250` (pre-render expanded edge count using longest-match operator scanning AND computing Cartesian product across Mermaid `&` grouped endpoints like `A & B --> C & D` so grouped chains cannot bypass the layout bound; over-budget input throws before invoking the renderer).
- **Global queue cap, per-block coalescing, unmount cancellation, & yield:**
  - `MAX_PENDING_MERMAID_JOBS = 24` globally across mounted blocks; if exceeded, reject overflow jobs immediately with retryable `MermaidRenderError("Too many diagrams rendering — click Retry or view Source")`.
  - Coalesce pending jobs per `blockKey` (keeping only the latest `{ code, theme, generation }` per mounted block) and expose `cancelMermaidRender(blockKey)` called on unmount so navigating away from a long transcript immediately cancels all queued diagrams.
  - Because `beautiful-mermaid`'s `elkLayoutSync` executes synchronously on the main thread, always yield via `await new Promise(r => setTimeout(r, 0))` **before** running each job so React paints the loading spinner and user interactions stay responsive.
  - Run each job inside `try { ... } finally { ... }` so a failing render never wedges the queue.
  - Pass concrete Podium Light/Dark theme palettes with `font: "Inter"` (single font name, since `beautiful-mermaid` wraps `options.font` in single quotes before `, system-ui, sans-serif`) and `transparent: false`.
  - Pass raw SVG through `sanitizeMermaidSvg()`.

### 5. `MermaidBlock` Component (`web/src/components/MermaidBlock.tsx`)

- **Object URL isolation (`<img src={blobUrl}>`):** Converts sanitized `svg` string to a `Blob` URL (`image/svg+xml;charset=utf-8`), revoking previous URLs immediately on update and unmount.
- **Accessibility:**
  - `<img src={blobUrl} alt={ariaLabel || "Mermaid diagram"} aria-describedby={srSourceId} ... />` paired with a visually hidden `<span id={srSourceId} className="sr-only">` summary / source reference and the visible **Source** toggle button.
- **Toolbar (`data-testid="mermaid-block"`):** `Mermaid` badge, **Diagram / Source** toggle (`data-testid="mermaid-toggle-source"`), **Copy** source (`data-testid="mermaid-copy"`), and **Expand** (`data-testid="mermaid-expand"`).
- **Streaming settle behavior:**
  - Only the **trailing** `assistant_final` block while `session.status === "running"` receives `isStreaming={true}` (`TranscriptPane.tsx`: `isStreaming={session.status === "running" && index === blocks.length - 1}`). All historical blocks receive `isStreaming={false}` and render immediately.
  - When `isStreaming` is `true` and `code` mutates, debounce `250ms`; if a render error occurs while `isStreaming` is `true` and `code` changed within the last `1500ms`, show neutral `"Waiting for diagram..."` + raw source until `isStreaming` flips `false` OR `1500ms` passes without `code` changing, then show `[data-testid="mermaid-error"]` + raw source.
- **Accessible Portal Lightbox (`data-testid="mermaid-lightbox"`):**
  - Rendered via `createPortal(..., document.body)` with `role="dialog"`, `aria-modal="true"`, `aria-label="Mermaid diagram preview"`.
  - On open: sets `inert` on `#root`, locks `document.body.style.overflow = "hidden"`, and moves focus synchronously to the dialog Close button (or first focusable control).
  - Full bidirectional `Tab` / `Shift+Tab` focus trap strictly cycling across all enabled controls (`Zoom out`, `Reset`, `Zoom in`, `Close`) inside the dialog.
  - Closes on `Escape`, backdrop click, empty `code`, or unmount; removes `inert` + scroll lock and restores focus to the triggering `[data-testid="mermaid-expand"]` button if still visible (`isConnected && getClientRects().length > 0`), else `[data-modal-focus-fallback]`.
  - Zoom (`50%`–`300%`, `25%` steps) scales explicit CSS width (`width: ${Math.round(svgWidth * zoom)}px`, `maxWidth: "none"`) inside an `overflow-auto` container so all edges remain scrollable on desktop and `390x844` mobile.

### 6. `MarkdownContent` Component (`web/src/components/MarkdownContent.tsx`)

- Uses `MarkdownRenderContext` (`{ resolvedTheme, isStreaming }`) + **module-level constant** `markdownComponents` so `react-markdown` never unmounts/remounts `MermaidBlock` or `DiffView` on parent updates.
- `PreRenderer` inspects the HAST `node` prop (`react-markdown@10.1.0`):
  - Checks `node?.children` for a single element child with `tagName === "code"`.
  - Reads language token case-insensitively from `className` (`language-mermaid`, `language-diff`, `language-patch` — handling extra metadata tokens like ` ```diff title="foo" `).
  - Extracts plain text from HAST text children and strips a single trailing `\n` (preserving intentional extra trailing blank lines).
  - Dispatches `mermaid` -> `<MermaidBlock />` (no `<pre>`), `diff`/`patch` -> `<DiffView />` when `parseFencedDiff(codeText)` returns non-null (no `<pre>`), otherwise standard `<pre {...props}>{children}</pre>`.
  - Leaves inline `<code>` completely untouched.

### 7. Podium CSP & Static Route Hardening (`src/server/routes/staticRoutes.ts`, `web/index.html`, `web/public/theme-init.js`)

- Move inline theme init from `web/index.html` into `web/public/theme-init.js` and reference `<script src="/podium/theme-init.js"></script>`.
- In `staticRoutes.ts`:
  - Return `404 Not Found` (with `X-Content-Type-Options: nosniff`) whenever a missing path starts with `assets/` OR ends with a static file extension (`/\.(?:js|mjs|css|map|svg|ico|png|jpg|jpeg|webp|json|txt)$/i`) — preventing missing `/podium/theme-init.js` from returning `200 text/html`.
  - Attach `X-Content-Type-Options: nosniff` to **every** response from `servePodium` (including `503 MISSING_UI_HTML`).
  - Attach the strict `Content-Security-Policy` header whenever `targetPath === indexPath` (covering `/podium` and all SPA deep links like `/podium/sessions/...`) AND on `503 MISSING_UI_HTML`.
  - Files outside `assets/` (including `/podium/theme-init.js` and `/podium/favicon.svg`) keep `Cache-Control: no-cache` (only hashed `assets/*` files receive `immutable`).

---

## Dependency & Bundle / VSIX Budget

- **New dependency (`web/package.json`):** `beautiful-mermaid@^1.1.3` (MIT license; 2 deps: `elkjs`, `entities`).
- **Initial Podium JS entry chunk delta:** **0 bytes** of `beautiful-mermaid` / `elkjs` (measured from `dist/web/assets/` production build output; track eager Diff/MermaidBlock/loader delta separately, targeting `< +15 KB` gzipped).
- **Lazy Mermaid chunk size:** 1 single JS chunk (~1.5 MB minified / ~470 KB gzipped), 0 external fonts, 100% offline.
- **Compressed `.vsix` size delta budget:** `<= +600 KB` (measured explicitly via `vsce package` / build output and recorded against v2 baseline in Task 6).

---

## Testing, Docs, & E2E Plan

### 1. Unit, Pipeline, & Route Tests

- **`web/src/utils/diff.test.ts`:**
  - Unified diffs, strict headerless rules, Codex `apply_patch` (all operations, `End of File`, bare `@@`, CRLF, heredoc, streaming unclosed -> `hasExactDiffStats: false`), aggregate DoS budgets (`MAX_BATCH_EDITS`, `MAX_DIFF_INPUT_CHARS`, `MAX_DIFF_FILES`, `MAX_TOTAL_RENDER_LINES`, `MAX_TOTAL_LCS_CELLS`), truthful stats (`replace_all`, multi-chunk `MultiEdit`, `Write`, `Append`, `NotebookEdit`, Agy JSON-decoded `Content` `"formatted JSON preview"`), and `formatParsedDiffForCopy`.
  - **4-Driver Normalizer-to-UI Pipeline Tests:** Feed redacted native raw JSONL records for Codex (`CodexRolloutNormalizer` -> `custom_tool_call` `apply_patch` + `CommandExecution` heredoc), Claude (`ClaudeTranscriptNormalizer` -> `Edit` + `MultiEdit` + `Write`), Copilot (`normalizeCopilotEventLine` -> `edit` JSON-string args + `str_replace_editor`), and Antigravity (`normalizeAgyTrajectoryLine` -> `edit_file` + `write_file` with `"true"` flags & JSON `Content` + `multi_replace_file_content`) through their production driver normalizers (verified in Mocha driver tests) and feed the resulting normalized `UnifiedEvent[]` shapes through `buildTranscriptBlocks` -> `extractToolStepDiff` -> `<DiffView>` + `Raw` fallback!
- **`web/src/utils/svgSanitize.test.ts`:**
  - Snapshot-verified preservation of all 6 `beautiful-mermaid` diagram types (stripping Google Fonts `@import` while keeping `var(...)`/`color-mix(...)`/`url(#arrowhead)`).
  - Adversarial blocks: `<script>`, `<foreignObject>`, `<image>`, `<a>`, nested `<svg>`, `xml:base`, `on*`, `href="javascript:..."`, `fill="url(https://evil.com/leak)"`, CSS comments/backslash escapes (`\75 rl(...)`), descendant `<parsererror>`, and zero-dimension / empty `<svg>` rejection.
- **`web/src/utils/mermaidLoader.test.ts`:**
  - Leading `%%{init}%%` + `sequenceDiagram` preprocessing, malformed `sequenceDiagram` empty-SVG rejection, queue error recovery, global pending cap, unmount cancellation, complexity bounds (chars/lines/edges), and adversarial diagram sanitization.
- **`web/src/components/DiffView.test.tsx`, `MermaidBlock.test.tsx`, `TranscriptItem.test.tsx`:**
  - `DiffView`: truthful badges/gutters, large-diff collapse/expand, copy unified diff, zero `<table>` elements.
  - `MermaidBlock`: `<img src="blob:...">` lifecycle & URL revocation, Diagram/Source toggle, Copy, theme-switch stale discard, streaming 1.5s settle, Portal lightbox (`inert` on `#root`, initial focus, bidirectional `Tab`/`Shift+Tab` trap, `Escape` focus restore, zoom).
  - `TranscriptItem`: immutable step streaming into an already-expanded row updates `DiffView` live; collapsed row skips diff extraction; stable `MarkdownContent` never remounts `MermaidBlock`; inline code unaffected.
- **`src/test/server/staticRoutes.test.ts` (or Podium static route test):**
  - Verifies strict `Content-Security-Policy` + `X-Content-Type-Options: nosniff` on `/podium`, deep-link SPA routes (`/podium/sessions/codex:1`), AND `503` missing-build HTML; verifies `/podium/theme-init.js` serves `200 application/javascript` when present and `404` (NOT `200 text/html`) when absent.

### 2. Documentation & Changeset

- Update `README.md`, `docs/README.md`, and add `.changeset/podium-diff-mermaid.md` (`minor`).

### 3. `.agents/skills/podium-e2e/SKILL.md` Expansion

Add **Diff & Mermaid Rendering** checks in Step 4.10:

- **CSP, Cold-Load Lazy Splitting, & Zero-External-Traffic Check:**
  - Assert `/podium` HTML carries `Content-Security-Policy` (`script-src 'self'`, `img-src 'self' data: blob:`, `object-src 'none'`) and `/podium/theme-init.js` returns `200`.
  - Verify before opening any Mermaid session that `$PW requests` has **zero** Mermaid lazy chunk requests; install a page-level `MutationObserver` + request recorder **before** opening the Mermaid session.
- **Deterministic Multi-Shape Fixture + Live Turn:**
  - Seed deterministic rollout fixture(s) containing: Codex `apply_patch` (`Update` + `Add`), fenced ` ```diff `, a valid `flowchart` + `sequenceDiagram` (including leading `%%{init}%%`), a **syntactically valid adversarial** diagram (`A["<img src=x onerror=alert(1)>"] --> B[Safe]` + `classDef evil fill:url(https://evil.invalid/leak)`), and an **invalid/unsupported** diagram (`pie` / broken header). Also run one live agent turn requesting a ` ```mermaid ` flowchart to verify live rendering.
  - Assert:
    - Expanded `file_edit` tool card renders `[data-testid="diff-view"]` with `[data-testid="diff-file-header"]`, truthful `+N`/`-M`, working `[data-testid="tool-diff-toggle"]` (`Diff` <-> `Raw`), and fenced ` ```diff ` renders `[data-testid="diff-view"]`.
    - Opening the Mermaid session fetches the single local lazy chunk (`200`, `Cache-Control: immutable`) with **zero** non-same-origin network requests (proving Google Fonts `@import` and `evil.invalid` never fired!), **zero** CSP violations, **zero** unexpected `<script>`/`<foreignObject>`/`<style>` DOM mutations in `document.body`, and **zero** dialogs.
    - Both normal and syntactically valid adversarial diagrams decode cleanly inside `<img src="blob:...">` (`img.complete && img.naturalWidth > 0`), Podium UI computed styles remain unaffected, Light <-> Dark toggle re-renders with a fresh blob URL, **Source / Diagram** toggle works, **Expand** lightbox (`[data-testid="mermaid-lightbox"]`) enforces `inert` + `Tab`/`Shift+Tab` trap + zoom + `Escape` focus restore with zero duplicate `[id]` elements, and the invalid/unsupported diagram shows `[data-testid="mermaid-error"]` + raw source.
    - Mobile (`390x844`): `document.documentElement.scrollWidth <= window.innerWidth` for `DiffView`, `MermaidBlock`, and open `mermaid-lightbox`.
