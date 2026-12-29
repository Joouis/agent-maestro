import { AppWindow, ChevronRight, Image as ImageIcon } from "lucide-react";
import { createContext, memo, useContext, useMemo } from "react";
import Markdown, {
  type Components,
  type ExtraProps,
  type UrlTransform,
  defaultUrlTransform,
} from "react-markdown";
import remarkGfm from "remark-gfm";

import { visualizationFromParagraph } from "../../../src/agents/codexVisualization";
import type { ResolvedTheme } from "../theme";
import { parseFencedDiff } from "../utils/diff";
import { DiffView } from "./DiffView";
import { MermaidBlock } from "./MermaidBlock";
import { PreviewLinks, parsePreviewLink } from "./previewLinks";

interface MarkdownRenderContextValue {
  resolvedTheme: ResolvedTheme;
  isStreaming: boolean;
  visualization?: {
    messageId: string;
    source: string;
  };
}

const MarkdownRenderContext = createContext<MarkdownRenderContextValue>({
  resolvedTheme: "light",
  isStreaming: false,
});

interface HastNode {
  type?: string;
  tagName?: string;
  data?: Record<string, unknown>;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

function extractHastText(node: HastNode): string {
  if (typeof node.value === "string") {
    return node.value;
  }
  if (!Array.isArray(node.children)) {
    return "";
  }
  return node.children.map(extractHastText).join("");
}

function extractFenceInfo(
  preNode: HastNode | undefined,
): { language: string; codeText: string } | null {
  if (!preNode || !Array.isArray(preNode.children)) {
    return null;
  }
  const elementChildren = preNode.children.filter(
    (child) => child.type === "element",
  );
  if (elementChildren.length !== 1) {
    return null;
  }
  const codeNode = elementChildren[0];
  if (codeNode.tagName !== "code") {
    return null;
  }
  const rawClass = codeNode.properties?.className;
  const classTokens = Array.isArray(rawClass)
    ? rawClass.filter((c): c is string => typeof c === "string")
    : typeof rawClass === "string"
      ? rawClass.split(/\s+/)
      : [];
  const langToken = classTokens.find((token) =>
    token.toLowerCase().startsWith("language-"),
  );
  if (!langToken) {
    return null;
  }
  const language = langToken.slice("language-".length).trim().toLowerCase();
  // Strip at most ONE trailing newline added by remark fenced code blocks,
  // preserving intentional extra blank lines.
  const rawText = extractHastText(codeNode);
  const codeText = rawText.endsWith("\n") ? rawText.slice(0, -1) : rawText;
  return { language, codeText };
}

function DiffFence({
  codeText,
  fallbackProps,
  fallbackChildren,
}: {
  codeText: string;
  fallbackProps: React.ComponentPropsWithoutRef<"pre">;
  fallbackChildren: React.ReactNode;
}) {
  const parsed = useMemo(() => parseFencedDiff(codeText), [codeText]);
  if (parsed) {
    return <DiffView diff={parsed} rawText={codeText} />;
  }
  return <pre {...fallbackProps}>{fallbackChildren}</pre>;
}

function PreRenderer({
  node,
  children,
  ...props
}: React.ComponentPropsWithoutRef<"pre"> & ExtraProps) {
  const { resolvedTheme, isStreaming } = useContext(MarkdownRenderContext);
  const fence = extractFenceInfo(node as unknown as HastNode | undefined);

  if (fence) {
    if (fence.language === "mermaid") {
      return (
        <MermaidBlock
          code={fence.codeText}
          resolvedTheme={resolvedTheme}
          isStreaming={isStreaming}
        />
      );
    }
    if (fence.language === "diff" || fence.language === "patch") {
      return (
        <DiffFence
          codeText={fence.codeText}
          fallbackProps={props}
          fallbackChildren={children}
        />
      );
    }
  }

  return <pre {...props}>{children}</pre>;
}

// Preserve drive letters and file: only for our two renderers, never as DOM URLs.
const urlTransform: UrlTransform = (url, key, node) =>
  (node.tagName === "a" && key === "href") ||
  (node.tagName === "img" && key === "src")
    ? url
    : defaultUrlTransform(url);

function ResourceLink({
  href = "",
  children,
  title,
}: {
  href?: string;
  children: React.ReactNode;
  title?: string;
}) {
  const open = useContext(PreviewLinks);
  const target = parsePreviewLink(href);
  if (target && open)
    return (
      <button
        type="button"
        className="podium-file-link"
        title={title ?? href}
        onClick={() => open(target)}
      >
        {children}
      </button>
    );
  if ((/^https?:\/\//i.test(href) && !target) || /^mailto:/i.test(href))
    return (
      <a
        href={defaultUrlTransform(href)}
        title={title}
        target="_blank"
        rel="noopener noreferrer"
      >
        {children}
      </a>
    );
  return <>{children}</>;
}

// A paragraph renderer has no parent pointer. Mark direct children while the
// tree is available so indentation is independent of list and quote nesting.
function markRootParagraphs() {
  return (root: HastNode) => {
    for (const child of root.children ?? []) {
      if (child.tagName === "p")
        child.data = { ...child.data, rootParagraph: true };
    }
  };
}

function Paragraph({
  node,
  children,
  ...props
}: React.ComponentPropsWithoutRef<"p"> & ExtraProps) {
  const { visualization } = useContext(MarkdownRenderContext);
  const open = useContext(PreviewLinks);
  const ref =
    visualization &&
    node?.data &&
    "rootParagraph" in node.data &&
    visualizationFromParagraph(visualization.source, node.position);
  if (!open || !visualization || !ref) return <p {...props}>{children}</p>;
  return (
    <button
      type="button"
      className="flex w-full max-w-md items-center gap-3 rounded-xl border border-slate-200 bg-slate-50 p-3 text-left transition hover:border-indigo-400 focus-visible:outline-2 focus-visible:outline-indigo-500 dark:border-slate-700 dark:bg-slate-900 dark:hover:border-indigo-500"
      onClick={() =>
        open({
          kind: "visualization",
          messageId: visualization.messageId,
          path: ref.path,
        })
      }
    >
      <span className="rounded-lg bg-indigo-100 p-2 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300">
        <AppWindow className="size-5" aria-hidden="true" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-xs font-medium text-indigo-700 dark:text-indigo-300">
          Interactive preview
        </span>
        <span className="block truncate text-sm font-semibold">
          {ref.title || ref.path.split(/[\\/]/).pop()}
        </span>
      </span>
      <ChevronRight
        className="size-4 shrink-0 text-slate-500"
        aria-hidden="true"
      />
    </button>
  );
}

// Module-level constant keeps `react-markdown` component identities strictly
// stable across re-renders so Mermaid/Diff cards never remount mid-stream.
const MARKDOWN_COMPONENTS: Components = {
  p: Paragraph,
  pre: PreRenderer,
  a: ({ href, children, title, node }) => {
    const image = node?.children.find(
      (child) => child.type === "element" && child.tagName === "img",
    );
    return (
      <ResourceLink href={href} title={title}>
        {image && image.type === "element"
          ? String(image.properties.alt || "Open image")
          : children}
      </ResourceLink>
    );
  },
  img: ({ src, alt, title }) => (
    <ResourceLink
      href={typeof src === "string" ? src : undefined}
      title={title}
    >
      <ImageIcon className="mr-1 inline size-3.5" aria-hidden="true" />
      {alt || "View image"}
    </ResourceLink>
  ),
};

const NON_INTERACTIVE_MARKDOWN_COMPONENTS: Components = {
  a: ({ children }) => <>{children}</>,
  input: ({ type, checked }) =>
    type === "checkbox" ? (
      <span aria-hidden="true" className="mr-1 font-mono text-xs">
        {checked ? "[x]" : "[ ]"}
      </span>
    ) : null,
  img: ({ alt }) => (
    <>
      <ImageIcon className="mr-1 inline size-3.5" aria-hidden="true" />
      {alt || "Image"}
    </>
  ),
};

const REMARK_PLUGINS = [remarkGfm];
const VISUALIZATION_PLUGINS = [markRootParagraphs];

export interface MarkdownContentProps {
  text: string;
  resolvedTheme?: ResolvedTheme;
  isStreaming?: boolean;
  nonInteractive?: boolean;
  visualizationMessageId?: string;
}

export const MarkdownContent = memo(function MarkdownContent({
  text,
  resolvedTheme = "light",
  isStreaming = false,
  nonInteractive = false,
  visualizationMessageId,
}: MarkdownContentProps) {
  const ctxValue = useMemo<MarkdownRenderContextValue>(
    () => ({
      resolvedTheme,
      isStreaming,
      visualization:
        visualizationMessageId && !isStreaming
          ? { messageId: visualizationMessageId, source: text }
          : undefined,
    }),
    [resolvedTheme, isStreaming, text, visualizationMessageId],
  );

  return (
    <MarkdownRenderContext.Provider value={ctxValue}>
      <Markdown
        urlTransform={urlTransform}
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={
          ctxValue.visualization ? VISUALIZATION_PLUGINS : undefined
        }
        components={
          nonInteractive
            ? NON_INTERACTIVE_MARKDOWN_COMPONENTS
            : MARKDOWN_COMPONENTS
        }
      >
        {text}
      </Markdown>
    </MarkdownRenderContext.Provider>
  );
});
