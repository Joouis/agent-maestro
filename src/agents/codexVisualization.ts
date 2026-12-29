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

// Markdown may interpret JSON escapes and emphasis. Keep the original line
// numbers so the renderer can match a whole paragraph without rebuilding JSON.
export function codexVisualizations(
  text: string,
): Map<number, VisualizationReference> {
  const refs = new Map<number, VisualizationReference>();
  let fence: string | undefined;
  const lines = text.split(/\r\n?|\n/);
  for (const [index, line] of lines.entries()) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (delimiter) {
      if (!fence) {
        fence = delimiter[1];
      } else if (delimiter[1].startsWith(fence) && !delimiter[2].trim()) {
        fence = undefined;
      }
    }
    if (fence || lines[index - 1]?.trim() || lines[index + 1]?.trim()) {
      continue;
    }
    const match = /^\uE200visualize\uE202(\{.*\})\uE201[ \t]*$/u.exec(line);
    if (!match) {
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
