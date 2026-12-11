import {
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
});

describe("WorkspacePicker", () => {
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

    fireEvent.click(screen.getByRole("button", { name: "Workspace" }));
    fireEvent.click(screen.getByRole("tab", { name: /Browse folders/i }));

    await waitFor(() => {
      expect(screen.getByText("packages")).toBeTruthy();
    });
    expect(screen.getByText(/Showing first 200 folders/i)).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: /Go to parent directory/i }),
    ).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "packages" }));
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /Go to parent directory/i }),
      ).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Use this folder" }));
    expect(onChange).toHaveBeenCalledWith("/work/ws/packages");
    expect(fetchDirs).toHaveBeenCalledTimes(2);
  });
});
