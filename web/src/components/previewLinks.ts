import { createContext } from "react";

export type PreviewLink =
  | { kind: "localServer"; address: string }
  | { kind: "visualization"; path: string; messageId: string }
  | {
      kind: "taskOutput";
      sessionId?: string;
      taskId: string;
      label: string;
      running?: boolean;
    }
  | {
      kind: "file";
      path: string;
      anchor?: string;
      line?: number;
      endLine?: number;
      relativeTo?: string;
    };
export const PreviewLinks = createContext<((link: PreviewLink) => void) | null>(
  null,
);

/** A path belongs to the agent machine. Never resolve it against the browser URL. */
export function parsePreviewLink(value: string): PreviewLink | undefined {
  if (!value || value.startsWith("//")) return;
  if (/^https?:\/\//i.test(value)) {
    let host: string;
    try {
      host = new URL(value).hostname.toLowerCase().replace(/\.$/, "");
    } catch {
      return;
    }
    if (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host === "[::1]" ||
      host === "[::]" ||
      host === "0.0.0.0" ||
      (host.startsWith("127.") && /^\d+(?:\.\d+){3}$/.test(host))
    )
      return { kind: "localServer", address: value };
    return;
  }
  const [raw, ...fragments] = value.split("#");
  let path: string, anchor: string;
  try {
    path = decodeURIComponent(raw.split("?")[0]);
    anchor = decodeURIComponent(fragments.join("#"));
  } catch {
    return;
  }
  if (/^file:\/\/(?:localhost)?\//i.test(path))
    path = path
      .replace(/^file:\/\/(?:localhost)?/i, "")
      .replace(/^\/(?=[A-Za-z]:[\\/])/, "");
  if (!path && !value.startsWith("#")) return;
  if (/^[\\/]{2}/.test(path) || /[\x00-\x1f\x7f]/.test(path)) return;
  const suffix = path.match(/:(\d+)(?::\d+)?$/);
  if (suffix) path = path.slice(0, -suffix[0].length);
  if (/^[a-z][\w+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path)) return;
  const lines = anchor.match(/^L(\d+)(?:-L?(\d+))?$/i);
  const line = Number(lines?.[1] ?? suffix?.[1]);
  if (line > 0 && Number.isSafeInteger(line))
    return {
      kind: "file",
      path,
      line,
      endLine: Math.max(line, Number(lines?.[2] ?? line)),
    };
  return { kind: "file", path, ...(anchor ? { anchor } : {}) };
}
