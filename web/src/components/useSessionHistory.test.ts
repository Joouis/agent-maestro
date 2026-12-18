import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import {
  readSelectedSessionFromUrl,
  useSessionHistory,
} from "./useSessionHistory";

const initial = location.href;
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  history.replaceState(null, "", initial);
});
function setup(mobile: boolean, id: string | null) {
  const media = Object.assign(new EventTarget(), { matches: mobile });
  vi.stubGlobal("matchMedia", () => media);
  history.replaceState(
    { existing: 1 },
    "",
    "/podium?source=link" +
      (id ? "&session=" + encodeURIComponent(id) : "") +
      "#test",
  );
  const select = vi.fn(),
    newChat = vi.fn(),
    list = vi.fn();
  const push = vi.spyOn(history, "pushState");
  const back = vi.spyOn(history, "back").mockImplementation(() => {});
  const initialProps: {
    session: string | null;
    creating: boolean;
    depth?: number;
    pop?: () => void;
  } = { session: id, creating: false };
  const hook = renderHook(
    ({ session, creating, depth = 0, pop }) =>
      useSessionHistory(
        session,
        creating,
        select,
        newChat,
        list,
        pop ? { depth, covering: depth > 0, pop } : undefined,
      ),
    { initialProps },
  );
  return { select, newChat, list, push, back, media, ...hook };
}
it("keeps one list entry for a cold link, switches, reload and browser forward", () => {
  const first = "codex:one",
    second = "ep:peer1234:codex:two";
  const h = setup(true, first);
  expect(h.push).toHaveBeenCalledTimes(1);
  expect(history.state.existing).toBe(1);
  h.rerender({ session: second, creating: false });
  expect(readSelectedSessionFromUrl()).toBe(second);
  expect(h.push).toHaveBeenCalledTimes(1);
  expect(location.hash).toBe("#test");
  const state = history.state,
    url = location.href;
  h.result.current();
  expect(h.back).toHaveBeenCalledOnce();
  act(() => {
    history.replaceState({}, "", "/podium?source=link#test");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  expect(h.list).toHaveBeenCalledOnce();
  h.rerender({ session: null, creating: false });
  h.result.current();
  expect(h.back).toHaveBeenCalledOnce();
  act(() => {
    history.replaceState(state, "", url);
    window.dispatchEvent(new PopStateEvent("popstate", { state }));
  });
  expect(h.select).toHaveBeenCalledWith(second);
  h.unmount();
  renderHook(() =>
    useSessionHistory(second, false, h.select, h.newChat, h.list),
  );
  expect(h.push).toHaveBeenCalledOnce();
});
it("reuses the mobile New Chat entry when the session is created", () => {
  const h = setup(true, null);
  expect(h.push).not.toHaveBeenCalled();
  h.rerender({ session: null, creating: true });
  h.rerender({ session: "codex:two", creating: false });
  expect(h.push).toHaveBeenCalledOnce();
  expect(readSelectedSessionFromUrl()).toBe("codex:two");
});
it("keeps desktop selection flat and adds a back destination on narrowing", () => {
  const h = setup(false, null);
  h.rerender({ session: "codex:one", creating: false });
  expect(h.push).not.toHaveBeenCalled();
  act(() => {
    h.media.matches = true;
    h.media.dispatchEvent(new Event("change"));
  });
  expect(h.push).toHaveBeenCalledOnce();
});

it("supports browser Back in a full-screen preview on a narrow fine-pointer desktop", () => {
  const session = "codex:one";
  const h = setup(false, session);
  const pop = vi.fn();
  const state = history.state;
  h.rerender({ session, creating: false, depth: 1, pop });
  expect(history.state).toEqual({ ...state, podiumPreview: true });
  act(() => {
    history.replaceState(state, "", location.href);
    window.dispatchEvent(new PopStateEvent("popstate", { state }));
  });
  expect(pop).toHaveBeenCalledOnce();
  h.rerender({ session, creating: false, depth: 0, pop });
  act(() => {
    window.dispatchEvent(new PopStateEvent("popstate", { state }));
  });
  expect(h.select).not.toHaveBeenCalled();
});

it("leaves the preview entry intact when a narrow desktop crosses the list breakpoint", () => {
  const session = "codex:one";
  const h = setup(false, session);
  const pop = vi.fn();
  const detail = history.state;
  h.rerender({ session, creating: false, depth: 2, pop });
  act(() => {
    h.media.matches = true;
    h.media.dispatchEvent(new Event("change"));
  });
  expect(h.push).toHaveBeenCalledOnce();
  expect(history.state).toEqual({ ...detail, podiumPreview: true });
  act(() => {
    history.replaceState(detail, "", location.href);
    window.dispatchEvent(new PopStateEvent("popstate", { state: detail }));
  });
  expect(pop).toHaveBeenCalledOnce();
  h.rerender({ session, creating: false, depth: 1, pop });
  expect(history.state).toEqual({
    ...detail,
    podiumDetail: true,
    podiumPreview: true,
  });
  expect(h.list).not.toHaveBeenCalled();
});

it("returns from nested previews before leaving the conversation without putting paths in history", () => {
  const id = "codex:one";
  const h = setup(true, id);
  const pop = vi.fn();
  const sessionState = history.state;
  for (const depth of [2, 1]) {
    h.rerender({ session: id, creating: false, depth, pop });
    expect(history.state).toEqual({ ...sessionState, podiumPreview: true });
    expect(readSelectedSessionFromUrl()).toBe(id);
    act(() => {
      history.replaceState(sessionState, "", location.href);
      window.dispatchEvent(
        new PopStateEvent("popstate", { state: sessionState }),
      );
    });
    expect(pop).toHaveBeenCalledTimes(3 - depth);
    expect(h.select).not.toHaveBeenCalled();
    expect(h.list).not.toHaveBeenCalled();
  }
  h.rerender({ session: id, creating: false, depth: 0, pop });
  act(() => {
    history.replaceState({}, "", "/podium");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  expect(h.list).toHaveBeenCalledOnce();
});
