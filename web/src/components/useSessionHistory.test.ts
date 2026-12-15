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
  const hook = renderHook(
    ({ session, creating }) =>
      useSessionHistory(session, creating, select, newChat, list),
    { initialProps: { session: id, creating: false } },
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
