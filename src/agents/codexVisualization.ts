import type { UnifiedEvent } from "./types";

interface VisualizationReference {
  path: string;
  title?: string;
}

export function isVisualizationMessage(
  event: Extract<UnifiedEvent, { type: "assistant_text" }>,
): boolean {
  // Codex rollouts without an item ID get a sequence-based placeholder.
  return (
    event.phase === "final" &&
    !event.delta &&
    !!event.id &&
    !/^item_\d+$/.test(event.id) &&
    event.text.includes("\uE200visualize\uE202")
  );
}

export function codexVisibleProse(text: string): string {
  return text.replace(
    /^::browser-complete\{title="[^"\r\n]+"\}[ \t]*(?:[\r\n]+|$)/,
    "",
  );
}

// These Markdown HTML blocks, like fenced examples, can span blank lines.
const htmlBlocks = [
  [/^ {0,3}<!--/, /-->/],
  [
    /^ {0,3}<(?:pre|script|style|textarea)(?:[ \t>]|$)/i,
    /<\/(?:pre|script|style|textarea)>/i,
  ],
  [/^ {0,3}<\?/, /\?>/],
  [/^ {0,3}<!\[CDATA\[/, /\]\]>/],
  [/^ {0,3}<![a-z]/i, />/],
] as const;

function paragraphBoundary(line?: string): boolean {
  return !line?.trim() || /^ {0,3}#{1,6}(?:[ \t]|$)/.test(line);
}

const listItem = /^ {0,3}(?:[-+*]|(\d{1,9})([.)]))[ \t]+/;

function openingFence(line: string, previous?: string) {
  const list = listItem.exec(line);
  // Only an ordered list starting at 1 can interrupt a paragraph.
  if (
    list?.[1] &&
    Number(list[1]) !== 1 &&
    previous &&
    !paragraphBoundary(previous) &&
    listItem.exec(previous)?.[2] !== list[2]
  ) {
    return;
  }
  const indent = list?.[0].length ?? 0;
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.slice(indent));
  if (match && (match[1][0] === "~" || !match[2].includes("`"))) {
    return { delimiter: match[1], indent };
  }
}

// Markdown may interpret JSON escapes and emphasis. Keep the original line
// numbers so the renderer can match a whole paragraph without rebuilding JSON.
export function codexVisualizations(
  text: string,
): Map<number, VisualizationReference> {
  const refs = new Map<number, VisualizationReference>();
  let fence: ReturnType<typeof openingFence>;
  let htmlEnd: RegExp | undefined;
  const lines = text.split(/\r\n?|\n/);
  for (const [index, line] of lines.entries()) {
    // A list item ends when non-blank content returns to the outer indentation.
    if (fence?.indent && line.trim() && line.search(/\S/) < fence.indent) {
      fence = undefined;
    }
    if (!fence && !htmlEnd && /^ {0,3}</.test(line)) {
      htmlEnd = htmlBlocks.find(([start]) => start.test(line))?.[1];
    }
    if (htmlEnd) {
      if (htmlEnd.test(line)) {
        htmlEnd = undefined;
      }
      continue;
    }
    if (fence) {
      const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(
        line.slice(fence.indent),
      );
      if (closing?.[1].startsWith(fence.delimiter)) {
        fence = undefined;
        // The next paragraph can start immediately after a closing fence.
        lines[index] = "";
      }
      continue;
    }
    fence = openingFence(line, lines[index - 1]);
    if (fence) {
      continue;
    }
    const match = /^\uE200visualize\uE202(\{.*\})\uE201[ \t]*$/u.exec(line);
    const next = lines[index + 1];
    if (
      !match ||
      !paragraphBoundary(lines[index - 1]) ||
      (!paragraphBoundary(next) && !openingFence(next, line))
    ) {
      continue;
    }
    try {
      const { path, title, mode } = JSON.parse(match[1]);
      if (
        typeof path !== "string" ||
        path.length > 4096 ||
        !/^(?:\/(?!\/)|[A-Za-z]:[\\/]).+\.html$/i.test(path) ||
        /[\x00-\x1f\x7f]/.test(path) ||
        (title !== undefined && typeof title !== "string") ||
        (mode !== undefined && mode !== "wide")
      ) {
        continue;
      }
      refs.set(index + 1, { path, title: title?.trim() });
    } catch {
      // Leave incomplete or malformed references as ordinary message text.
    }
  }
  return refs;
}
