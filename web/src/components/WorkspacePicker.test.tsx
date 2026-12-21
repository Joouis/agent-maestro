import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as api from "../api";
import { WorkspacePicker } from "./WorkspacePicker";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("WorkspacePicker", () => {
  function openPicker(mobile = true) {
    const media = window.matchMedia("(width < 48rem)");
    const matches = vi.spyOn(media, "matches", "get").mockReturnValue(mobile);
    vi.spyOn(window, "matchMedia").mockReturnValue(media);
    const showModal = vi.spyOn(HTMLDialogElement.prototype, "showModal");
    const onChange = vi.fn();
    render(
      <WorkspacePicker
        value="/work/ws"
        workspaces={{
          vscodeWorkspaces: [
            { path: "/work/ws", name: "ws", source: "vscode" },
          ],
          recentWorkspaces: [],
          homeDir: null,
          allowOutsideWorkspaceAccess: false,
        }}
        onChange={onChange}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Workspace" });
    trigger.focus();
    fireEvent.click(trigger);
    const resize = (narrow: boolean) => {
      matches.mockReturnValue(narrow);
      act(() => {
        media.dispatchEvent(new Event("change"));
      });
    };
    return { trigger, onChange, showModal, resize };
  }

  it("keeps keyboard focus inside the full-screen picker and restores it on close", () => {
    const { trigger, onChange, showModal } = openPicker();
    expect(showModal).toHaveBeenCalledOnce();
    const first = screen.getByRole("tab", { name: "Suggested" });
    const last = screen.getByRole("button", { name: "Use" });
    expect(document.activeElement).toBe(first);
    expect(fireEvent.keyDown(first, { key: "Tab", shiftKey: true })).toBe(
      false,
    );
    expect(document.activeElement).toBe(last);
    expect(fireEvent.keyDown(last, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(trigger);
    fireEvent.change(screen.getByLabelText("Custom path"), {
      target: { value: "/work/new" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Use" }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith("/work/new");
    expect(document.activeElement).toBe(trigger);
  });

  it("switches between a desktop popover and a modal without losing the custom path", () => {
    const { resize, showModal } = openPicker(false);
    expect(showModal).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Custom path"), {
      target: { value: "/work/new" },
    });
    resize(true);
    expect(showModal).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(
      screen.getByRole("tab", { name: "Suggested" }),
    );
    resize(false);
    expect(screen.getByLabelText("Custom path")).toHaveProperty(
      "value",
      "/work/new",
    );
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("releases the modal on Back before the list restores focus", () => {
    const { onChange } = openPicker();
    const panel = screen.getByRole("dialog");
    fireEvent.popState(window);
    expect(panel).toHaveProperty("open", false);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("keeps focus in the desktop draft when Escape dismisses the popover", () => {
    openPicker(false);
    render(<textarea aria-label="Initial prompt" />);
    const draft = screen.getByLabelText("Initial prompt");
    draft.focus();
    fireEvent.keyDown(draft, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(draft);
  });

  it("releases the modal when the mounted New Chat draft is hidden", () => {
    let hide!: () => void;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: (entries: { contentRect: DOMRect }[]) => void) {
          hide = () => callback([{ contentRect: new DOMRect() }]);
        }
        observe() {}
        disconnect() {}
      },
    );
    const { trigger, onChange } = openPicker();
    const panel = screen.getByRole("dialog");
    act(hide);
    expect(panel).toHaveProperty("open", false);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("hides Browse tab when restricted with zero open VS Code workspaces and lets user select recent projects", () => {
    const onChange = vi.fn();
    render(
      <WorkspacePicker
        value=""
        workspaces={{
          vscodeWorkspaces: [],
          recentWorkspaces: [
            { path: "/work/recent-a", name: "recent-a", source: "recent" },
          ],
          homeDir: null,
          allowOutsideWorkspaceAccess: false,
        }}
        onChange={onChange}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Workspace" }));
    expect(screen.queryByRole("tab", { name: /Browse folders/i })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /recent-a/i }));
    expect(onChange).toHaveBeenCalledWith("/work/recent-a");
  });

  it("browses subdirectories, hides .. when parent is null, shows truncation notice, and commits chosen folder", async () => {
    const fetchDirs = vi
      .spyOn(api, "fetchPodiumDirectories")
      .mockResolvedValueOnce({
        path: "/work/ws",
        parent: null,
        directories: [{ name: "packages", path: "/work/ws/packages" }],
        truncated: true,
      })
      .mockResolvedValueOnce({
        path: "/work/ws/packages",
        parent: "/work/ws",
        directories: [],
      });

    const { onChange } = openPicker();
    fireEvent.click(screen.getByRole("tab", { name: /Browse folders/i }));

    await waitFor(() => {
      expect(screen.getByText("packages")).toBeTruthy();
    });
    expect(screen.getByText(/Showing first 200 folders/i)).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: /Go to parent directory/i }),
    ).toBeNull();

    const packages = screen.getByRole("button", { name: "packages" });
    packages.focus();
    fireEvent.click(packages);
    expect(document.activeElement?.textContent).toBe("/work/ws");
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /Go to parent directory/i }),
      ).toBeTruthy();
    });

    expect(document.activeElement?.textContent).toBe("/work/ws/packages");
    fireEvent.click(screen.getByRole("button", { name: "Use this folder" }));
    expect(onChange).toHaveBeenCalledWith("/work/ws/packages");
    expect(fetchDirs).toHaveBeenCalledTimes(2);
  });
});
