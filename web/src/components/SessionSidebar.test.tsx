import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as api from "../api";
import type { AgentInfo, PodiumSettings, UnifiedSession } from "../types";
import { SessionSidebar } from "./SessionSidebar";
import {
  applyProgress,
  nextPending,
  observeResults,
  pendingTargets,
  projectGroups,
} from "./sessionViews";
import {
  makeCapabilities,
  makePodiumSettings,
  makeReadOnlyCapabilities,
  makeSessionOwner,
  makeTestAgent,
  makeTestSession,
  mockViewportMedia,
} from "./testFixtures";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mockMobileViewport() {
  return mockViewportMedia("(width < 48rem)").matches;
}

function makeAgent(overrides: Partial<AgentInfo>): AgentInfo {
  return makeTestAgent(overrides);
}

function makeSession(overrides: Partial<UnifiedSession>): UnifiedSession {
  return makeTestSession({
    id: "codex:1",
    nativeId: "1",
    title: "Refactor proxy",
    cwd: "/home/dev/agent-maestro",
    ...overrides,
  });
}

function makeSettings(
  hookState: PodiumSettings["claudeHook"]["state"],
  awayMode = false,
): PodiumSettings {
  return makePodiumSettings(hookState, awayMode, {
    settingsPath: "/home/dev/.claude/settings.json",
    warning: hookState === "port_mismatch" ? "Hook port mismatch" : undefined,
  });
}

type SidebarProps = Parameters<typeof SessionSidebar>[0];

function buildSidebarProps(
  overrides: Partial<SidebarProps> = {},
): SidebarProps {
  return {
    sessions: [],
    agents: [],
    selectedSessionId: null,
    connectionState: "connected",
    loading: false,
    canLogout: false,
    podiumSettings: makeSettings("not_installed"),
    awayToggling: false,
    theme: "system",
    onSelectSession: vi.fn(),
    onRenameSession: vi
      .fn()
      .mockImplementation(async (sessionId: string, title: string) =>
        makeSession({ id: sessionId, title }),
      ),
    onRefresh: vi.fn(),
    onLogout: vi.fn(),
    onToggleAwayMode: vi.fn().mockResolvedValue(undefined),
    onOpenRemoteApprovalModal: vi.fn(),
    onOpenDoctorModal: vi.fn(),
    onCycleTheme: vi.fn(),
    ...overrides,
  };
}

function renderSidebar(overrides: Partial<SidebarProps> = {}) {
  const props = buildSidebarProps(overrides);
  const result = render(<SessionSidebar {...props} />);
  return {
    ...result,
    props,
    rerenderWith(nextOverrides: Partial<SidebarProps>) {
      result.rerender(
        <SessionSidebar
          {...buildSidebarProps({ ...props, ...nextOverrides })}
        />,
      );
    },
  };
}

describe("SessionSidebar", () => {
  it("auto-hides the session list scrollbar in the two-pane layout", () => {
    vi.useFakeTimers();
    renderSidebar({ sessions: [makeSession({})] });
    const list = screen.getByRole("region", { name: "Session list" });
    expect(list.classList.contains("md:scrollbar-auto-hide")).toBe(true);
    expect(list.hasAttribute("data-scrolling")).toBe(false);
    fireEvent.scroll(list);
    expect(list.hasAttribute("data-scrolling")).toBe(true);
    vi.advanceTimersByTime(600);
    expect(list.hasAttribute("data-scrolling")).toBe(false);
  });

  it("offers diagnostics when none of the agents can create a chat", () => {
    const onOpenDoctorModal = vi.fn();
    renderSidebar({
      sessions: [],
      agents: [],
      onStartNewChat: vi.fn(),
      onOpenDoctorModal,
    });
    fireEvent.click(screen.getByRole("button", { name: "Open Doctor" }));
    expect(onOpenDoctorModal).toHaveBeenCalledTimes(1);
  });

  it("offers New chat in the mobile empty state when an agent can create a session", () => {
    mockMobileViewport();
    const onStartNewChat = vi.fn();
    renderSidebar({ agents: [makeAgent({})], onStartNewChat });
    const list = within(screen.getByRole("region", { name: "Session list" }));
    fireEvent.click(list.getByRole("button", { name: "New chat" }));
    expect(onStartNewChat).toHaveBeenCalledOnce();
  });

  it("confirms sign-out inline and preserves the session when canceled", () => {
    mockMobileViewport();
    const onLogout = vi.fn();
    renderSidebar({ canLogout: true, onLogout });
    fireEvent.click(screen.getByRole("button", { name: "Podium options" }));
    const menu = within(screen.getByRole("dialog", { name: "Podium options" }));
    fireEvent.click(menu.getByRole("button", { name: /Sign out/ }));
    expect(onLogout).not.toHaveBeenCalled();
    fireEvent.click(menu.getByRole("button", { name: "Cancel" }));
    expect(onLogout).not.toHaveBeenCalled();
    fireEvent.click(menu.getByRole("button", { name: /Sign out/ }));
    fireEvent.click(menu.getByRole("button", { name: "Confirm sign out" }));
    expect(onLogout).toHaveBeenCalledTimes(1);
  });

  it.each([
    { cancelable: false, releaseY: 110 },
    { cancelable: true, releaseY: 85 },
  ])(
    "skips a native or withdrawn pull ($cancelable, $releaseY)",
    ({ cancelable, releaseY }) => {
      mockMobileViewport();
      const { props } = renderSidebar();
      const list = screen.getByRole("region", { name: "Session list" });
      const point = (clientY: number) => ({ clientX: 70, clientY });
      fireEvent.touchStart(list, { touches: [point(20)] });
      fireEvent.touchMove(list, { touches: [point(95)], cancelable });
      fireEvent.touchEnd(list, {
        touches: [],
        changedTouches: [point(releaseY)],
      });
      expect(props.onRefresh).not.toHaveBeenCalled();
    },
  );

  it("refreshes once on release of a deliberate mobile pull at the top", () => {
    const matches = mockMobileViewport();
    const { props, rerenderWith } = renderSidebar({
      sessions: [makeSession({})],
    });
    const list = screen.getByRole("region", { name: "Session list" });
    const at = (clientY: number, clientX = 70) => ({
      touches: [{ clientX, clientY }],
    });
    const pull = (y = 110, x = 70) => {
      fireEvent.touchStart(list, at(20));
      fireEvent.touchMove(list, at(y, x));
      fireEvent.touchEnd(list, {
        touches: [],
        changedTouches: at(y, x).touches,
      });
    };
    list.scrollTop = 25;
    pull();
    list.scrollTop = 0;
    pull(48);
    pull(105, 220);
    fireEvent.touchStart(list, at(20));
    fireEvent.touchMove(list, at(116));
    fireEvent.touchCancel(list);
    fireEvent.touchStart(list, at(20));
    fireEvent.touchMove(list, {
      touches: [...at(103).touches, ...at(105).touches],
    });
    fireEvent.touchEnd(list, { touches: [] });
    fireEvent.touchStart(list, at(20));
    fireEvent.touchMove(list, at(114));
    fireEvent.touchMove(list, at(38));
    fireEvent.touchEnd(list, { touches: [] });
    expect(props.onRefresh).not.toHaveBeenCalled();
    list.scrollTop = -1;
    fireEvent.touchStart(list, at(20));
    const offset = () =>
      Number.parseFloat(list.style.transform.slice("translateY(".length));
    fireEvent.touchMove(list, at(56));
    const first = offset();
    expect(first).toBeGreaterThan(0);
    expect(
      screen.getByText("Pull to refresh").classList.contains("sr-only"),
    ).toBe(true);
    fireEvent.touchMove(list, at(92));
    const second = offset();
    expect(second).toBeGreaterThan(first);
    expect(second - first).toBeLessThan(first);
    fireEvent.touchMove(list, at(128));
    expect(offset()).toBeGreaterThan(second);
    expect(offset() - second).toBeLessThan(second - first);
    const hint = screen.getByText("Release to refresh");
    expect(hint.classList.contains("sr-only")).toBe(true);
    expect(
      hint.parentElement?.querySelectorAll('[aria-hidden="true"]'),
    ).toHaveLength(3);
    expect(props.onRefresh).not.toHaveBeenCalled();
    fireEvent.touchEnd(list, { touches: [], changedTouches: at(128).touches });
    expect(props.onRefresh).toHaveBeenCalledOnce();
    rerenderWith({ loading: true });
    expect(screen.getByText("Refreshing sessions")).toBeTruthy();
    expect(offset()).toBeGreaterThan(0);
    pull();
    rerenderWith({ loading: false });
    expect(screen.queryByText("Refreshing sessions")).toBeNull();
    expect(offset()).toBe(0);
    matches.mockReturnValue(false);
    pull();
    expect(props.onRefresh).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Refresh sessions" }));
    expect(props.onRefresh).toHaveBeenCalledTimes(2);
  });

  it("stratifies offline sleeping peers from action-required endpoints", () => {
    const peer = {
      id: "peer",
      name: "HP ZBook",
      baseUrl: "https://peer.example",
      enabled: true,
      hasApiKey: true,
      createdAt: "",
      updatedAt: "",
      lastError: "Peer SSE connect timed out after 30000ms",
      lastErrorCode: "stream_dropped",
    };
    const { rerenderWith } = renderSidebar({
      endpoints: [{ ...peer, status: "connecting" }],
      onOpenEndpointsModal: vi.fn(),
    });
    expect(screen.queryByTestId("endpoint-degraded-banner")).toBeNull();
    // Transient offline/sleeping peer does NOT occupy the top sidebar alert banner,
    // and footer shows calm online count 0/1.
    rerenderWith({
      endpoints: [{ ...peer, status: "unreachable" }],
      onOpenEndpointsModal: vi.fn(),
    });
    expect(screen.queryByTestId("endpoint-degraded-banner")).toBeNull();
    expect(screen.getByTestId("endpoints-online-count").textContent).toBe(
      "0/1",
    );
    expect(screen.queryByTestId("endpoints-attention-dot")).toBeNull();

    // Saved private tunnel offline also stays low-noise offline.
    rerenderWith({
      endpoints: [
        {
          ...peer,
          status: "unreachable",
          lastErrorCode: "tunnel_offline",
          lastError:
            "Machine may be offline or its forwarded port stopped. Will retry automatically; if the URL changed, edit the endpoint.",
        },
      ],
      onOpenEndpointsModal: vi.fn(),
    });
    expect(screen.queryByTestId("endpoint-degraded-banner")).toBeNull();
    expect(screen.queryByTestId("endpoints-attention-dot")).toBeNull();

    // Action-required status (auth_error / incompatible / etc.) DOES render the prominent alert banner.
    rerenderWith({
      endpoints: [
        {
          ...peer,
          status: "auth_error",
          lastErrorCode: "endpoint_auth_failed",
          lastError: "Sign in again",
        },
      ],
      onOpenEndpointsModal: vi.fn(),
    });
    const banner = screen.getByTestId("endpoint-degraded-banner");
    expect(banner.textContent).toContain("HP ZBook needs attention");
    expect(banner.textContent).toContain("Sign in again");
    expect(screen.getByTestId("endpoints-attention-dot")).toBeTruthy();
  });
  it.each(["codex", "claude", "copilot", "antigravity"] as const)(
    "applies the same source filter to %s, without guessing from titles",
    (agentId) => {
      const sessions = ["cli", "podium", "exec", "sdk", "sdk-cli"].map(
        (source) =>
          makeSession({
            agentId,
            source,
            id: agentId + ":" + source,
            title: "Review council",
          }),
      );
      const { container } = renderSidebar({ sessions });
      const ids = () =>
        Array.from(container.querySelectorAll("[data-session-row]"), (row) =>
          row.getAttribute("data-session-row"),
        );
      expect(ids()).toEqual([agentId + ":cli", agentId + ":podium"]);
      if (agentId === "claude") {
        expect(screen.getByText("Claude Podium")).toBeTruthy();
      }
      fireEvent.click(
        screen.getByRole("button", { name: /^Automated runs\b/ }),
      );
      expect(ids()).toEqual(sessions.map((s) => s.id));
    },
  );
  it("hides automated runs by source across views, pins, recents, counts and pending navigation", () => {
    vi.spyOn(api, "fetchSessionProjects").mockResolvedValue([]);
    const normal = makeSession({ title: "Review council", source: "desktop" });
    const sdk = makeSession({
      title: "Review council",
      agentId: "claude",
      id: "claude:job",
      source: "SDK",
      status: "running",
    });
    const exec = makeSession({
      id: "ep:peer1234:codex:review",
      endpointId: "peer1234",
      title: "Check code",
      source: "exec",
      status: "waiting_approval",
    });
    const sessions = [normal, sdk, exec];
    const targets = vi.fn();
    const pins = {
      sessions,
      byId: new Map([[sdk.id, { sessionId: sdk.id }]]),
      recent: [exec],
      unavailable: [],
      enabled: true,
      error: "",
      saving: false,
      canPin: () => true,
      toggle: vi.fn(),
      unpin: vi.fn(),
      clearPrunedSessionId: vi.fn(),
      pruneDeletedPins: vi.fn(),
    };
    const { container } = renderSidebar({
      sessions,
      pins,
      onPendingChange: targets,
    });
    const rows = () =>
      Array.from(container.querySelectorAll("[data-session-row]"), (r) =>
        r.getAttribute("data-session-row"),
      );
    const toggle = screen.getByRole("button", {
      name: /^Automated runs\b/,
    });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.textContent).toContain("2");
    expect(rows()).toEqual([normal.id]);
    expect(screen.getByText("Codex Desktop")).toBeTruthy();
    expect(container.querySelector("[data-recent]")).toBeNull();
    expect(targets).toHaveBeenLastCalledWith([]);
    expect(screen.getByText("1 of 3 loaded")).toBeTruthy();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(rows()).toEqual([exec.id, sdk.id, normal.id]);
    expect(screen.getByText("Claude SDK")).toBeTruthy();
    expect(screen.getByText("Codex Exec")).toBeTruthy();
    expect(
      container.querySelector("[data-recent]")?.getAttribute("data-recent"),
    ).toBe(exec.id);
    expect(targets).toHaveBeenLastCalledWith([{ sessionId: exec.id }]);
    fireEvent.click(screen.getByRole("button", { name: "Activity view" }));
    expect(rows()).toEqual([exec.id, sdk.id, normal.id]);
    fireEvent.click(screen.getByRole("button", { name: "By project view" }));
    expect(rows()).toHaveLength(3);
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(rows()).toEqual([normal.id]);
    fireEvent.change(screen.getByLabelText("Filter sessions"), {
      target: { value: "Codex Desktop" },
    });
    expect(rows()).toEqual([normal.id]);
  });
  it("keeps an all-automated list recoverable without looking undiscovered", () => {
    const { container } = renderSidebar({
      sessions: [
        makeSession({ id: "claude:job", agentId: "claude", source: "sdk-cli" }),
      ],
    });
    expect(container.querySelector("[data-session-row]")).toBeNull();
    expect(screen.queryByText("No sessions discovered yet")).toBeNull();
    expect(screen.getByText("Automated runs are hidden")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Automated runs\b/ }));
    expect(screen.getByText("Claude SDK")).toBeTruthy();
  });
  it("scopes Automated runs count and hidden empty state to agent and search filters", () => {
    renderSidebar({
      sessions: [
        makeSession({
          id: "codex:main",
          agentId: "codex",
          source: "cli",
          title: "Interactive Codex work",
        }),
        makeSession({
          id: "antigravity:exec1",
          agentId: "antigravity",
          source: "exec",
          title: "Review council pass",
        }),
        makeSession({
          id: "claude:sdk1",
          agentId: "claude",
          source: "sdk-cli",
          title: "Nightly lint job",
        }),
      ],
    });
    const toggle = screen.getByRole("button", { name: /^Automated runs\b/ });
    expect(toggle.textContent).toContain("2");

    // Filtering to an agent whose only sessions are automated runs updates the
    // badge count and shows "Automated runs are hidden" instead of "No matching sessions".
    fireEvent.click(screen.getByRole("button", { name: "Agy" }));
    expect(toggle.textContent).toContain("1");
    expect(screen.getByText("Automated runs are hidden")).toBeTruthy();

    // A search query matching only interactive sessions drops the automated
    // badge count to 0 and hides the number.
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    fireEvent.change(screen.getByLabelText("Filter sessions"), {
      target: { value: "Interactive Codex" },
    });
    expect(toggle.textContent).toBe("Automated runs");

    // A search query matching only an automated run keeps its count and explains
    // why the list is empty until Automated runs is enabled.
    fireEvent.change(screen.getByLabelText("Filter sessions"), {
      target: { value: "Nightly lint" },
    });
    expect(toggle.textContent).toContain("1");
    expect(screen.getByText("Automated runs are hidden")).toBeTruthy();

    // A recent-only automated visit outside loaded `sessions` still explains
    // why the filtered list is empty without inflating the loaded-session count.
    cleanup();
    const recentOnlyExec = makeSession({
      id: "antigravity:recent-only",
      agentId: "antigravity",
      source: "exec",
      title: "Archived review council run",
    });
    const recentOnlySessions = [
      makeSession({
        id: "codex:main",
        agentId: "codex",
        source: "cli",
        title: "Interactive Codex work",
      }),
    ];
    renderSidebar({
      sessions: recentOnlySessions,
      pins: {
        sessions: recentOnlySessions,
        byId: new Map(),
        recent: [recentOnlyExec],
        unavailable: [],
        enabled: true,
        error: "",
        saving: false,
        canPin: () => true,
        toggle: vi.fn(),
        unpin: vi.fn(),
        clearPrunedSessionId: vi.fn(),
        pruneDeletedPins: vi.fn(),
      },
    });
    const recentToggle = screen.getByRole("button", {
      name: /^Automated runs\b/,
    });
    fireEvent.change(screen.getByLabelText("Filter sessions"), {
      target: { value: "Archived review council" },
    });
    expect(recentToggle.textContent).toBe("Automated runs");
    expect(screen.getByText("Automated runs are hidden")).toBeTruthy();
  });
  it("excludes automated runs from New results even when Automated runs is enabled", () => {
    const interactive = makeSession({
      id: "antigravity:main",
      agentId: "antigravity",
      source: "cli",
      status: "running",
      title: "Interactive work",
    });
    const agyExec = makeSession({
      id: "antigravity:review",
      agentId: "antigravity",
      source: "exec",
      status: "running",
      title: "Review council pass",
    });
    const claudeSdk = makeSession({
      id: "claude:sub",
      agentId: "claude",
      source: "sdk-cli",
      status: "running",
      title: "Claude check",
    });
    const { container, rerenderWith } = renderSidebar({
      sessions: [interactive, agyExec, claudeSdk],
    });
    rerenderWith({
      sessions: [
        { ...interactive, status: "idle" },
        { ...agyExec, status: "idle" },
        { ...claudeSdk, status: "idle" },
      ],
    });
    fireEvent.click(screen.getByRole("button", { name: /^Automated runs\b/ }));
    const unreadGroup = container.querySelector(
      '[data-session-group="unread"]',
    );
    expect(unreadGroup).toBeTruthy();
    const unreadIds = Array.from(
      unreadGroup!.querySelectorAll("[data-session-row]"),
      (el) => el.getAttribute("data-session-row"),
    );
    expect(unreadIds).toEqual([interactive.id]);
    expect(
      observeResults(
        {
          active: new Set([agyExec.id, claudeSdk.id]),
          unread: new Set([agyExec.id]),
        },
        [
          { ...agyExec, status: "idle" },
          { ...claudeSdk, status: "idle" },
        ],
        null,
      ),
    ).toEqual({ active: new Set(), unread: new Set() });
  });
  it("keeps running status accessible in each view and labels requests that need attention", () => {
    vi.spyOn(api, "fetchSessionProjects").mockResolvedValue([]);
    renderSidebar({
      sessions: [
        makeSession({
          id: "codex:run",
          title: "Test login",
          status: "running",
        }),
        makeSession({
          id: "codex:ask",
          title: "Choose theme",
          status: "waiting_question",
        }),
        makeSession({
          id: "codex:approve",
          title: "Update docs",
          status: "waiting_approval",
        }),
      ],
    });
    for (const view of ["Activity", "By project", "All"]) {
      fireEvent.click(screen.getByRole("button", { name: view + " view" }));
      const row = screen.getByRole("button", { name: /Test login.*Running/ });
      const status = within(row).getByTitle("Running");
      expect(
        within(status).getByText("Running").classList.contains("sr-only"),
      ).toBe(true);
      expect(screen.getByText("Question")).toBeTruthy();
      expect(screen.getByText("Approval")).toBeTruthy();
    }
  });

  it("shows background results in priority order, then marks them read on selection", () => {
    const ask = makeSession({
      id: "codex:ask",
      status: "waiting_question",
      title: "Approve color",
    });
    const done = makeSession({
      id: "codex:done",
      status: "running",
      title: "Finished",
    });
    const run = makeSession({
      id: "codex:run",
      status: "running",
      title: "In flight",
    });
    const { container, rerenderWith } = renderSidebar({
      sessions: [run, done, ask],
    });
    fireEvent.click(screen.getByRole("button", { name: "Activity view" }));
    const rows = () =>
      Array.from(container.querySelectorAll("[data-session-row]"), (e) =>
        e.getAttribute("data-session-row"),
      );
    const sessions = [run, { ...done, status: "idle" as const }, ask];
    rerenderWith({ sessions });
    expect(rows()).toEqual([ask.id, done.id, run.id]);
    rerenderWith({ sessions, selectedSessionId: done.id });
    expect(rows()).toEqual([ask.id, run.id, done.id]);
    fireEvent.click(screen.getByRole("button", { name: "All view" }));
    expect(rows()).toEqual([run.id, done.id, ask.id]);
  });
  it("replaces stale cards without masking an idle owner during a scan", () => {
    const row = makeSession({
      controlMode: "managed",
      status: "idle",
      pendingInteractions: [
        {
          requestId: "expired",
          sessionId: "codex:1",
          ts: "",
          kind: "command_approval",
          title: "Expired",
        },
      ],
    });
    expect(
      applyProgress(row, { pendingInteractions: [], status: "running" }),
    ).toMatchObject({ status: "idle", pendingInteractions: [] });
    expect(
      applyProgress(
        { ...row, controlMode: "discovered" },
        { status: "running" },
      ).status,
    ).toBe("running");
  });
  it("opens on Activity, moves pinned requests once and restores their pin after review", () => {
    const a = makeSession({ status: "waiting_approval" });
    const b = makeSession({ id: "codex:b", status: "running" });
    const c = makeSession({ id: "codex:c" });
    const pins = {
      sessions: [a],
      byId: new Map([[a.id, { sessionId: a.id }]]),
      recent: [],
      unavailable: [],
      enabled: true,
      error: "",
      saving: false,
      canPin: () => true,
      toggle: vi.fn(),
      unpin: vi.fn(),
      clearPrunedSessionId: vi.fn(),
      pruneDeletedPins: vi.fn(),
    };
    const { container, rerenderWith } = renderSidebar({
      sessions: [c, b, a],
      pins,
    });
    const groups = () =>
      Array.from(container.querySelectorAll("[data-session-group]"), (g) =>
        g.getAttribute("data-session-group"),
      );
    expect(
      screen
        .getByRole("button", { name: "Activity view" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(groups()).toEqual(["waiting", "running", "all"]);
    expect(container.querySelectorAll("[data-session-row]")).toHaveLength(3);
    expect(screen.getByText("Approval")).toBeTruthy();
    rerenderWith({
      sessions: [c, b, { ...a, status: "idle" }],
      selectedSessionId: a.id,
      pins,
    });
    expect(groups()).toEqual(["running", "pinned", "all"]);
    fireEvent.click(screen.getByRole("button", { name: "Search sessions" }));
    const search = screen.getByLabelText("Filter sessions");
    expect(document.activeElement).toBe(search);
    fireEvent.change(search, { target: { value: "absent" } });
    expect(groups()).toEqual([]);
    fireEvent.keyDown(search, { key: "Escape" });
    expect(groups()).toEqual(["running", "pinned", "all"]);
  });
  it("shows the loaded count without requiring a filter panel", () => {
    renderSidebar({ sessions: [makeSession({})], agents: [makeAgent({})] });
    expect(screen.getByRole("button", { name: "All agents" })).toHaveProperty(
      "disabled",
      true,
    );
    expect(
      screen.getByText("1 of 1 loaded").classList.contains("sr-only"),
    ).toBe(false);
  });
  it("keeps pins unique and recent visits reachable outside the discovery window", () => {
    const a = makeSession({}),
      b = makeSession({ id: "codex:b", title: "Old conversation" });
    const pins = {
      sessions: [a],
      byId: new Map([[a.id, { sessionId: a.id }]]),
      recent: [b],
      unavailable: [],
      enabled: true,
      error: "",
      saving: false,
      canPin: () => true,
      toggle: vi.fn(),
      unpin: vi.fn(),
      clearPrunedSessionId: vi.fn(),
      pruneDeletedPins: vi.fn(),
    };
    const { container } = renderSidebar({ sessions: [a, a], pins });
    expect(container.querySelectorAll("[data-session-row]")).toHaveLength(1);
    expect(
      container.querySelector('[data-session-group="pinned"]'),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /Return to Old conversation/ }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Activity view" }));
    expect(container.querySelectorAll("[data-session-row]")).toHaveLength(1);
  });
  it("keeps request navigation and project grouping machine-specific", () => {
    const a = makeSession({
      pendingInteractions: ["a", "b"].map((requestId) => ({
        requestId,
        sessionId: "codex:1",
        ts: "",
        kind: "command_approval",
        title: "Review",
      })),
    });
    const b = makeSession({
      id: "ep:peer1234:codex:1",
      endpointId: "peer1234",
      endpointName: "Mac",
      status: "waiting_question",
    });
    const targets = pendingTargets([a, b]);
    expect(targets).toHaveLength(3);
    expect(nextPending(targets, a.id).requestId).toBe("a");
    expect(nextPending(targets, a.id, targets[0]).requestId).toBe("b");
    expect(nextPending(targets, a.id, targets[1]).sessionId).toBe(b.id);
    expect(projectGroups([a, b], new Map())).toHaveLength(2);
    const initial = observeResults(
      { active: new Set(), unread: new Set() },
      [a, b],
      null,
    );
    const omitted = observeResults(initial, [], null);
    expect(
      observeResults(omitted, [makeSession({})], null).unread.has(a.id),
    ).toBe(true);
    expect(
      observeResults(omitted, [], null, (id) => id === a.id).active.has(a.id),
    ).toBe(false);
    const clones = projectGroups(
      [
        makeSession({ cwd: "/one/repo/src" }),
        makeSession({ id: "codex:two", cwd: "/two/repo" }),
      ],
      new Map([
        ["codex:1", { root: "/one/repo", cwd: "/one/repo/src" }],
        ["codex:two", { root: "wrong", cwd: "unrelated" }],
      ]),
    );
    expect(clones.map((g) => g.label)).toEqual(["one/repo", "two/repo"]);
    const next = observeResults(
      initial,
      [makeSession({}), { ...b, status: "idle" }],
      a.id,
    );
    expect([...next.unread]).toEqual([b.id]);
  });
  it("does not accumulate duplicate rows when switching machines", () => {
    const local = makeSession({});
    const peer = makeSession({
      id: "ep:ep123456:codex:1",
      endpointId: "ep123456",
      endpointName: "Laptop",
    });
    const { container } = renderSidebar({
      sessions: [local, local, local, peer, peer],
      selectedSessionId: local.id,
      endpoints: [
        {
          id: "ep123456",
          name: "Laptop",
          baseUrl: "https://laptop.devtunnels.ms",
          enabled: true,
          hasApiKey: true,
          status: "connected",
          createdAt: peer.createdAt,
          updatedAt: peer.updatedAt,
        },
      ],
    });
    const strip = screen.getByTestId("endpoint-filter-strip");
    const switchTo = (machine: string) => {
      fireEvent.click(within(strip).getByRole("button", { name: machine }));
      return Array.from(
        container.querySelectorAll("[data-session-row]"),
        (el) => el.getAttribute("data-session-row"),
      );
    };
    for (let i = 0; i < 3; i++) {
      expect(switchTo("Laptop")).toEqual([peer.id]);
      expect(switchTo("Local")).toEqual([local.id]);
      expect(switchTo("All")).toEqual([local.id, peer.id]);
      expect(
        container.querySelectorAll('[data-session-row][aria-current="true"]'),
      ).toHaveLength(1);
    }
  });

  it("keeps a deep-linked Codex subagent out of the list without hiding a same-title fork", () => {
    const parent = makeSession({});
    const child = makeSession({
      id: "codex:child",
      nativeId: "child",
      source: "subagent",
    });
    const fork = makeSession({
      id: "codex:fork",
      nativeId: "fork",
      forkedFrom: parent.id,
    });
    const { container } = renderSidebar({
      sessions: [child, parent, fork],
      selectedSessionId: child.id,
    });
    expect(
      Array.from(container.querySelectorAll("[data-session-row]"), (el) =>
        el.getAttribute("data-session-row"),
      ),
    ).toEqual([parent.id, fork.id]);
  });

  it("hides agent filter strip for 1 agent, filters by pill and alias for 2+, and resets stale agent filter when sessions disappear", () => {
    const codexSession = makeSession({
      id: "codex:1",
      agentId: "codex",
      title: "Fix server route",
    });
    const agySession = makeSession({
      id: "antigravity:2",
      agentId: "antigravity",
      title: "Migrate router",
    });

    const { rerenderWith } = renderSidebar({ sessions: [codexSession] });
    expect(screen.queryByRole("group", { name: "Filter by agent" })).toBeNull();

    rerenderWith({
      sessions: [codexSession, agySession],
      podiumSettings: null,
    });

    expect(screen.getByRole("group", { name: "Filter by agent" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Agy" }));
    expect(screen.getByText("Migrate router")).toBeTruthy();
    expect(screen.queryByText("Fix server route")).toBeNull();

    // If Antigravity sessions disappear while filtered to "antigravity",
    // selection must reset to "all" so Codex remains visible.
    rerenderWith({ sessions: [codexSession], podiumSettings: null });
    expect(screen.getByText("Fix server route")).toBeTruthy();

    // Restore both sessions and verify alias-only search ("openai" -> codex,
    // not present in title/cwd/source/agentId/label).
    rerenderWith({
      sessions: [codexSession, agySession],
      podiumSettings: null,
    });
    fireEvent.change(screen.getByLabelText("Filter sessions"), {
      target: { value: "openai" },
    });
    expect(screen.getByText("Fix server route")).toBeTruthy();
    expect(screen.queryByText("Migrate router")).toBeNull();
  });

  it("gates Claude remote/hook controls by installation, storage/session fallback, and hook state", () => {
    const claudeInstalledOnly = makeAgent({
      id: "claude",
      installed: true,
      storageReadable: false,
      sessionCount: 0,
    });
    const claudeNotInstalled = makeAgent({
      id: "claude",
      installed: false,
      storageReadable: false,
      sessionCount: 0,
    });
    const claudeReadableStorageOnly = makeAgent({
      id: "claude",
      installed: false,
      storageReadable: true,
      sessionCount: 0,
    });
    const existingClaudeSession = makeSession({
      id: "claude:1",
      agentId: "claude",
      title: "Existing Claude session",
    });

    // Not installed and no storage/sessions -> no Away/Hook controls even if hook state is degraded.
    const { rerenderWith } = renderSidebar({
      agents: [claudeNotInstalled],
      podiumSettings: makeSettings("port_mismatch"),
    });
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByRole("button", { name: "Hook" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Remote approval hook settings" }),
    ).toBeNull();

    // Installed (with storageReadable: false) + hook not_installed -> intentionally omitted from header.
    rerenderWith({
      agents: [claudeInstalledOnly],
      podiumSettings: makeSettings("not_installed"),
    });
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByRole("button", { name: "Hook" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Remote approval hook settings" }),
    ).toBeNull();

    // Installed (with storageReadable: false) + hook installed -> shows Away toggle & settings gear.
    rerenderWith({
      agents: [claudeInstalledOnly],
      podiumSettings: makeSettings("installed", true),
    });
    const awaySwitch = screen.getByRole("switch");
    expect(awaySwitch.getAttribute("aria-checked")).toBe("true");
    expect(
      screen.getByRole("button", { name: "Remote approval hook settings" }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Hook" })).toBeNull();

    // Installed (with storageReadable: false) + degraded hook -> shows exact "Hook" warning pill.
    rerenderWith({
      agents: [claudeInstalledOnly],
      podiumSettings: makeSettings("port_mismatch"),
    });
    expect(screen.getByRole("button", { name: "Hook" })).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Remote approval hook settings" }),
    ).toBeNull();

    // Storage-readable fallback (CLI absent, no sessions) still surfaces degraded Hook pill.
    rerenderWith({
      sessions: [],
      agents: [claudeReadableStorageOnly],
      podiumSettings: makeSettings("port_mismatch"),
    });
    expect(screen.getByRole("button", { name: "Hook" })).toBeTruthy();

    // Existing Claude session fallback (installed: false, storageReadable: false) still surfaces Hook pill.
    rerenderWith({
      sessions: [existingClaudeSession],
      agents: [claudeNotInstalled],
      podiumSettings: makeSettings("port_mismatch"),
    });
    expect(screen.getByRole("button", { name: "Hook" })).toBeTruthy();
  });

  it("shows Doctor trigger button with warning indicator only for installed agents and calls onOpenDoctorModal", () => {
    const installedWithWarn = makeAgent({
      id: "copilot",
      installed: true,
      warnings: ["Copilot CLI not found on PATH"],
    });
    const uninstalledWithWarn = makeAgent({
      id: "claude",
      installed: false,
      warnings: ["Stale warning on uninstalled agent"],
    });

    const { props, rerenderWith } = renderSidebar({
      agents: [uninstalledWithWarn],
      podiumSettings: makeSettings("not_installed"),
    });

    // Uninstalled agent warnings must NOT trigger the Doctor warning indicator.
    const cleanBtn = screen.getByRole("button", { name: "Doctor" });
    fireEvent.click(cleanBtn);
    expect(props.onOpenDoctorModal).toHaveBeenCalledTimes(1);

    // Installed agent with warning switches accessible label, amber color, and warning dot.
    rerenderWith({
      agents: [uninstalledWithWarn, installedWithWarn],
      podiumSettings: makeSettings("not_installed"),
    });
    const warnedBtn = screen.getByRole("button", {
      name: "Doctor (warnings detected)",
    });
    expect(warnedBtn.className).toContain("text-amber-700");
    expect(screen.getByTestId("doctor-warning-dot")).toBeTruthy();

    // Update badge takes precedence over the corner dot while amber styling remains.
    rerenderWith({ agents: [installedWithWarn], updateAvailable: true });
    const flagged = screen.getByRole("button", {
      name: "Doctor (warnings detected, update available)",
    });
    expect(flagged.className).toContain("text-amber-700");
    expect(flagged.textContent).not.toContain("Warnings");
    expect(screen.queryByTestId("doctor-warning-dot")).toBeNull();
  });

  it("renders a compact sidebar warning banner without raw filesystem paths and avoids duplicate Doctor CTAs", () => {
    const codexWarn = makeAgent({
      id: "codex",
      installed: true,
      cliAvailable: false,
      capabilities: makeCapabilities({ createSession: false }),
      warnings: [
        "Codex sessions directory not readable at C:\\Users\\dev\\.codex\\sessions (EACCES)",
        "Codex CLI not found on PATH — live watch only",
      ],
    });
    const copilotWarn = makeAgent({
      id: "copilot",
      installed: true,
      cliAvailable: true,
      capabilities: makeCapabilities({ createSession: true }),
      warnings: [
        "2 Copilot sessions could not be read. See the Agent Maestro log.",
      ],
    });

    // When zero agents can start a chat, the empty state already renders "Open Doctor",
    // so the compact banner omits its inline Doctor button to avoid duplicate CTAs.
    const { props, rerenderWith } = renderSidebar({
      sessions: [],
      agents: [codexWarn],
      podiumSettings: makeSettings("not_installed"),
    });
    const singleBanner = screen.getByTestId("agent-warnings-banner");
    expect(singleBanner.textContent).toContain("Codex needs attention");
    expect(singleBanner.textContent).not.toContain("C:\\Users\\dev");
    expect(singleBanner.querySelector("button")).toBeNull();
    expect(screen.getByRole("button", { name: "Open Doctor" })).toBeTruthy();

    // When at least one agent can start a chat, the empty state hides the large Doctor CTA
    // and the banner exposes its compact "Doctor" button instead.
    rerenderWith({
      sessions: [],
      agents: [codexWarn, copilotWarn],
      podiumSettings: makeSettings("not_installed"),
    });
    const multiBanner = screen.getByTestId("agent-warnings-banner");
    expect(multiBanner.textContent).toContain("2 agents need attention");
    expect(multiBanner.textContent).toContain("Codex, Copilot");
    expect(multiBanner.textContent).not.toContain("C:\\Users\\dev");
    expect(screen.queryByRole("button", { name: "Open Doctor" })).toBeNull();
    const bannerBtn = multiBanner.querySelector("button");
    expect(bannerBtn?.textContent).toBe("Doctor");
    fireEvent.click(bannerBtn!);
    expect(props.onOpenDoctorModal).toHaveBeenCalledTimes(1);
  });

  const openRowMenuFor = (title: string) => {
    fireEvent.click(
      screen.getByRole("button", { name: `Session actions for ${title}` }),
    );
  };

  it("gates inline rename controls by capabilities.renameSession, submits trimmed title, cancels on Escape, and surfaces errors", async () => {
    const codexSession = makeSession({
      id: "codex:1",
      agentId: "codex",
      title: "Original Codex Title",
      capabilities: makeCapabilities({ steerTurn: true }),
    });
    const agySession = makeSession({
      id: "antigravity:2",
      agentId: "antigravity",
      title: "Antigravity Session",
      capabilities: makeCapabilities({ renameSession: false }),
    });

    const onRenameSession = vi
      .fn()
      .mockRejectedValueOnce(new Error("Session is busy"))
      .mockResolvedValueOnce({ ...codexSession, title: "Updated Codex Title" });

    const { container } = renderSidebar({
      sessions: [codexSession, agySession],
      onRenameSession,
    });

    // Only Codex exposes row overflow actions here (Rename); Antigravity has none.
    const actionsBtn = screen.getByRole("button", {
      name: "Session actions for Original Codex Title",
    });
    expect(
      screen.queryByRole("button", {
        name: "Session actions for Antigravity Session",
      }),
    ).toBeNull();
    // Ensure overflow button is NOT nested inside another <button>.
    expect(actionsBtn.parentElement?.closest("button")).toBeNull();
    expect(container.querySelector("button button")).toBeNull();

    // Open row menu -> Rename -> Escape cancels without submitting.
    fireEvent.click(actionsBtn);
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    const input = screen.getByLabelText("Session title") as HTMLInputElement;
    expect(input.value).toBe("Original Codex Title");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByLabelText("Session title")).toBeNull();

    // Re-open -> blank title shows inline validation error without API call.
    openRowMenuFor("Original Codex Title");
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    const editInput = screen.getByLabelText("Session title");
    fireEvent.change(editInput, { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: "Save title" }));
    expect(screen.getByRole("alert").textContent).toContain(
      "Title cannot be empty",
    );
    expect(onRenameSession).not.toHaveBeenCalled();

    // First API attempt rejects -> error displayed and editor stays open.
    fireEvent.change(editInput, { target: { value: "Updated Codex Title" } });
    fireEvent.click(screen.getByRole("button", { name: "Save title" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "Session is busy",
      );
    });
    expect(screen.getByLabelText("Session title")).toBeTruthy();

    // Second attempt succeeds -> editor closes and focus restores to overflow trigger.
    fireEvent.click(screen.getByRole("button", { name: "Save title" }));
    await waitFor(() => {
      expect(screen.queryByLabelText("Session title")).toBeNull();
    });
    expect(onRenameSession).toHaveBeenLastCalledWith(
      "codex:1",
      "Updated Codex Title",
    );
    expect(document.activeElement).toBe(
      screen.getByRole("button", {
        name: "Session actions for Original Codex Title",
      }),
    );

    // Filtering out an edited session exits edit mode cleanly so clearing the filter does not reopen it.
    openRowMenuFor("Original Codex Title");
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    expect(screen.getByLabelText("Session title")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Filter sessions"), {
      target: { value: "Antigravity" },
    });
    expect(screen.queryByLabelText("Session title")).toBeNull();
    fireEvent.change(screen.getByLabelText("Filter sessions"), {
      target: { value: "" },
    });
    expect(screen.queryByLabelText("Session title")).toBeNull();
  });

  it("restores focus to the row if the overflow trigger becomes hidden during rename", () => {
    const { container } = renderSidebar({ sessions: [makeSession({})] });
    openRowMenuFor("Refactor proxy");
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    // happy-dom does not apply the responsive rules that make focus() a no-op.
    const focus = HTMLButtonElement.prototype.focus;
    vi.spyOn(HTMLButtonElement.prototype, "focus").mockImplementation(function (
      this: HTMLButtonElement,
    ) {
      if (!this.hasAttribute("data-session-actions-trigger")) focus.call(this);
    });
    fireEvent.keyDown(screen.getByLabelText("Session title"), {
      key: "Escape",
    });
    expect(document.activeElement).toBe(
      container.querySelector('[data-session-row="codex:1"]'),
    );
  });

  it("keeps inline rename error visible when a 409 refresh flips capabilities.renameSession to false", async () => {
    const codexSession = makeSession({
      id: "codex:busy-race",
      agentId: "codex",
      title: "Race Session",
    });
    const onRenameSession = vi
      .fn()
      .mockRejectedValueOnce(new Error("Open in another Codex window"));

    const { rerenderWith } = renderSidebar({
      sessions: [codexSession],
      onRenameSession,
    });

    openRowMenuFor("Race Session");
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    fireEvent.change(screen.getByLabelText("Session title"), {
      target: { value: "New Name" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save title" }));

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "Open in another Codex window",
      );
    });

    // Background 409 refresh marks the session busy (`renameSession: false`):
    // error alert must remain visible until the user dismisses it.
    rerenderWith({
      sessions: [
        {
          ...codexSession,
          lockState: "busy",
          capabilities: {
            ...codexSession.capabilities,
            renameSession: false,
          },
        },
      ],
      onRenameSession,
    });
    expect(screen.getByRole("alert").textContent).toContain(
      "Open in another Codex window",
    );
    expect(
      (screen.getByLabelText("Session title") as HTMLInputElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Save title" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Cancel rename" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps editor mounted and shows 409 error when SSE flips renameSession false before PATCH rejects", async () => {
    const codexSession = makeSession({
      id: "codex:sse-first",
      agentId: "codex",
      title: "SSE First Session",
    });
    let rejectPatch!: (err: Error) => void;
    const onRenameSession = vi.fn(
      () =>
        new Promise<UnifiedSession>((_, reject) => {
          rejectPatch = reject;
        }),
    );

    const { rerenderWith } = renderSidebar({
      sessions: [codexSession],
      onRenameSession,
    });

    openRowMenuFor("SSE First Session");
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    fireEvent.change(screen.getByLabelText("Session title"), {
      target: { value: "Concurrent Rename" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save title" }));

    // SSE marks session busy BEFORE PATCH settles.
    rerenderWith({
      sessions: [
        {
          ...codexSession,
          lockState: "busy",
          capabilities: {
            ...codexSession.capabilities,
            renameSession: false,
          },
        },
      ],
      onRenameSession,
    });

    // Editor must still be mounted while saving.
    expect(screen.getByLabelText("Session title")).toBeTruthy();

    // Now PATCH rejects with 409; alert must appear and stay visible with input disabled.
    rejectPatch(new Error("Session is busy"));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "Session is busy",
      );
    });
    expect(
      (screen.getByLabelText("Session title") as HTMLInputElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Save title" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Cancel rename" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("opens row overflow menu via click or fine-pointer contextmenu, reserves pr-10 on non-renameable rows with Delete, and forwards row Fork/Delete", () => {
    const media = window.matchMedia("(pointer: fine)");
    vi.spyOn(media, "matches", "get").mockReturnValue(true);
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => {
      if (query === "(pointer: fine)") return media;
      return {
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      } as unknown as MediaQueryList;
    });

    const agySession = makeSession({
      id: "antigravity:row-1",
      agentId: "antigravity",
      title: "Agy Workspace Task",
      capabilities: makeCapabilities({
        forkSession: true,
        renameSession: false,
        deleteSession: true,
      }),
    });
    const remoteReadOnly = makeSession({
      id: "ep:peer1234:codex:r1",
      agentId: "codex",
      nativeId: "r1",
      endpointId: "peer1234",
      endpointName: "Laptop",
      title: "Remote Task",
      capabilities: makeReadOnlyCapabilities({ deleteSession: true }),
    });
    const onForkSession = vi.fn();
    const onDeleteSession = vi.fn();
    const resolveOwner = (sessionId: string) =>
      sessionId.startsWith("ep:peer1234:")
        ? makeSessionOwner({
            endpointId: "peer1234",
            isRemote: true,
            ownerNodeId: "node-peer",
            ownerName: "Laptop",
            primaryReady: undefined,
            hasApiKey: false,
          })
        : makeSessionOwner({
            ownerNodeId: "node-local",
            primaryReady: undefined,
          });

    const { container } = renderSidebar({
      sessions: [agySession, remoteReadOnly],
      onForkSession,
      onDeleteSession,
      resolveOwner,
    });

    // Antigravity row lacks renameSession but has Fork/Delete -> must reserve md:pr-10.
    const agyRow = container.querySelector(
      '[data-session-row="antigravity:row-1"]',
    );
    expect(agyRow?.className).toContain("md:pr-10");

    // Open menu via right-click on fine-pointer desktop and invoke Fork.
    fireEvent.contextMenu(agyRow!.parentElement!, {
      clientX: 120,
      clientY: 160,
    });
    fireEvent.click(screen.getByRole("menuitem", { name: "Fork" }));
    expect(onForkSession).toHaveBeenCalledWith(agySession);

    // Open menu via trigger button and invoke Delete.
    openRowMenuFor("Agy Workspace Task");
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(onDeleteSession).toHaveBeenCalledWith(agySession);

    // Remote row without Admin API key keeps Delete visible but disabled with explanation.
    openRowMenuFor("Remote Task");
    const remoteDeleteItem = screen.getByRole("menuitem", {
      name: /Delete/,
    }) as HTMLButtonElement;
    expect(remoteDeleteItem.getAttribute("aria-disabled")).toBe("true");
    expect(remoteDeleteItem.textContent).toContain(
      "Add Laptop's Admin API Key in Endpoints",
    );
    fireEvent.click(remoteDeleteItem);
    expect(onDeleteSession).toHaveBeenCalledTimes(1);
  });

  it("hides machine filter strip and badges when no remote endpoints exist, and renders them cleanly when endpoints exist", () => {
    const localSession = makeSession({
      id: "codex:local-1",
      title: "Local Task",
    });
    const remoteClaude = makeSession({
      id: "ep:ep123456:claude:remote-1",
      agentId: "claude",
      nativeId: "remote-1",
      title: "Remote Claude Task",
      endpointId: "ep123456",
      endpointName: "MacBook Pro",
    });

    const { rerenderWith } = renderSidebar({
      sessions: [localSession],
      agents: [makeAgent({ id: "codex" })],
      endpoints: [],
      onOpenEndpointsModal: vi.fn(),
    });
    expect(screen.queryByTestId("endpoint-filter-strip")).toBeNull();
    expect(screen.queryByTestId("session-endpoint-badge")).toBeNull();

    rerenderWith({
      sessions: [localSession, remoteClaude],
      agents: [makeAgent({ id: "codex" })],
      podiumSettings: makeSettings("installed", false),
      endpoints: [
        {
          id: "ep123456",
          name: "MacBook Pro",
          baseUrl: "https://mac.devtunnels.ms",
          enabled: true,
          hasApiKey: true,
          status: "unreachable",
          lastError: "Connection timed out",
          createdAt: "2026-12-11T00:00:00.000Z",
          updatedAt: "2026-12-11T00:00:00.000Z",
        },
      ],
      onOpenEndpointsModal: vi.fn(),
    });

    expect(screen.getByTestId("endpoint-filter-strip")).toBeTruthy();
    expect(screen.getByTestId("compact-machine-switcher")).toBeTruthy();
    expect(screen.queryByTestId("endpoint-degraded-banner")).toBeNull();
    expect(screen.getByTestId("endpoints-online-count").textContent).toBe(
      "0/1",
    );
    expect(screen.getByTestId("session-endpoint-badge").textContent).toBe(
      "MacBook Pro",
    );
    // Remote-only Claude session must NOT enable local Away Mode header toggle.
    expect(screen.queryByRole("switch")).toBeNull();

    // Filtering by endpoint name in search matches remote sessions.
    fireEvent.change(screen.getByLabelText("Filter sessions"), {
      target: { value: "macbook" },
    });
    expect(screen.queryByText("Local Task")).toBeNull();
    expect(screen.getByText("Remote Claude Task")).toBeTruthy();
  });

  it("renders footer Notifications bell button with status dot and opens modal on click", () => {
    const onOpenNotificationsModal = vi.fn();
    renderSidebar({
      notificationBellStatus: "active",
      onOpenNotificationsModal,
    });

    const bellBtn = document.querySelector<HTMLButtonElement>(
      "[data-notifications-trigger]",
    );
    expect(bellBtn).toBeTruthy();
    fireEvent.click(bellBtn!);
    expect(onOpenNotificationsModal).toHaveBeenCalledTimes(1);
  });

  it("keeps degraded Claude hook button visible and renders Away Mode errors inside Podium options on narrow viewports", async () => {
    mockMobileViewport();
    const onOpenRemoteApprovalModal = vi.fn();
    const onToggleAwayMode = vi
      .fn()
      .mockRejectedValue(new Error("Away toggle failed"));
    const { rerenderWith } = renderSidebar({
      agents: [makeAgent({ id: "claude", displayName: "Claude Code" })],
      podiumSettings: makeSettings("port_mismatch", false),
      onOpenRemoteApprovalModal,
      onToggleAwayMode,
    });

    const hookButton = screen.getByRole("button", { name: "Hook" });
    fireEvent.click(hookButton);
    expect(onOpenRemoteApprovalModal).toHaveBeenCalledTimes(1);

    // Switch to installed hook and verify Away Mode error appears inside the dialog.
    rerenderWith({
      agents: [makeAgent({ id: "claude", displayName: "Claude Code" })],
      podiumSettings: makeSettings("installed", false),
      onOpenRemoteApprovalModal,
      onToggleAwayMode,
    });
    const dialog = document.querySelector("dialog") as HTMLDialogElement;
    dialog.showModal = vi.fn(() => dialog.setAttribute("open", ""));
    dialog.close = vi.fn(() => dialog.removeAttribute("open"));

    fireEvent.click(screen.getByRole("button", { name: "Podium options" }));
    const awaySwitch = within(dialog).getByRole("switch", {
      name: /Away Mode/i,
    });
    fireEvent.click(awaySwitch);
    await waitFor(() => {
      expect(within(dialog).getByRole("alert").textContent).toContain(
        "Away toggle failed",
      );
    });
  });

  it("renders runtime-confirmed sidebar activity indicators with strict priority, 9+ cap, zero unknown badges, and excludes idle bg rows from Activity Running", () => {
    const waitingWithBg = makeSession({
      id: "codex:wait",
      title: "Waiting with bg",
      status: "idle",
      pendingInteractions: [
        {
          requestId: "r-wait",
          sessionId: "codex:wait",
          ts: "2026-12-31T10:00:00.000Z",
          kind: "command_approval",
          title: "Allow subagent tool",
          actions: ["accept", "decline"],
          origin: { taskId: "sub-1", label: "Hubble" },
        },
      ],
      activity: {
        backgroundRunning: 1,
        subagentsRunning: 2,
        unknown: 0,
        evidence: "runtime",
      },
    });
    const runningWithBg = makeSession({
      id: "codex:run",
      title: "Running with bg",
      status: "running",
      activity: {
        backgroundRunning: 1,
        subagentsRunning: 2,
        unknown: 0,
        evidence: "runtime",
      },
    });
    const idleWithBg = makeSession({
      id: "codex:idle-bg",
      title: "Idle with many bg",
      status: "idle",
      activity: {
        backgroundRunning: 4,
        subagentsRunning: 7,
        unknown: 0,
        evidence: "runtime",
      },
    });
    const idleWithUnknownOnly = makeSession({
      id: "codex:idle-unk",
      title: "Idle with unknown only",
      status: "idle",
      activity: {
        backgroundRunning: 0,
        subagentsRunning: 0,
        unknown: 3,
        evidence: "transcript",
      },
    });

    renderSidebar({
      sessions: [waitingWithBg, runningWithBg, idleWithBg, idleWithUnknownOnly],
    });

    // 1. Approval / Question always wins over background indicator.
    const waitRow = document.querySelector<HTMLElement>(
      '[data-session-row="codex:wait"]',
    )!;
    expect(waitRow.textContent).toContain("Approval");
    expect(
      within(waitRow).queryByTestId("session-row-background-activity"),
    ).toBeNull();
    expect(
      within(waitRow).queryByTestId("session-row-running-activity"),
    ).toBeNull();

    // 2. Running foreground + active background -> spinner · count + accessible breakdown.
    const runRow = document.querySelector<HTMLElement>(
      '[data-session-row="codex:run"]',
    )!;
    const runIndicator = within(runRow).getByTestId(
      "session-row-running-activity",
    );
    expect(runIndicator.textContent).toContain("·3");
    expect(runIndicator.getAttribute("title")).toBe(
      "Running · 2 subagents running, 1 background command",
    );

    // 3. Idle foreground + runtime-confirmed background -> compact icon + 9+ capped total.
    const idleBgRow = document.querySelector<HTMLElement>(
      '[data-session-row="codex:idle-bg"]',
    )!;
    const bgIndicator = within(idleBgRow).getByTestId(
      "session-row-background-activity",
    );
    expect(bgIndicator.textContent).toContain("9+");
    expect(bgIndicator.getAttribute("title")).toBe(
      "7 subagents running, 4 background commands",
    );

    // 4. Disk-only `unknown` tasks NEVER badge the sidebar.
    const unknownRow = document.querySelector<HTMLElement>(
      '[data-session-row="codex:idle-unk"]',
    )!;
    expect(
      within(unknownRow).queryByTestId("session-row-background-activity"),
    ).toBeNull();
    expect(
      within(unknownRow).queryByTestId("session-row-running-activity"),
    ).toBeNull();

    // 5. Activity view grouping: idle-with-bg does NOT enter Running group; waiting-with-child-approval enters Needs you.
    const runningHeading = screen.getByText("Running");
    const runningSection = runningHeading.closest("section")!;
    expect(runningSection.textContent).toContain("Running with bg");
    expect(runningSection.textContent).not.toContain("Idle with many bg");
  });

  it("hides stale runtime activity badges when the connection is offline or the owning remote host is unreachable", () => {
    const localBg = makeSession({
      id: "codex:local-bg",
      title: "Local with bg",
      status: "idle",
      activity: {
        backgroundRunning: 1,
        subagentsRunning: 1,
        unknown: 0,
        evidence: "runtime",
      },
    });
    const remoteOfflineBg = makeSession({
      id: "ep:peer1:codex:remote-bg",
      title: "Remote offline with bg",
      status: "idle",
      endpointId: "peer1",
      endpointName: "Workstation",
      activity: {
        backgroundRunning: 2,
        subagentsRunning: 0,
        unknown: 0,
        evidence: "runtime",
      },
    });

    // Global reconnecting suppresses all runtime activity badges.
    const { rerenderWith } = renderSidebar({
      sessions: [localBg, remoteOfflineBg],
      connectionState: "reconnecting",
    });
    expect(screen.queryByTestId("session-row-background-activity")).toBeNull();

    // Global connected, local ready, remote host offline -> only local row shows runtime activity.
    rerenderWith({
      sessions: [localBg, remoteOfflineBg],
      connectionState: "connected",
      resolveOwner: (id) =>
        id.startsWith("ep:peer1:")
          ? {
              endpointId: "peer1",
              isRemote: true,
              ownerName: "Workstation",
              ready: false,
              primaryReady: true,
              peerStatus: "unreachable",
              hasApiKey: true,
            }
          : {
              endpointId: "local",
              isRemote: false,
              ownerNodeId: "local-node",
              ownerName: "Local",
              ready: true,
              primaryReady: true,
              hasApiKey: true,
            },
    });
    const localRow = document.querySelector<HTMLElement>(
      '[data-session-row="codex:local-bg"]',
    )!;
    expect(
      within(localRow).getByTestId("session-row-background-activity"),
    ).toBeTruthy();
    const remoteRow = document.querySelector<HTMLElement>(
      '[data-session-row="ep:peer1:codex:remote-bg"]',
    )!;
    expect(
      within(remoteRow).queryByTestId("session-row-background-activity"),
    ).toBeNull();
  });

  it("supports Show subagents toggle with scope hint, desktop indent, mobile flat parent prefix, and excludes subagents from pins/menus/unread/activityGroups", () => {
    const parent = makeSession({
      id: "codex:parent-1",
      nativeId: "parent-1",
      title: "Refactor proxy",
      status: "idle",
    });
    const child = makeSession({
      id: "codex:child-1",
      nativeId: "child-1",
      title: "Hubble",
      source: "subagent",
      controlMode: "discovered",
      status: "running",
      capabilities: makeReadOnlyCapabilities(),
      lineage: {
        parentSessionId: "codex:parent-1",
        relation: "subagent",
        label: "Hubble",
        depth: 1,
      },
    });

    // Subagents are excluded from unread results and pending targets.
    expect(
      pendingTargets([
        {
          ...child,
          pendingInteractions: [
            {
              requestId: "r1",
              sessionId: child.id,
              ts: "2026-12-31T12:00:00Z",
              kind: "command_approval",
              title: "cmd",
              actions: ["accept", "decline"],
            },
          ],
        },
      ]),
    ).toEqual([]);
    const observed = observeResults(
      { active: new Set([child.id]), unread: new Set() },
      [{ ...child, status: "idle" }],
      null,
      () => false,
    );
    expect(observed.unread.size).toBe(0);

    const onToggleShowSubagents = vi.fn();
    const onSelectSubagentSession = vi.fn();

    // 1. Default OFF: child hidden; filter popover shows toggle + scope hint.
    const { rerenderWith } = renderSidebar({
      sessions: [parent, child],
      showSubagents: false,
      onToggleShowSubagents,
      onSelectSubagentSession,
    });
    expect(screen.queryByTestId("subagent-row-codex:child-1")).toBeNull();
    fireEvent.click(screen.getByTitle("Session filters"));
    const toggle = screen.getByTestId("toggle-show-subagents");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(
      screen.getByText("Includes subagents of loaded sessions"),
    ).toBeTruthy();
    fireEvent.click(toggle);
    expect(onToggleShowSubagents).toHaveBeenCalledOnce();

    // 2. Desktop ON: indented child row beneath parent, no Pin/actions menu, clicking calls onSelectSubagentSession.
    rerenderWith({
      sessions: [parent, child],
      showSubagents: true,
      onToggleShowSubagents,
      onSelectSubagentSession,
    });
    const desktopRow = screen.getByTestId("subagent-row-codex:child-1");
    const desktopItem = desktopRow.closest("li")!;
    expect(desktopItem.className).toContain("md:ml-4");
    expect(desktopRow.textContent).toContain("Hubble");
    expect(
      within(desktopItem).queryByRole("button", { name: /Pin|actions/i }),
    ).toBeNull();
    fireEvent.click(desktopRow);
    expect(onSelectSubagentSession).toHaveBeenCalledWith(child);

    // 3. Mobile ON: zero horizontal indent, displays `↳ Parent` prefix on Line 2.
    cleanup();
    mockMobileViewport();
    renderSidebar({
      sessions: [parent, child],
      showSubagents: true,
      onToggleShowSubagents,
      onSelectSubagentSession,
    });
    const mobileRow = screen.getByTestId("subagent-row-codex:child-1");
    const mobileItem = mobileRow.closest("li")!;
    expect(mobileRow.textContent).toContain("↳ Refactor proxy");
    expect(mobileRow.textContent).toContain("Subagent");
    expect(
      within(mobileItem).queryByRole("button", { name: /Pin|actions/i }),
    ).toBeNull();
  });
});
