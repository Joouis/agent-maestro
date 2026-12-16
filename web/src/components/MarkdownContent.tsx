import { createContext, memo, useContext, useMemo } from "react";
import Markdown, { type Components, type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";

import type { ResolvedTheme } from "../theme";
import { parseFencedDiff } from "../utils/diff";
import { DiffView } from "./DiffView";
import { MermaidBlock } from "./MermaidBlock";

interface MarkdownRenderContextValue {
  resolvedTheme: ResolvedTheme;
  isStreaming: boolean;
}

const MarkdownRenderContext = createContext<MarkdownRenderContextValue>({
  resolvedTheme: "light",
  isStreaming: false,
});

interface HastNode {
  type?: string;
  tagName?: string;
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

// Module-level constant keeps `react-markdown` component identities strictly
// stable across re-renders so Mermaid/Diff cards never remount mid-stream.
const MARKDOWN_COMPONENTS: Components = {
  pre: PreRenderer,
};

const REMARK_PLUGINS = [remarkGfm];

export interface MarkdownContentProps {
  text: string;
  resolvedTheme?: ResolvedTheme;
  isStreaming?: boolean;
}

export const MarkdownContent = memo(function MarkdownContent({
  text,
  resolvedTheme = "light",
  isStreaming = false,
}: MarkdownContentProps) {
  const ctxValue = useMemo<MarkdownRenderContextValue>(
    () => ({ resolvedTheme, isStreaming }),
    [resolvedTheme, isStreaming],
  );

  return (
    <MarkdownRenderContext.Provider value={ctxValue}>
      <Markdown remarkPlugins={REMARK_PLUGINS} components={MARKDOWN_COMPONENTS}>
        {text}
      </Markdown>
    </MarkdownRenderContext.Provider>
  );
});
