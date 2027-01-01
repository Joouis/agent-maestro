import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import * as api from "../api";
import * as clipboard from "../utils/clipboard";
import { MarkdownContent } from "./MarkdownContent";
import { ResourcePreview, useResourcePreview } from "./ResourcePreview";
import { VisualizationFrame } from "./VisualizationFrame";
import { PreviewLinks, parsePreviewLink } from "./previewLinks";
import { staticPreview } from "./staticPreview";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("interprets paths on the owner without turning them into browser URLs", () => {
  expect(parsePreviewLink("file:///C:/Docs/test%20file.md#first")).toEqual({
    kind: "file",
    path: "C:/Docs/test file.md",
    anchor: "first",
  });
  expect(parsePreviewLink("C:%5CRepo%5Cmain.ts:42:2")).toEqual({
    kind: "file",
    path: "C:\\Repo\\main.ts",
    line: 42,
    endLine: 42,
  });
  expect(parsePreviewLink("../main.ts#L5-L9")).toEqual({
    kind: "file",
    path: "../main.ts",
    line: 5,
    endLine: 9,
  });
  for (const name of [
    "https://example.com/info",
    "mailto:name@example.test",
    "//files/doc.md",
    "file://host/share/doc.md",
    "javascript:void(0)",
    "data:text/plain,hi",
    "%00file.md",
  ])
    expect(parsePreviewLink(name)).toBeUndefined();
  for (const url of [
    "http://localhost:56192/podium",
    "http://127.0.0.1:33333",
    "https://[::1]/app",
  ])
    expect(parsePreviewLink(url)).toEqual({
      kind: "localServer",
      address: url,
    });
});

it("keeps clickable local links across agent Markdown and makes images opt-in", () => {
  const open = vi.fn();
  const { container } = render(
    <PreviewLinks.Provider value={open}>
      <MarkdownContent
        text={
          "[Read me](file:///Users/test/%E9%A1%B9%E7%9B%AE.md) [Windows](C:\\repo\\src\\app.ts:5) ![Diagram](./diagram.png) [Normal](https://example.com) ![Remote](https://example.com/img) [No](javascript:void(0))"
        }
      />
    </PreviewLinks.Provider>,
  );
  expect(open).not.toHaveBeenCalled();
  expect(container.querySelector("img")).toBeNull();
  expect(screen.getAllByRole("link")).toHaveLength(2);
  fireEvent.click(screen.getByText("Read me"));
  expect(open).toHaveBeenLastCalledWith({
    kind: "file",
    path: "/Users/test/项目.md",
  });
  fireEvent.click(screen.getByText("Windows"));
  expect(open).toHaveBeenLastCalledWith({
    kind: "file",
    path: "C:\\repo\\src\\app.ts",
    line: 5,
    endLine: 5,
  });
  fireEvent.click(screen.getByText("Diagram"));
  expect(open).toHaveBeenLastCalledWith({
    kind: "file",
    path: "./diagram.png",
  });
});

it("leaves incomplete, quoted and streaming visualization markers as text", () => {
  const marker = '\uE200visualize\uE202{"path":"/demo.html"}\uE201';
  const open = vi.fn();
  const view = (text: string, isStreaming = false) => (
    <PreviewLinks.Provider value={open}>
      <MarkdownContent
        text={text}
        visualizationMessageId="answer"
        isStreaming={isStreaming}
      />
    </PreviewLinks.Provider>
  );
  const page = render(view(marker, true));
  expect(screen.queryByRole("button")).toBeNull();
  page.rerender(
    view(
      [
        marker.slice(0, -1),
        `> ${marker}`,
        `- Example\n\n  ${marker}`,
        `    ${marker}`,
        `Example: ${marker}`,
        marker.replace("/demo.html", "https://example.com/demo.html"),
      ].join("\n\n"),
    ),
  );
  expect(screen.queryByRole("button")).toBeNull();
  page.rerender(view(`Intro\n2. ~~~\n   ~~~\n${marker}\n~~~`));
  expect(page.container.querySelector("pre code")?.textContent).toContain(
    marker,
  );
  expect(screen.queryByRole("button")).toBeNull();
  page.rerender(view(`${marker}\n---`));
  expect(page.container.querySelector("h2")?.textContent).toBe(marker);
  expect(screen.queryByRole("button")).toBeNull();
  page.rerender(view(`Summary\n***\n   ${marker}\n- - -\nMore`));
  expect(
    screen.getByRole("button", { name: /Interactive preview demo.html/ }),
  ).toBeTruthy();
  page.rerender(view("```foo```\n\n## Chart\n" + marker));
  fireEvent.click(
    screen.getByRole("button", { name: /Interactive preview demo.html/ }),
  );
  expect(open).toHaveBeenCalledWith({
    kind: "visualization",
    path: "/demo.html",
    messageId: "answer",
  });
});

it.each(["- ", "10. "])(
  "recognizes a visualization after a fenced list item starting with %s",
  (prefix) => {
    const indent = " ".repeat(prefix.length);
    const text = [
      prefix + "```sh",
      indent + "echo hi",
      indent + "```",
      '\uE200visualize\uE202{"path":"/demo.html"}\uE201',
      "- ~~~js",
      "  example",
      "  ~~~",
    ].join("\n");
    render(
      <PreviewLinks.Provider value={vi.fn()}>
        <MarkdownContent text={text} visualizationMessageId="answer" />
      </PreviewLinks.Provider>,
    );
    expect(
      screen.getByRole("button", { name: /Interactive preview demo.html/ }),
    ).toBeTruthy();
  },
);

function Demo({
  scope = "first",
  admin = false,
  ready = true,
  sessionId = "codex:one",
}: {
  scope?: string;
  admin?: boolean;
  ready?: boolean;
  sessionId?: string;
}) {
  const preview = useResourcePreview(scope);
  return (
    <>
      <PreviewLinks.Provider value={preview.open}>
        <MarkdownContent text="[Doc](docs/notes.md) · [Site](page.html) · [Server](http://localhost:5123/page) · ![Photo](photo.png)" />
      </PreviewLinks.Provider>
      {preview.current && (
        <ResourcePreview
          key={preview.current.id}
          preview={preview}
          entry={preview.current}
          sessionId={sessionId}
          canUpdateAccess={admin}
          ownerReady={ready}
          ownerNodeId={scope}
          host="Mac"
          theme="light"
          onAuthError={ignore}
        />
      )}
    </>
  );
}
const ignore = () => {};
it("shows nested documents and lines, restores the parent position, supports Raw and close", async () => {
  const doc = {
    kind: "markdown" as const,
    path: "/repo/docs/notes.md",
    content: "# Hello\n\n[Code](../main.ts#L2-L3)",
  };
  const load = vi
    .spyOn(api, "fetchPreview")
    .mockResolvedValueOnce(doc)
    .mockResolvedValueOnce({
      kind: "text",
      path: "/repo/main.ts",
      content: "first\nconst a = 2;\nlast",
    })
    .mockResolvedValue(doc);
  const { container } = render(<Demo />);
  fireEvent.click(screen.getByText("Doc"));
  await screen.findByText("Hello");
  fireEvent.click(screen.getByText("Raw"));
  expect(container.querySelector("pre")?.textContent).toContain("# Hello");
  fireEvent.click(screen.getByText("Preview"));
  const body = container.querySelector("[data-preview-body]")!;
  body.scrollTop = 170;
  fireEvent.click(screen.getByText("Code"));
  await screen.findByText("const");
  expect(load).toHaveBeenLastCalledWith(
    "codex:one",
    {
      ownerNodeId: "first",
      path: "../main.ts",
      relativeTo: "/repo/docs/notes.md",
    },
    expect.any(AbortSignal),
  );
  expect(
    container.querySelector("[data-preview-target]")?.textContent,
  ).toContain("const");
  fireEvent.click(screen.getByLabelText("Back to previous file"));
  await screen.findByText("Hello");
  expect(container.querySelector("[data-preview-body]")?.scrollTop).toBe(170);
  fireEvent.click(screen.getByLabelText("Back to conversation"));
  expect(screen.queryByLabelText("Resource preview")).toBeNull();
});
it("centers a linked source line inside the preview without scrolling its ancestors", async () => {
  vi.spyOn(api, "fetchPreview")
    .mockResolvedValueOnce({
      kind: "markdown",
      path: "/doc.md",
      content: "[Source](app.ts#L42)",
    })
    .mockResolvedValueOnce({
      kind: "text",
      path: "/app.ts",
      content: "line\n".repeat(41) + "target\n" + "line\n".repeat(30),
    });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      return this.hasAttribute("data-preview-target")
        ? new DOMRect(0, 888, 900, 20)
        : new DOMRect(0, 56, 360, 580);
    },
  );
  const { container } = render(<Demo />);
  fireEvent.click(screen.getByText("Doc"));
  fireEvent.click(await screen.findByText("Source"));
  const body = container.querySelector("[data-preview-body]")!;
  Object.defineProperty(body, "clientHeight", { value: 580 });
  await screen.findByText("target");
  expect(body.scrollTop).toBe(552);
});

it("opens same-document line fragments in source and restores the Markdown position", async () => {
  const load = vi.spyOn(api, "fetchPreview").mockResolvedValue({
    kind: "markdown",
    path: "/repo/docs/notes.md",
    content: "[Lines](#L3-L4)\n\nfirst\nsecond",
  });
  const { container } = render(<Demo />);
  fireEvent.click(screen.getByText("Doc"));
  const jump = await screen.findByText("Lines");
  container.querySelector("[data-preview-body]")!.scrollTop = 135;
  fireEvent.click(jump);
  await screen.findByRole("button", { name: "Preview" });
  expect(load.mock.calls[1][1].path).toBe("/repo/docs/notes.md");
  expect(
    container.querySelector("[data-preview-target]")?.textContent,
  ).toContain("first");
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  container.querySelector("[data-preview-body]")!.scrollTop = 80;
  fireEvent.click(screen.getByText("Lines"));
  await screen.findByRole("button", { name: "Preview" });
  fireEvent.click(screen.getByLabelText("Back to previous file"));
  await screen.findByText("Lines");
  expect(container.querySelector("[data-preview-body]")!.scrollTop).toBe(80);
  fireEvent.click(screen.getByLabelText("Back to previous file"));
  await screen.findByText("Lines");
  expect(container.querySelector("[data-preview-body]")!.scrollTop).toBe(135);
});

it("positions an in-document heading relative to the scrolled preview body", async () => {
  vi.spyOn(api, "fetchPreview").mockResolvedValue({
    kind: "markdown",
    path: "/doc.md",
    content: "[Jump](#more)\n\n## More",
  });
  const { container } = render(<Demo />);
  fireEvent.click(screen.getByText("Doc"));
  const heading = await screen.findByRole("heading", { name: "More" });
  const body = container.querySelector("[data-preview-body]")!;
  body.scrollTop = 120;
  vi.spyOn(body, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 56, 360, 580),
  );
  vi.spyOn(heading, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 256, 300, 28),
  );
  fireEvent.click(screen.getByText("Jump"));
  expect(body.scrollTop).toBe(320);
});

it("retries loading a failed preview when clicking Try again", async () => {
  const load = vi
    .spyOn(api, "fetchPreview")
    .mockRejectedValueOnce(new Error("boom"))
    .mockResolvedValueOnce({
      kind: "markdown",
      path: "/doc.md",
      content: "# Loaded after retry",
    });
  render(<Demo />);
  fireEvent.click(screen.getByText("Doc"));
  await screen.findByText("Could not load this file.");
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByRole("heading", { name: "Loaded after retry" });
  expect(load).toHaveBeenCalledTimes(2);
});

it("shows only a local server notice and cancels a pending file on owner change", async () => {
  const load = vi
    .spyOn(api, "fetchPreview")
    .mockImplementation(() => new Promise(() => {}));
  const page = render(<Demo />);
  fireEvent.click(screen.getByText("Server"));
  expect(screen.getByText("Available on Mac only")).toBeTruthy();
  expect(load).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Doc"));
  const signal = load.mock.calls[0][2];
  page.rerender(<Demo scope="second" />);
  expect(signal.aborted).toBe(true);
  expect(load).toHaveBeenCalledOnce();
  expect(screen.queryByLabelText("Resource preview")).toBeNull();
});
it("sends the file once and accepts Escape from the focused sandbox", async () => {
  const onEscape = vi.fn();
  const { container, rerender, unmount } = render(
    <VisualizationFrame
      content="chart"
      theme="dark"
      onEscape={onEscape}
      onStatic={ignore}
    />,
  );
  const frame = container.querySelector("iframe")!;
  // happy-dom disables iframe loading, so supply a stand-in for its WindowProxy.
  const child = {} as Window;
  vi.spyOn(frame, "contentWindow", "get").mockReturnValue(child);
  const { port1, port2 } = new MessageChannel();
  const send = vi.spyOn(port1, "postMessage");
  const ready = (source: Window, origin = "null") =>
    window.dispatchEvent(
      new MessageEvent("message", {
        source,
        origin,
        data: "podium-visualization-ready",
        ports: [port1],
      }),
    );
  ready(window);
  ready(child, location.origin);
  expect(send).not.toHaveBeenCalled();
  ready(child);
  rerender(
    <VisualizationFrame
      content="chart"
      theme="light"
      onEscape={onEscape}
      onStatic={ignore}
    />,
  );
  ready(child);
  expect(send).toHaveBeenCalledExactlyOnceWith({
    content: "chart",
    theme: "dark",
  });
  const close = vi.spyOn(port1, "close");
  const relay = async (data: string) => {
    const delivered = new Promise<void>((resolve) => {
      port1.addEventListener("message", () => resolve(), { once: true });
    });
    port2.postMessage(data);
    await delivered;
  };
  await relay("escape");
  frame.focus();
  await relay("other");
  expect(onEscape).not.toHaveBeenCalled();
  await relay("escape");
  expect(onEscape).toHaveBeenCalledOnce();
  unmount();
  expect(close).toHaveBeenCalledOnce();
  port2.close();
});

it("offers Raw if the visualization fails to start", () => {
  vi.useFakeTimers();
  render(
    <VisualizationFrame
      content="chart"
      theme="light"
      onEscape={ignore}
      onStatic={ignore}
    />,
  );
  act(() => {
    vi.advanceTimersByTime(10000);
  });
  expect(screen.getByRole("alert").textContent).toContain("open Raw");
  expect(screen.queryByTitle("Interactive visualization")).toBeNull();
});

it("rejects an interactive response for an ordinary HTML link", async () => {
  vi.spyOn(api, "fetchPreview").mockResolvedValue({
    kind: "visualization",
    path: "/repo/page.html",
    content: "<button>Chart</button>",
  });
  render(<Demo />);
  fireEvent.click(screen.getByText("Site"));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Unexpected preview type",
  );
  expect(document.querySelector("iframe")).toBeNull();
});
it("permits local CSS controls in static HTML, removes active content and offers raw source", async () => {
  const content =
    '<meta http-equiv="refresh" content="0"><style>details{color:red}</style><button onclick="go()">Hi</button><script>go()</script><details><summary>More</summary></details><a href="/">Link</a><img src="/other.png"><iframe></iframe>';
  const page = staticPreview(content);
  expect(page.scripts).toBe(true);
  expect(page.srcDoc).toContain("default-src 'none'");
  expect(page.srcDoc).toContain("<details>");
  expect(page.srcDoc).not.toMatch(
    /onclick|<script|<iframe|href=|refresh|other.png/i,
  );
  vi.spyOn(api, "fetchPreview").mockResolvedValue({
    kind: "html",
    path: "/repo/page.html",
    content,
  });
  render(<Demo />);
  fireEvent.click(screen.getByText("Site"));
  const frame = await screen.findByTitle("Static HTML preview");
  expect(frame.getAttribute("sandbox")).toBe("");
  expect(frame.getAttribute("srcdoc")).toBe(page.srcDoc);
  fireEvent.click(screen.getByText("Raw"));
  expect(screen.queryByTitle("Static HTML preview")).toBeNull();
});
it("preserves sanitized document-level attributes and local SVG use fragment references", () => {
  const content = [
    '<!doctype html><html lang="en" class="dark" onclick="evil()">',
    "<head><style>.dark body{background:#111}</style></head>",
    '<body class="report" style="color:white" onload="bad()">',
    '<svg><defs><symbol id="icon-check"><path d="M0 0"/></symbol></defs>',
    '<use href="#icon-check"></use>',
    '<use xlink:href="#icon-check"></use>',
    '<use href="https://evil.example/sprite.svg#icon"></use>',
    '<use xlink:href="javascript:alert(1)"></use></svg>',
    '<a href="#section">Anchor</a>',
    "</body></html>",
  ].join("");
  const page = staticPreview(content);
  expect(page.scripts).toBe(true);
  expect(page.srcDoc).toContain('<html lang="en" class="dark">');
  expect(page.srcDoc).toContain('<body class="report" style="color:white">');
  expect(page.srcDoc).toContain('href="#icon-check"');
  expect(page.srcDoc).toContain('xlink:href="#icon-check"');
  expect(page.srcDoc).not.toMatch(/onclick|onload|evil\.example|javascript:/i);
  expect(page.srcDoc).not.toContain('href="#section"');
});
it("explains a script-only document and keeps its source available", async () => {
  vi.spyOn(api, "fetchPreview").mockResolvedValue({
    kind: "html",
    path: "/demo.html",
    content:
      '<title>Demo</title><style>body{color:red}</style><div id="root"></div><script src="app.js"></script>',
  });
  render(<Demo />);
  fireEvent.click(screen.getByText("Site"));
  fireEvent.click(await screen.findByText("View source"));
  expect(document.querySelector("pre")?.textContent).toContain("app.js");
  expect(document.querySelector("script[src]")).toBeNull();
});

it("guides users to the owning VS Code setting and retries only on explicit refresh", async () => {
  const load = vi
    .spyOn(api, "fetchPreview")
    .mockRejectedValueOnce(
      new api.ApiError(403, "Outside workspace", "preview_outside_workspace"),
    )
    .mockResolvedValueOnce({
      kind: "markdown",
      path: "/tmp/notes.md",
      content: "# Ready",
    });
  const copy = vi
    .spyOn(clipboard, "copyTextToClipboard")
    .mockResolvedValue(true);
  render(<Demo />);
  fireEvent.click(screen.getByText("Doc"));
  await screen.findByRole("heading", { name: "Outside the workspace" });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText(/In VS Code on/).textContent).toContain("Mac");
  expect(screen.getByText(/file reads and writes/).textContent).toContain(
    "all sessions",
  );
  expect(screen.queryByRole("button", { name: "Review access" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Enable and retry" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Copy setting ID" }));
  await screen.findByText("Copied");
  expect(copy).toHaveBeenCalledWith(
    "agent-maestro.allowOutsideWorkspaceAccess",
  );
  expect(load).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByLabelText("Refresh preview"));
  await screen.findByText("Ready");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("offers manual setup without submitting a change when signed in", async () => {
  vi.spyOn(api, "fetchPreview").mockRejectedValue(
    new api.ApiError(403, "Outside", "preview_outside_workspace"),
  );
  const save = vi.spyOn(api, "updateWorkspaceAccess");
  vi.spyOn(clipboard, "copyTextToClipboard").mockResolvedValue(false);
  render(<Demo admin />);
  fireEvent.click(screen.getByText("Doc"));
  const manual = await screen.findByText("Set up manually");
  expect(manual.closest("details")?.open).toBe(false);
  fireEvent.click(manual);
  expect(manual.closest("details")?.open).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Copy setting ID" }));
  await screen.findByText("Select the setting ID to copy");
  expect(
    screen.getByText("agent-maestro.allowOutsideWorkspaceAccess"),
  ).toBeTruthy();
  expect(save).not.toHaveBeenCalled();
});

it("requires confirmation, targets the owner once, then reopens the file", async () => {
  const read = vi
    .spyOn(api, "fetchPreview")
    .mockRejectedValueOnce(
      new api.ApiError(403, "Outside", "preview_outside_workspace"),
    )
    .mockResolvedValueOnce({
      kind: "markdown",
      path: "/tmp/notes.md",
      content: "# Loaded",
    });
  let finish!: () => void;
  const save = vi.spyOn(api, "updateWorkspaceAccess").mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  render(<Demo admin sessionId="ep:peer1234:codex:one" scope="second" />);
  fireEvent.click(screen.getByText("Doc"));
  fireEvent.click(await screen.findByRole("button", { name: "Review access" }));
  expect(document.activeElement).toBe(
    screen.getByRole("heading", { name: "Enable access on Mac?" }),
  );
  expect(screen.getByText("Read and write files")).toBeTruthy();
  expect(screen.getByText("Start chats and change workspaces")).toBeTruthy();
  expect(screen.getByText(/VS Code user setting/).textContent).toContain(
    "all sessions until you turn it off",
  );
  fireEvent.click(screen.getByText("Cancel"));
  expect(save).not.toHaveBeenCalled();
  const review = screen.getByRole("button", { name: "Review access" });
  expect(document.activeElement).toBe(review);
  fireEvent.click(review);
  const confirm = screen.getByRole("button", { name: "Enable and retry" });
  fireEvent.click(confirm, { detail: 2 });
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(confirm);
  expect(screen.getByRole("button", { name: "Enabling…" })).toHaveProperty(
    "disabled",
    true,
  );
  expect(screen.getByRole("button", { name: "Cancel" })).toHaveProperty(
    "disabled",
    true,
  );
  fireEvent.click(confirm);
  expect(save).toHaveBeenCalledOnce();
  expect(save).toHaveBeenCalledWith("second", true, "peer1234");
  expect(read).toHaveBeenCalledOnce();
  expect(screen.getByLabelText("Refresh preview")).toHaveProperty(
    "disabled",
    true,
  );
  finish();
  await screen.findByText("Loaded");
  expect(read).toHaveBeenCalledTimes(2);
});

it("keeps confirmation visible and blocks new writes while the owner reconnects", async () => {
  const read = vi
    .spyOn(api, "fetchPreview")
    .mockRejectedValueOnce(
      new api.ApiError(403, "Outside", "preview_outside_workspace"),
    )
    .mockResolvedValue({ kind: "text", path: "/demo.md", content: "Ready" });
  let finish!: () => void;
  const save = vi.spyOn(api, "updateWorkspaceAccess").mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const page = render(<Demo admin />);
  fireEvent.click(screen.getByText("Doc"));
  fireEvent.click(await screen.findByText("Review access"));
  page.rerender(<Demo admin ready={false} />);
  expect(screen.getByText("Enable and retry")).toHaveProperty("disabled", true);
  expect(save).not.toHaveBeenCalled();
  page.rerender(<Demo admin />);
  fireEvent.click(screen.getByText("Enable and retry"));
  page.rerender(<Demo admin ready={false} />);
  expect(screen.getByText("Enabling…")).toHaveProperty("disabled", true);
  finish();
  await screen.findByText("Waiting for the session computer…");
  expect(read).toHaveBeenCalledOnce();
  page.rerender(<Demo admin />);
  await screen.findByText("Ready");
  expect(save).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledTimes(2);
});

it("never resubmits a setting or reads the file automatically after a failed update", async () => {
  const read = vi
    .spyOn(api, "fetchPreview")
    .mockRejectedValue(
      new api.ApiError(403, "Outside", "preview_outside_workspace"),
    );
  const save = vi
    .spyOn(api, "updateWorkspaceAccess")
    .mockRejectedValue(new Error("network"));
  render(<Demo admin />);
  fireEvent.click(screen.getByText("Doc"));
  fireEvent.click(await screen.findByRole("button", { name: "Review access" }));
  fireEvent.click(screen.getByText("Enable and retry"));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Could not confirm the change",
  );
  expect(save).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledOnce();
  expect(screen.getByText("Set up manually").closest("details")?.open).toBe(
    true,
  );
  expect(screen.getByRole("button", { name: "Copy setting ID" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Enable and retry" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Review access" }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(save).toHaveBeenCalledOnce();
});

it("zooms a local image and surfaces file errors without leaving the session", async () => {
  vi.spyOn(api, "fetchPreview")
    .mockResolvedValueOnce({
      kind: "image",
      mime: "image/png",
      content: "AA==",
      path: "photo.png",
    })
    .mockRejectedValueOnce(
      new api.ApiError(403, "Outside workspace", "workspace_forbidden"),
    );
  render(<Demo />);
  fireEvent.click(screen.getByText("Photo"));
  await waitFor(() =>
    expect(screen.getByRole("img").getAttribute("src")).toBe(
      "data:image/png;base64,AA==",
    ),
  );
  fireEvent.click(screen.getByLabelText("Actual size"));
  expect(screen.getByLabelText("Fit image")).toBeTruthy();
  fireEvent.click(screen.getByText("Doc"));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Outside workspace",
  );
});

it("does not dismiss the preview on Escape while a native dialog is open, but still dismisses in narrow covering mode", async () => {
  const media = window.matchMedia("(width < 64rem)");
  vi.spyOn(media, "matches", "get").mockReturnValue(true);
  vi.spyOn(window, "matchMedia").mockReturnValue(media);
  vi.spyOn(api, "fetchPreview").mockResolvedValue({
    kind: "markdown",
    path: "/doc.md",
    content: "# Preview content",
  });
  render(<Demo />);
  fireEvent.click(screen.getByText("Doc"));
  await screen.findByRole("heading", { name: "Preview content" });
  expect(screen.getByLabelText("Resource preview").getAttribute("role")).toBe(
    "dialog",
  );

  const dialog = document.createElement("dialog");
  dialog.setAttribute("open", "");
  document.body.appendChild(dialog);
  try {
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByLabelText("Resource preview")).toBeTruthy();
  } finally {
    dialog.remove();
  }

  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByLabelText("Resource preview")).toBeNull();
});

it("renders task output strictly as plain text with manual refresh, truncation notice, empty state, and 2s auto-follow while running", async () => {
  const fetchTaskOutputSpy = vi
    .spyOn(api, "fetchTaskOutput")
    .mockResolvedValueOnce({
      content: "<script>alert(1)</script>\nline 1\n",
      truncated: true,
      totalBytes: 120_000,
    })
    .mockResolvedValueOnce({
      content: "<script>alert(1)</script>\nline 1\nline 2\n",
      truncated: false,
      totalBytes: 42,
    })
    .mockResolvedValueOnce({
      content: "",
      truncated: false,
      totalBytes: 0,
    });

  function TaskOutputDemo({ running = true }: { running?: boolean }) {
    const preview = useResourcePreview("codex:s1");
    return (
      <>
        <button
          type="button"
          onClick={() =>
            preview.open({
              kind: "taskOutput",
              taskId: "shell-1",
              label: "npm run dev",
              running,
            })
          }
        >
          Open log
        </button>
        {preview.current && (
          <ResourcePreview
            key={preview.current.id}
            entry={preview.current}
            preview={preview}
            sessionId="codex:s1"
            ownerNodeId="node-1"
            host="workstation"
            theme="light"
            onAuthError={vi.fn()}
          />
        )}
      </>
    );
  }

  const page = render(<TaskOutputDemo running />);
  fireEvent.click(screen.getByText("Open log"));

  await waitFor(() => expect(screen.getByText(/line 1/)).toBeTruthy());
  // Plain text only: raw `<script>` appears as text and never mounts a `<script>` element.
  expect(document.querySelector("script")).toBeNull();
  expect(screen.getByText(/<script>alert\(1\)<\/script>/)).toBeTruthy();
  expect(
    screen.getByTestId("task-output-truncated-notice").textContent,
  ).toContain("120,000");
  expect(
    screen.getByTestId("task-output-autofollow").getAttribute("aria-pressed"),
  ).toBe("true");
  expect(fetchTaskOutputSpy).toHaveBeenCalledTimes(1);

  // Manual refresh loads next payload.
  fireEvent.click(screen.getByRole("button", { name: "Refresh task output" }));
  await waitFor(() => expect(screen.getByText(/line 2/)).toBeTruthy());
  expect(fetchTaskOutputSpy).toHaveBeenCalledTimes(2);
  expect(screen.queryByTestId("task-output-truncated-notice")).toBeNull();

  // Toggle auto-follow off and refresh to empty log.
  fireEvent.click(screen.getByTestId("task-output-autofollow"));
  expect(
    screen.getByTestId("task-output-autofollow").getAttribute("aria-pressed"),
  ).toBe("false");
  fireEvent.click(screen.getByRole("button", { name: "Refresh task output" }));
  await waitFor(() =>
    expect(screen.getByTestId("task-output-empty")).toBeTruthy(),
  );
  page.unmount();
});

it("auto-follow chains polls after settlement without aborting slow reads, does one final refresh on completion, and retires when snapshot drops task", async () => {
  vi.useFakeTimers();
  let resolveFirst!: (val: import("../types").TaskOutputResult) => void;
  let resolveSecond!: (val: import("../types").TaskOutputResult) => void;
  const fetchTaskOutputSpy = vi
    .spyOn(api, "fetchTaskOutput")
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSecond = resolve;
        }),
    )
    .mockResolvedValueOnce({
      content: "final line\n",
      truncated: false,
      totalBytes: 11,
    });

  const makeSnap = (
    state: "running" | "completed" | "dropped",
  ): import("../types").SessionTaskSnapshot => ({
    sessionId: "codex:s1",
    generation: "g1",
    revision: state === "running" ? 1 : 2,
    counts: {
      backgroundRunning: state === "running" ? 1 : 0,
      subagentsRunning: 0,
      unknown: 0,
      evidence: "runtime",
    },
    tasks:
      state === "dropped"
        ? []
        : [
            {
              id: "shell-1",
              kind: "shell",
              nativeTaskId: "1",
              label: "npm run dev",
              state,
              stateEvidence: "runtime",
              capabilities: {
                openTranscript: false,
                readOutput: true,
                stop: false,
              },
            },
          ],
  });

  function FollowHarness({
    snapState,
  }: {
    snapState: "running" | "completed" | "dropped";
  }) {
    const preview = useResourcePreview("codex:s1");
    return (
      <>
        <button
          type="button"
          onClick={() =>
            preview.open({
              kind: "taskOutput",
              taskId: "shell-1",
              label: "npm run dev",
              running: true,
            })
          }
        >
          Open slow log
        </button>
        {preview.current && (
          <ResourcePreview
            key={preview.current.id}
            entry={preview.current}
            preview={preview}
            sessionId="codex:s1"
            ownerNodeId="node-1"
            host="workstation"
            theme="light"
            onAuthError={vi.fn()}
            taskSnapshot={makeSnap(snapState)}
          />
        )}
      </>
    );
  }

  const page = render(<FollowHarness snapState="running" />);
  fireEvent.click(screen.getByText("Open slow log"));
  expect(fetchTaskOutputSpy).toHaveBeenCalledTimes(1);
  const firstSignal = fetchTaskOutputSpy.mock.calls[0][3]!;

  // Slow (>2s) request MUST NOT be aborted by a 2s interval tick.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });
  expect(firstSignal.aborted).toBe(false);
  expect(fetchTaskOutputSpy).toHaveBeenCalledTimes(1);

  // Resolve first request -> next poll fires 2000ms after settlement.
  await act(async () => {
    resolveFirst({ content: "chunk-1\n", truncated: false, totalBytes: 8 });
    await Promise.resolve();
  });
  expect(screen.getByTestId("task-output-content").textContent).toBe(
    "chunk-1\n",
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1999);
  });
  expect(fetchTaskOutputSpy).toHaveBeenCalledTimes(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(fetchTaskOutputSpy).toHaveBeenCalledTimes(2);

  await act(async () => {
    resolveSecond({
      content: "chunk-1\nchunk-2\n",
      truncated: false,
      totalBytes: 16,
    });
    await Promise.resolve();
  });

  // Transition running -> completed triggers one final refresh and stops further polling.
  page.rerender(<FollowHarness snapState="completed" />);
  await act(async () => {
    await Promise.resolve();
  });
  expect(fetchTaskOutputSpy).toHaveBeenCalledTimes(3);
  expect(screen.queryByTestId("task-output-autofollow")).toBeNull();

  await act(async () => {
    await vi.advanceTimersByTimeAsync(6000);
  });
  expect(fetchTaskOutputSpy).toHaveBeenCalledTimes(3);

  // Authoritative snapshot dropping the task also keeps polling stopped.
  page.rerender(<FollowHarness snapState="dropped" />);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(4000);
  });
  expect(fetchTaskOutputSpy).toHaveBeenCalledTimes(3);
  page.unmount();
});
