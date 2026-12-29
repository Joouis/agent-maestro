import type { Parser } from "unified";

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

// Use the original paragraph span. Markdown can interpret JSON escapes and emphasis.
export function visualizationFromParagraph(
  source: string,
  position: ReturnType<Parser>["position"],
): VisualizationReference | undefined {
  // A marker starts at the left margin, outside quotes and list items.
  if (
    !position ||
    position.start.column !== 1 ||
    position.start.line !== position.end.line
  ) {
    return;
  }
  const { start, end } = position;
  if (start.offset === undefined || end.offset === undefined) {
    return;
  }
  const match = /^\uE200visualize\uE202(\{.*\})\uE201[ \t]*$/u.exec(
    source.slice(start.offset, end.offset),
  );
  if (!match) {
    return;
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
      return;
    }
    return { path, title: title?.trim() };
  } catch {
    // Leave incomplete or malformed references as ordinary message text.
    return;
  }
}
