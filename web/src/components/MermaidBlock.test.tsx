import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __setMermaidRendererForTests } from "../utils/mermaidLoader";
import { MermaidBlock } from "./MermaidBlock";

const VALID_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120" width="240" height="120"><title>Flow</title><rect x="0" y="0" width="240" height="120" fill="#fff"/></svg>';

describe("MermaidBlock", () => {
  let createObjectUrlSpy: ReturnType<typeof vi.spyOn>;
  let revokeObjectUrlSpy: ReturnType<typeof vi.spyOn>;
  let nextBlobId = 1;

  beforeEach(() => {
    nextBlobId = 1;
    createObjectUrlSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockImplementation(() => `blob:http://127.0.0.1/mmd-${nextBlobId++}`);
    revokeObjectUrlSpy = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => undefined);

    // Ensure a `#root` element exists for lightbox `inert` isolation checks.
    if (!document.getElementById("root")) {
      const root = document.createElement("div");
      root.id = "root";
      document.body.appendChild(root);
    }
  });

  afterEach(() => {
    cleanup();
    __setMermaidRendererForTests(null);
    createObjectUrlSpy.mockRestore();
    revokeObjectUrlSpy.mockRestore();
  });

  it("renders sanitized SVG via <img src=blob:>, toggles Source/Diagram, re-renders on theme change, and revokes Blob URLs", async () => {
    __setMermaidRendererForTests((_code, opts) =>
      VALID_SVG.replace("#fff", opts.bg),
    );

    const { rerender, unmount } = render(
      <MermaidBlock code={"flowchart LR\n  A --> B"} resolvedTheme="light" />,
    );

    const container = await screen.findByTestId("mermaid-svg-container");
    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).toBe("blob:http://127.0.0.1/mmd-1");
    expect(img?.getAttribute("alt")).toBe("Flow");
    expect(container.querySelector("svg")).toBeNull();

    // Toggle Source <-> Diagram
    fireEvent.click(screen.getByTestId("mermaid-toggle-source"));
    expect(screen.queryByTestId("mermaid-svg-container")).toBeNull();
    expect(screen.getByTestId("mermaid-block").textContent).toContain(
      "A --> B",
    );

    fireEvent.click(screen.getByTestId("mermaid-toggle-source"));
    expect(screen.getByTestId("mermaid-svg-container")).toBeTruthy();

    // Theme switch re-renders cleanly and revokes previous blob URL
    rerender(
      <MermaidBlock code={"flowchart LR\n  A --> B"} resolvedTheme="dark" />,
    );
    await waitFor(() => {
      const updatedImg = screen
        .getByTestId("mermaid-svg-container")
        .querySelector("img");
      expect(updatedImg?.getAttribute("src")).toBe(
        "blob:http://127.0.0.1/mmd-2",
      );
    });
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith(
      "blob:http://127.0.0.1/mmd-1",
    );

    unmount();
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith(
      "blob:http://127.0.0.1/mmd-2",
    );
  });

  it("shows error fallback + raw source on syntax errors and unsupported diagrams", async () => {
    __setMermaidRendererForTests(() => {
      throw new Error('Invalid mermaid header: "pie"');
    });

    render(<MermaidBlock code={'pie\n  "A": 50'} resolvedTheme="light" />);
    const errEl = await screen.findByTestId("mermaid-error");
    expect(errEl.textContent).toContain('Invalid mermaid header: "pie"');
    expect(screen.getByTestId("mermaid-block").textContent).toContain(
      '"A": 50',
    );
    expect(
      (screen.getByTestId("mermaid-expand") as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("opens portal lightbox with #root inert, initial focus, zoom, Tab trap, and Escape focus restore", async () => {
    __setMermaidRendererForTests(() => VALID_SVG);

    const { rerender } = render(
      <MermaidBlock code={"flowchart LR\n  A --> B"} resolvedTheme="light" />,
    );
    await screen.findByTestId("mermaid-svg-container");

    const expandBtn = screen.getByTestId("mermaid-expand");
    // Give buttons non-zero client rects in happy-dom for visibility check.
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([
      { width: 20, height: 20 } as DOMRect,
    ] as unknown as DOMRectList);

    fireEvent.click(expandBtn);
    const lightbox = screen.getByTestId("mermaid-lightbox");
    expect(lightbox.getAttribute("role")).toBe("dialog");
    expect(lightbox.getAttribute("aria-modal")).toBe("true");
    expect(
      (document.getElementById("root") as HTMLElement & { inert?: boolean })
        ?.inert,
    ).toBe(true);
    expect(document.activeElement).toBe(
      screen.getByTestId("mermaid-lightbox-close"),
    );

    // Zoom in & verify percentage survives a parent re-render (e.g. streaming/tick)
    const zoomInBtn = screen.getByTestId("mermaid-zoom-in");
    zoomInBtn.focus();
    fireEvent.click(zoomInBtn);
    expect(lightbox.textContent).toContain("125%");
    rerender(
      <MermaidBlock
        code={"flowchart LR\n  A --> B"}
        resolvedTheme="light"
        isStreaming={true}
      />,
    );
    expect(screen.getByTestId("mermaid-lightbox").textContent).toContain(
      "125%",
    );
    expect(document.activeElement).toBe(zoomInBtn);

    fireEvent.click(screen.getByTestId("mermaid-zoom-reset"));
    expect(lightbox.textContent).toContain("100%");

    // Tab forward from last focusable (Close) wraps to first enabled button (Zoom out)
    const closeBtn = screen.getByTestId("mermaid-lightbox-close");
    closeBtn.focus();
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(screen.getByTestId("mermaid-zoom-out"));

    // Shift+Tab from first wraps back to Close
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(closeBtn);

    // Escape closes modal, clears inert, and restores focus to expand trigger
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("mermaid-lightbox")).toBeNull();
    expect(
      (document.getElementById("root") as HTMLElement & { inert?: boolean })
        ?.inert,
    ).toBe(false);
    expect(document.activeElement).toBe(expandBtn);
  });

  it("keeps Blob URL unrevoked under React <StrictMode>, handles copy, discards stale out-of-order theme renders, and restores fallback focus when trigger is disabled", async () => {
    let resolveSlowLight!: (svg: string) => void;
    let callNum = 0;
    __setMermaidRendererForTests((_code, opts) => {
      callNum += 1;
      if (opts.bg === "#ffffff" && callNum === 1) {
        return new Promise<string>((r) => {
          resolveSlowLight = r;
        });
      }
      return VALID_SVG.replace("#fff", opts.bg);
    });

    const writeText = vi.fn().mockResolvedValue(undefined);
    const origClip = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    try {
      const { rerender } = render(
        <StrictMode>
          <MermaidBlock
            code={"flowchart LR\n  A --> B"}
            resolvedTheme="light"
          />
        </StrictMode>,
      );

      // Immediately switch to dark while light is still pending -> dark resolves first.
      rerender(
        <StrictMode>
          <MermaidBlock code={"flowchart LR\n  A --> B"} resolvedTheme="dark" />
        </StrictMode>,
      );

      const container = await screen.findByTestId("mermaid-svg-container");
      const activeUrl = container.querySelector("img")?.getAttribute("src");
      expect(activeUrl).toBeTruthy();
      // Active Blob URL must NOT have been revoked by StrictMode double-effect cleanup.
      expect(revokeObjectUrlSpy).not.toHaveBeenCalledWith(activeUrl);

      // Late arrival of stale light render must NOT overwrite active dark blob URL.
      resolveSlowLight?.(VALID_SVG);
      await new Promise((r) => setTimeout(r, 20));
      expect(
        screen
          .getByTestId("mermaid-svg-container")
          .querySelector("img")
          ?.getAttribute("src"),
      ).toBe(activeUrl);

      // Copy source button writes raw Mermaid source.
      fireEvent.click(screen.getByTestId("mermaid-copy"));
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledWith("flowchart LR\n  A --> B");
      });

      // Fallback focus restoration skips hidden first fallback and focuses visible second fallback.
      const hiddenFallback = document.createElement("button");
      hiddenFallback.setAttribute("data-modal-focus-fallback", "");
      const visibleFallback = document.createElement("button");
      visibleFallback.setAttribute("data-modal-focus-fallback", "");
      document.body.appendChild(hiddenFallback);
      document.body.appendChild(visibleFallback);

      const expandBtn = screen.getByTestId("mermaid-expand");
      vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(
        function (this: HTMLElement) {
          if (this === hiddenFallback) {
            return [] as unknown as DOMRectList;
          }
          return [
            { width: 20, height: 20 } as DOMRect,
          ] as unknown as DOMRectList;
        },
      );

      fireEvent.click(expandBtn);
      expect(screen.getByTestId("mermaid-lightbox")).toBeTruthy();

      // Disable expand trigger (simulating transition to non-renderable error) and close via Escape.
      expandBtn.setAttribute("disabled", "");
      fireEvent.keyDown(window, { key: "Escape" });
      expect(document.activeElement).toBe(visibleFallback);

      hiddenFallback.remove();
      visibleFallback.remove();
    } finally {
      if (origClip) {
        Object.defineProperty(navigator, "clipboard", origClip);
      } else {
        delete (navigator as unknown as Record<string, unknown>).clipboard;
      }
    }
  });

  it("debounces streaming edits and settles streaming_wait into mermaid-error after 1500ms or when stream ends", async () => {
    vi.useFakeTimers();
    __setMermaidRendererForTests(() => {
      throw new Error("Incomplete syntax");
    });

    const { rerender } = render(
      <MermaidBlock
        code={"flowchart LR\n  A -->"}
        resolvedTheme="light"
        isStreaming={true}
      />,
    );

    // Flush setTimeout(0) inside mermaidLoader queue yield.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(screen.getByText("Waiting for diagram...")).toBeTruthy();
    expect(screen.queryByTestId("mermaid-error")).toBeNull();

    // Update streaming code -> debounced 250ms and remains in streaming_wait.
    rerender(
      <MermaidBlock
        code={"flowchart LR\n  A --> B["}
        resolvedTheme="light"
        isStreaming={true}
      />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(screen.getByText("Waiting for diagram...")).toBeTruthy();

    // After 1500ms without code changing, settles to mermaid-error.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(screen.getByTestId("mermaid-error").textContent).toContain(
      "Incomplete syntax",
    );
    vi.useRealTimers();
  });
});
