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
  const go = vi.spyOn(history, "go").mockImplementation(() => {});
  const initialProps: {
    session: string | null;
    creating: boolean;
    depth?: number;
    pop?: () => void;
    childDepth?: number;
    popChild?: () => void;
  } = { session: id, creating: false };
  const hook = renderHook(
    ({ session, creating, depth = 0, pop, childDepth = 0, popChild }) =>
      useSessionHistory(
        session,
        creating,
        select,
        newChat,
        list,
        pop ? { depth, covering: depth > 0, pop } : undefined,
        popChild ? { depth: childDepth, pop: popChild } : undefined,
      ),
    { initialProps },
  );
  return { select, newChat, list, push, back, go, media, ...hook };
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

it("unwinds nested Back strictly in order: preview -> depth 2 child -> depth 1 child -> parent -> list", () => {
  const id = "codex:one";
  const h = setup(true, id);
  const popPreview = vi.fn();
  const popChild = vi.fn();
  const parentState = history.state;

  // Open depth 1 child, then depth 2 child, then preview on top of child.
  h.rerender({
    session: id,
    creating: false,
    depth: 0,
    pop: popPreview,
    childDepth: 1,
    popChild,
  });
  expect(history.state).toEqual({ ...parentState, podiumChild: true });
  const childState = history.state;

  h.rerender({
    session: id,
    creating: false,
    depth: 0,
    pop: popPreview,
    childDepth: 2,
    popChild,
  });
  expect(history.state).toEqual({ ...parentState, podiumChild: true });

  h.rerender({
    session: id,
    creating: false,
    depth: 1,
    pop: popPreview,
    childDepth: 2,
    popChild,
  });
  expect(history.state).toEqual({ ...childState, podiumPreview: true });

  // 1st Back: pops preview ONLY, leaves child stack intact.
  act(() => {
    history.replaceState(childState, "", location.href);
    window.dispatchEvent(new PopStateEvent("popstate", { state: childState }));
  });
  expect(popPreview).toHaveBeenCalledTimes(1);
  expect(popChild).not.toHaveBeenCalled();
  expect(h.list).not.toHaveBeenCalled();

  h.rerender({
    session: id,
    creating: false,
    depth: 0,
    pop: popPreview,
    childDepth: 2,
    popChild,
  });

  // 2nd Back: pops depth-2 child to depth-1 and re-pushes `podiumChild` sentinel.
  act(() => {
    history.replaceState(parentState, "", location.href);
    window.dispatchEvent(new PopStateEvent("popstate", { state: parentState }));
  });
  expect(popChild).toHaveBeenCalledTimes(1);
  expect(h.list).not.toHaveBeenCalled();

  h.rerender({
    session: id,
    creating: false,
    depth: 0,
    pop: popPreview,
    childDepth: 1,
    popChild,
  });
  expect(history.state).toEqual({ ...parentState, podiumChild: true });

  // 3rd Back: pops depth-1 child back to parent conversation.
  act(() => {
    history.replaceState(parentState, "", location.href);
    window.dispatchEvent(new PopStateEvent("popstate", { state: parentState }));
  });
  expect(popChild).toHaveBeenCalledTimes(2);
  expect(h.list).not.toHaveBeenCalled();

  h.rerender({
    session: id,
    creating: false,
    depth: 0,
    pop: popPreview,
    childDepth: 0,
    popChild,
  });

  // 4th Back: leaves parent conversation to session list.
  act(() => {
    history.replaceState({}, "", "/podium");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  expect(h.list).toHaveBeenCalledOnce();
});

it("keeps child view open when closing a covering preview programmatically (popstate lands on podiumChild) and unwinds child entry when switching sessions on mobile", () => {
  const first = "codex:one";
  const second = "codex:two";
  const h = setup(true, first);
  const popPreview = vi.fn();
  const popChild = vi.fn();
  const parentState = history.state;
  const parentUrl = location.href;

  // Open child, then covering preview over child.
  h.rerender({
    session: first,
    creating: false,
    depth: 0,
    pop: popPreview,
    childDepth: 1,
    popChild,
  });
  const childState = history.state;
  h.rerender({
    session: first,
    creating: false,
    depth: 1,
    pop: popPreview,
    childDepth: 1,
    popChild,
  });
  expect(history.state).toEqual({ ...childState, podiumPreview: true });

  // Preview close button clears preview depth synchronously before `history.back()`
  // delivers `popstate` landing back on `podiumChild: true`. Must NOT pop child!
  h.rerender({
    session: first,
    creating: false,
    depth: 0,
    pop: popPreview,
    childDepth: 1,
    popChild,
  });
  act(() => {
    history.replaceState(childState, "", parentUrl);
    window.dispatchEvent(new PopStateEvent("popstate", { state: childState }));
  });
  expect(popChild).not.toHaveBeenCalled();

  // Switching directly to another session from a child view on mobile unwinds
  // the `podiumChild` sentinel via `history.go(-1)` and updates the exposed
  // `podiumDetail` entry to `second` without bouncing back to `first`.
  const goCountBefore = h.go.mock.calls.length;
  h.rerender({
    session: second,
    creating: false,
    depth: 0,
    pop: popPreview,
    childDepth: 0,
    popChild,
  });
  expect(h.go.mock.calls.length).toBe(goCountBefore + 1);
  expect(h.go).toHaveBeenLastCalledWith(-1);
  act(() => {
    history.replaceState(parentState, "", parentUrl);
    window.dispatchEvent(new PopStateEvent("popstate", { state: parentState }));
  });
  expect(h.select).not.toHaveBeenCalled();
  expect(readSelectedSessionFromUrl()).toBe(second);
  expect(history.state.podiumChild).toBeUndefined();
  expect(history.state.podiumDetail).toBe(true);
});

it("unwinds child sentinel across direct cross-parent child-to-child switches and when parent disappears on mobile (P3-R2-02)", () => {
  const parentA = "codex:parentA";
  const parentB = "codex:parentB";
  const h = setup(true, parentA);
  const popPreview = vi.fn();
  const popChild = vi.fn();
  const parentAState = history.state;
  const parentAUrl = location.href;

  // Open Child A under Parent A.
  h.rerender({
    session: parentA,
    creating: false,
    depth: 0,
    pop: popPreview,
    childDepth: 1,
    popChild,
  });
  expect(history.state).toEqual({ ...parentAState, podiumChild: true });

  // Switch directly to Child B under Parent B (childDepth stays 1).
  const goBeforeSwitch = h.go.mock.calls.length;
  h.rerender({
    session: parentB,
    creating: false,
    depth: 0,
    pop: popPreview,
    childDepth: 1,
    popChild,
  });
  expect(h.go.mock.calls.length).toBe(goBeforeSwitch + 1);
  expect(h.go).toHaveBeenLastCalledWith(-1);
  // Popstate exposes parentA's detail entry -> hook rewrites it to parentB and pushes fresh podiumChild.
  act(() => {
    history.replaceState(parentAState, "", parentAUrl);
    window.dispatchEvent(
      new PopStateEvent("popstate", { state: parentAState }),
    );
  });
  expect(h.select).not.toHaveBeenCalled();
  expect(readSelectedSessionFromUrl()).toBe(parentB);
  expect(history.state.podiumDetail).toBe(true);
  expect(history.state.podiumChild).toBe(true);
  expect(popChild).not.toHaveBeenCalled();

  // Parent B disappears while viewing Child B -> unwinds podiumChild and strips podiumDetail back to list URL.
  const goBeforeDelete = h.go.mock.calls.length;
  h.rerender({
    session: null,
    creating: false,
    depth: 0,
    pop: popPreview,
    childDepth: 0,
    popChild,
  });
  expect(h.go.mock.calls.length).toBe(goBeforeDelete + 1);
  expect(h.go).toHaveBeenLastCalledWith(-1);
  const exposedParentBState = { podiumDetail: true };
  act(() => {
    history.replaceState(
      exposedParentBState,
      "",
      `/podium?session=${encodeURIComponent(parentB)}`,
    );
    window.dispatchEvent(
      new PopStateEvent("popstate", { state: exposedParentBState }),
    );
  });
  expect(readSelectedSessionFromUrl()).toBeNull();
  expect(history.state.podiumChild).toBeUndefined();
  expect(history.state.podiumDetail).toBeUndefined();
  expect(h.select).not.toHaveBeenCalled();
});

it("issues only a single history.back() when starting New Chat from a child view clears childDepth on the next render before popstate (P3-R3-04)", () => {
  const parent = "codex:parentA";
  const h = setup(true, parent);
  const popPreview = vi.fn();
  const popChild = vi.fn();
  const parentState = history.state;
  const parentUrl = location.href;

  // Open child under parent -> pushes `podiumChild: true`.
  h.rerender({
    session: parent,
    creating: false,
    depth: 0,
    pop: popPreview,
    childDepth: 1,
    popChild,
  });
  expect(history.state).toEqual({ ...parentState, podiumChild: true });

  const goBeforeNewChat = h.go.mock.calls.length;
  // Render 1: New Chat clears sessionId while childDepth is still 1 before the layout effect clears childStack.
  h.rerender({
    session: null,
    creating: true,
    depth: 0,
    pop: popPreview,
    childDepth: 1,
    popChild,
  });
  expect(h.go.mock.calls.length).toBe(goBeforeNewChat + 1);
  expect(h.go).toHaveBeenLastCalledWith(-1);

  // Render 2 (before async popstate arrives): childDepth drops to 0. Must NOT call history.go() a second time!
  h.rerender({
    session: null,
    creating: true,
    depth: 0,
    pop: popPreview,
    childDepth: 0,
    popChild,
  });
  expect(h.go.mock.calls.length).toBe(goBeforeNewChat + 1);

  // Now async popstate lands on parentState -> hook rewrites exposed entry to /podium keeping podiumDetail for New Chat.
  act(() => {
    history.replaceState(parentState, "", parentUrl);
    window.dispatchEvent(new PopStateEvent("popstate", { state: parentState }));
  });
  expect(readSelectedSessionFromUrl()).toBeNull();
  expect(history.state.podiumDetail).toBe(true);
  expect(history.state.podiumChild).toBeUndefined();
  expect(h.list).not.toHaveBeenCalled();
});

it("unwinds both preview and child history entries with history.go(-2) when leaving a covering preview over a child transcript", () => {
  const parentA = "codex:parentA";
  const parentB = "codex:parentB";
  const h = setup(true, parentA);
  const popPreview = vi.fn();
  const popChild = vi.fn();
  const parentAState = history.state;
  const parentAUrl = location.href;

  // Open Child A, then open covering ResourcePreview on top of Child A.
  h.rerender({
    session: parentA,
    creating: false,
    depth: 0,
    pop: popPreview,
    childDepth: 1,
    popChild,
  });
  h.rerender({
    session: parentA,
    creating: false,
    depth: 1,
    pop: popPreview,
    childDepth: 1,
    popChild,
  });
  expect(history.state.podiumDetail).toBe(true);
  expect(history.state.podiumChild).toBe(true);
  expect(history.state.podiumPreview).toBe(true);

  // Switching directly to Parent B while both preview and child sentinels are stacked
  // must unwind two entries (`history.go(-2)`) so Parent A's detail entry is rewritten
  // directly rather than leaving Parent A underneath.
  const goBefore = h.go.mock.calls.length;
  h.rerender({
    session: parentB,
    creating: false,
    depth: 0,
    pop: popPreview,
    childDepth: 0,
    popChild,
  });
  expect(h.go.mock.calls.length).toBe(goBefore + 1);
  expect(h.go).toHaveBeenLastCalledWith(-2);

  // Popstate exposes parentA's detail entry -> hook rewrites it to parentB cleanly.
  act(() => {
    history.replaceState(parentAState, "", parentAUrl);
    window.dispatchEvent(
      new PopStateEvent("popstate", { state: parentAState }),
    );
  });
  expect(readSelectedSessionFromUrl()).toBe(parentB);
  expect(history.state.podiumDetail).toBe(true);
  expect(history.state.podiumChild).toBeUndefined();
  expect(history.state.podiumPreview).toBeUndefined();
  expect(h.select).not.toHaveBeenCalled();
});
