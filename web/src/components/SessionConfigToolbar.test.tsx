import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { SessionConfigOptions, UnifiedSession } from "../types";
import {
  SessionConfigToolbar,
  formatEffortDisplay,
  formatPermissionModeDisplay,
} from "./SessionConfigToolbar";
import {
  makeCapabilities,
  makeReadOnlyCapabilities,
  makeTestSession,
} from "./testFixtures";

afterEach(() => {
  cleanup();
});

function makeSession(overrides: Partial<UnifiedSession> = {}): UnifiedSession {
  return makeTestSession({
    id: "codex:sess-1",
    nativeId: "sess-1",
    title: "Config Test Session",
    capabilities: makeCapabilities({ steerTurn: true }),
    config: {
      model: "gpt-6.2-astra",
      effort: "high",
      permissionMode: "workspace-write",
    },
    ...overrides,
  });
}

function makeOptions(
  overrides: Partial<SessionConfigOptions> = {},
): SessionConfigOptions {
  return {
    models: [
      {
        value: "gpt-6.2-astra",
        label: "GPT-6.2 Astra",
        supportedEfforts: ["low", "medium", "high", "xhigh"],
      },
      {
        value: "gpt-6-mini",
        label: "GPT-6 Mini",
        supportedEfforts: ["low", "medium"],
      },
    ],
    efforts: [
      { value: "low", label: "Low" },
      { value: "medium", label: "Medium" },
      { value: "high", label: "High" },
      { value: "xhigh", label: "XHigh" },
    ],
    permissionModes: [
      { value: "read-only", label: "Read-only" },
      { value: "workspace-write", label: "Workspace Write" },
      {
        value: "full-access",
        label: "Full Access",
        dangerous: true,
      },
    ],
    current: {
      model: "gpt-6.2-astra",
      effort: "high",
      permissionMode: "workspace-write",
    },
    editable: {
      model: true,
      effort: true,
      permissionMode: true,
    },
    ...overrides,
  };
}

function renderToolbar(
  overrides: Partial<React.ComponentProps<typeof SessionConfigToolbar>> = {},
) {
  const session = overrides.session ?? makeSession();
  const options =
    overrides.options !== undefined ? overrides.options : makeOptions();
  return render(
    <SessionConfigToolbar
      session={session}
      options={options}
      onUpdateConfig={vi.fn().mockResolvedValue(session)}
      {...overrides}
    />,
  );
}

describe("SessionConfigToolbar", () => {
  it("renders ghost trigger buttons that open upward popover listboxes and dispatch patches on selection", async () => {
    const session = makeSession();
    const options = makeOptions();
    const onUpdateConfig = vi.fn().mockResolvedValue(session);
    const onError = vi.fn();

    renderToolbar({ session, options, onUpdateConfig, onError });

    const modelBtn = screen.getByRole("button", { name: "Model" });
    const effortBtn = screen.getByRole("button", { name: "Reasoning effort" });
    const modeBtn = screen.getByRole("button", { name: "Permission mode" });

    expect(modelBtn.textContent).toContain("GPT-6.2 Astra");
    expect(effortBtn.textContent).toContain("High");
    expect(modeBtn.textContent).toContain("Workspace Write");

    // Open Model popover and pick GPT-6 Mini
    fireEvent.click(modelBtn);
    const modelList = screen.getByRole("listbox", { name: "Model" });
    expect(modelList).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: /GPT-6 Mini/i }));
    await waitFor(() => {
      expect(onUpdateConfig).toHaveBeenCalledWith({ model: "gpt-6-mini" });
    });
    expect(screen.queryByRole("listbox")).toBeNull();

    // Open Effort popover and pick XHigh via keyboard ArrowDown + Enter
    fireEvent.click(effortBtn);
    const effortList = screen.getByRole("listbox", {
      name: "Reasoning effort",
    });
    fireEvent.keyDown(effortList, { key: "ArrowDown" });
    fireEvent.keyDown(effortList, { key: "Enter" });
    await waitFor(() => {
      expect(onUpdateConfig).toHaveBeenCalledWith({ effort: "xhigh" });
    });

    // Open Permission mode popover: dangerous option separated with High risk badge
    fireEvent.click(modeBtn);
    expect(screen.getByRole("separator")).toBeTruthy();
    const fullAccessOpt = screen.getByRole("option", { name: /Full Access/i });
    expect(fullAccessOpt.textContent).toContain("High risk");
    fireEvent.click(fullAccessOpt);
    await waitFor(() => {
      expect(onUpdateConfig).toHaveBeenCalledWith({
        permissionMode: "full-access",
      });
    });
    expect(onError).toHaveBeenCalledWith(null);
  });

  it("closes open popover on Escape or outside pointerdown without committing", () => {
    const session = makeSession();
    const onUpdateConfig = vi.fn().mockResolvedValue(session);

    renderToolbar({ session, onUpdateConfig });

    const modelBtn = screen.getByRole("button", { name: "Model" });
    fireEvent.click(modelBtn);
    const listbox = screen.getByRole("listbox", { name: "Model" });
    fireEvent.keyDown(listbox, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();

    fireEvent.click(modelBtn);
    expect(screen.getByRole("listbox", { name: "Model" })).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onUpdateConfig).not.toHaveBeenCalled();
  });

  it("filters effort choices by selected model's supportedEfforts and highlights editable elevated access in amber", () => {
    const session = makeSession({
      config: {
        model: "gpt-6-mini",
        effort: "low",
        permissionMode: "full-access",
      },
    });
    const options = makeOptions({
      current: session.config,
    });

    renderToolbar({ session, options });

    fireEvent.click(screen.getByRole("button", { name: "Reasoning effort" }));
    const effortOptions = screen.getAllByRole("option");
    expect(effortOptions.map((o) => o.textContent)).toEqual(["Low", "Medium"]);

    const modeBtn = screen.getByRole("button", { name: "Permission mode" });
    expect(modeBtn.className).toContain("text-amber-");
    expect(modeBtn.className).not.toContain("bg-amber-");
    expect(modeBtn.textContent).toBe("Full Access");
    expect(modeBtn.title).toContain("elevated risk");
  });

  it("renders quiet read-only labels when disabled or capabilities.configureSession is false", () => {
    const busySession = makeSession({
      lockState: "busy",
      capabilities: makeReadOnlyCapabilities(),
      config: {
        model: "claude-opus-5-5",
        effort: "xhigh",
        permissionMode: "bypassPermissions",
      },
    });

    renderToolbar({ session: busySession, onUpdateConfig: vi.fn() });

    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("claude-opus-5-5")).toBeTruthy();
    expect(screen.getByText("XHigh")).toBeTruthy();
    const dangerLabel = screen.getByText("Bypass Permissions").parentElement;
    expect(dangerLabel?.className).toBe(
      screen.getByText("XHigh").parentElement?.className,
    );
    expect(dangerLabel?.querySelector("svg")).toBeTruthy();
    expect(dangerLabel?.title).toContain("elevated risk");
  });

  it("uses the same muted styling for disabled Full Access, model and effort", () => {
    const session = makeSession({
      config: {
        model: "gpt-6-mini",
        effort: "low",
        permissionMode: "full-access",
      },
    });
    renderToolbar({ session, disabled: true, onUpdateConfig: vi.fn() });
    const permission = screen.getByText("Full Access").parentElement!;
    expect(screen.queryByRole("button")).toBeNull();
    expect(permission.className).toBe(
      screen.getByText("GPT-6 Mini").parentElement?.className,
    );
    expect(permission.className).toBe(
      screen.getByText("Low").parentElement?.className,
    );
    expect(permission.title).toContain("elevated risk");
    expect(permission.querySelector("svg")).toBeTruthy();
  });

  it("hides effort trigger when selected model explicitly declares supportedEfforts: []", () => {
    const session = makeSession({
      config: {
        model: "claude-haiku-4-5",
        effort: "high",
        permissionMode: "default",
      },
    });
    const options = makeOptions({
      models: [
        {
          value: "claude-haiku-4-5",
          label: "Haiku 4.5",
          supportedEfforts: [],
        },
      ],
      efforts: [
        { value: "low", label: "Low" },
        { value: "high", label: "High" },
      ],
      current: session.config,
      editable: { model: true, effort: true, permissionMode: true },
    });

    renderToolbar({ session, options });

    expect(screen.getByRole("button", { name: "Model" })).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Reasoning effort" }),
    ).toBeNull();
  });

  it("surfaces update failures via onError and returns null when there is nothing to show", async () => {
    const session = makeSession();
    const onError = vi.fn();
    const onUpdateConfig = vi
      .fn()
      .mockRejectedValueOnce(new Error("Session is busy"));

    const { rerender } = renderToolbar({ session, onUpdateConfig, onError });

    fireEvent.click(screen.getByRole("button", { name: "Reasoning effort" }));
    fireEvent.click(screen.getByRole("option", { name: "Low" }));
    await waitFor(() => {
      expect(onError).toHaveBeenCalledWith("Session is busy");
    });

    // Session with no config and no options renders nothing.
    const emptySession = makeSession({
      config: undefined,
      capabilities: {
        ...session.capabilities,
        configureSession: false,
        createSession: false,
      },
    });
    rerender(<SessionConfigToolbar session={emptySession} options={null} />);
    expect(screen.queryByTestId("session-config-toolbar")).toBeNull();
  });

  it("formats effort and permission labels consistently", () => {
    expect(formatEffortDisplay("low")).toBe("Low");
    expect(formatEffortDisplay("xhigh")).toBe("XHigh");
    expect(formatEffortDisplay("custom-tier")).toBe("Custom-tier");
    expect(formatPermissionModeDisplay("on")).toMatchObject({
      label: "Allow All",
      dangerous: true,
    });
    expect(formatPermissionModeDisplay("accept-edits")).toMatchObject({
      label: "Accept Edits",
      dangerous: false,
    });
  });

  it("capitalizes lowercase effort option labels returned by backend catalogs", () => {
    const onUpdateConfig = vi.fn();
    renderToolbar({
      session: makeSession({ config: { model: "auto", effort: "low" } }),
      options: makeOptions({
        models: [{ value: "auto", label: "Auto" }],
        efforts: [
          { value: "low", label: "low", description: "Minimal reasoning." },
          { value: "xhigh", label: "xhigh" },
          { value: "max", label: "max" },
        ],
        current: { model: "auto", effort: "low" },
      }),
      onUpdateConfig,
    });

    fireEvent.click(screen.getByRole("button", { name: "Reasoning effort" }));
    const effortItems = screen.getAllByRole("option");
    expect(effortItems[0].textContent).toContain("Low");
    expect(effortItems[0].textContent).not.toMatch(/^low/);
    expect(effortItems[1].textContent).toBe("XHigh");
    expect(effortItems[2].textContent).toBe("Max");
  });

  it("shows Next turn indicator and tooltip context when editable while running", () => {
    const runningSession = makeSession({ status: "running" });
    const { rerender } = renderToolbar({ session: runningSession });

    expect(screen.getByTestId("next-turn-config-label").textContent).toBe(
      "Next turn",
    );
    expect(
      screen.getByRole("button", { name: "Permission mode" }).title,
    ).toContain("(applies to next turn)");

    rerender(
      <SessionConfigToolbar
        session={makeSession({ status: "idle" })}
        options={makeOptions()}
        onUpdateConfig={vi.fn().mockResolvedValue(runningSession)}
      />,
    );
    expect(screen.queryByTestId("next-turn-config-label")).toBeNull();
  });
});
