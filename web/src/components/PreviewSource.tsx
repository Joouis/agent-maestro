import { memo } from "react";

// Small, language-neutral token hints. Keep source as React text, including HTML.
const keywords = new Set(
  "import export from as const let var function return async await if else class extends implements type interface new switch case default break throw try catch finally for of in while do void this true false null undefined def self pass raise except with and or not fn pub use private public static int string bool boolean struct enum package func yield".split(
    " ",
  ),
);
function highlight(line: string) {
  if (line.length > 1800) return line;
  return line
    .split(/(\/\/.*|#.*|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`|\b\w+\b)/g)
    .map((part, index) => {
      const color = /^(?:\/\/|#)/.test(part)
        ? "text-slate-500 dark:text-slate-400"
        : /^['"`]/.test(part)
          ? "text-emerald-700 dark:text-emerald-400"
          : keywords.has(part)
            ? "text-indigo-700 dark:text-indigo-300"
            : /^\d+$/.test(part)
              ? "text-amber-700 dark:text-amber-400"
              : "";
      return color ? (
        <span key={index} className={color}>
          {part}
        </span>
      ) : (
        part
      );
    });
}

export const PreviewSource = memo(function PreviewSource({
  text,
  line,
  endLine,
}: {
  text: string;
  line?: number;
  endLine?: number;
}) {
  const lines = text.split(/\r?\n/);
  const focus = line && line <= lines.length ? line : undefined;
  // Avoid creating hundreds of thousands of DOM nodes for large logs.
  if (lines.length > 5000 || text.length > 160000) {
    const start = focus ? focus - 1 : 0;
    const end = focus ? (endLine ?? focus) : 0;
    return (
      <pre className="p-4 text-xs leading-5">
        {lines.slice(0, start).join("\n")}
        {start > 0 ? "\n" : ""}
        {focus && (
          <mark data-preview-target="">
            {lines.slice(start, end).join("\n") + "\n"}
          </mark>
        )}
        {lines.slice(end).join("\n")}
      </pre>
    );
  }
  return (
    <pre className="w-max min-w-full py-3 font-mono text-xs leading-5">
      {lines.map((value, i) => {
        const n = i + 1;
        const marked = focus && n >= focus && n <= (endLine ?? focus);
        return (
          <span
            key={n}
            data-preview-target={n === focus ? "" : undefined}
            className={`block pr-4 ${marked ? "bg-indigo-100 dark:bg-indigo-950" : ""}`}
          >
            <span
              className="sticky left-0 mr-3 inline-block min-w-12 select-none bg-slate-50 pr-3 text-right text-slate-500 dark:bg-slate-900 dark:text-slate-400"
              aria-hidden="true"
            >
              {n}
            </span>
            {highlight(value)}
          </span>
        );
      })}
    </pre>
  );
});
