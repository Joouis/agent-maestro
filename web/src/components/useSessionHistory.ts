import { useLayoutEffect, useRef } from "react";

import { isSafePodiumSessionId } from "../utils/notifications";

export function readSelectedSessionFromUrl(): string | null {
  const id = new URLSearchParams(window.location.search).get("session");
  return isSafePodiumSessionId(id) ? id : null;
}

// A phone can rotate into the two-pane layout and still use the system Back gesture.
// Never store messages, credentials or drafts in browser history.
export function useSessionHistory(
  sessionId: string | null,
  creating: boolean,
  select: (id: string) => void,
  newChat: () => void,
  showList: () => void,
  preview?: { depth: number; covering: boolean; pop: () => void },
  childStack?: { depth: number; pop: () => void },
) {
  const { depth: previewDepth = 0, covering, pop: popPreview } = preview ?? {};
  const { depth: childDepth = 0, pop: popChild } = childStack ?? {};
  const unwindChildTarget = useRef<{
    sessionId: string | null;
    creating: boolean;
    childDepth: number;
  } | null>(null);
  useLayoutEffect(() => {
    const narrow = window.matchMedia(
      "(width < 48rem), (pointer: coarse) and (width < 64rem)",
    );
    const sync = () => {
      const { history, location } = window;
      const url = new URL(location.href);
      const detail = !!sessionId || creating;
      const owned = history.state?.podiumDetail === true;
      url.searchParams.delete("session");
      // On resize, wait for Back to expose the conversation before inserting its list entry.
      if (
        detail &&
        narrow.matches &&
        !owned &&
        !history.state?.podiumPreview &&
        !history.state?.podiumChild
      ) {
        // A cold notification link can open directly on a session. Seed the
        // list first. Reloads and switches between sessions reuse this entry.
        if (location.href !== url.href)
          history.replaceState(history.state, "", url.href);
        if (sessionId) url.searchParams.set("session", sessionId);
        history.pushState(
          { ...history.state, podiumDetail: true },
          "",
          url.href,
        );
      }
      if (sessionId) url.searchParams.set("session", sessionId);
      // When leaving a child view (`podiumChild: true`) for a different session
      // (including direct child-to-child switches across parents where
      // `childDepth > 0`) or when the parent disappears (`!detail`), unwind the
      // previous `podiumChild` sentinel via `history.back()` instead of leaving
      // the old parent's `podiumDetail` entry stranded underneath. `restore`
      // absorbs the resulting `popstate`, updates the exposed entry to the
      // current target, and re-pushes `podiumChild` if `childDepth > 0`.
      // Because `history.back()` is asynchronous, subsequent renders before
      // `popstate` (for example `childDepth` clearing in a follow-up effect)
      // update the pending target without issuing a second `history.back()`.
      if (
        history.state?.podiumChild === true &&
        ((detail && location.href !== url.href) || !detail)
      ) {
        const alreadyUnwinding = unwindChildTarget.current !== null;
        unwindChildTarget.current = { sessionId, creating, childDepth };
        if (!alreadyUnwinding) {
          history.go(history.state?.podiumPreview === true ? -2 : -1);
        }
        return;
      }
      if (location.href !== url.href || (owned && !detail)) {
        const state = { ...history.state };
        delete state.podiumPreview;
        delete state.podiumChild;
        if (!detail) delete state.podiumDetail;
        history.replaceState(state, "", url.href);
      }
      // Keep a single anonymous child-transcript entry while viewing any nested
      // subagent transcript, below any covering preview sentinel so Back always
      // unwinds ResourcePreview -> childStack -> parent -> list.
      if (
        sessionId &&
        childDepth > 0 &&
        !history.state?.podiumChild &&
        !history.state?.podiumPreview
      ) {
        history.pushState(
          { ...history.state, podiumChild: true },
          "",
          url.href,
        );
      }
      // Keep a single anonymous preview entry, even across nested documents.
      if (
        sessionId &&
        covering &&
        previewDepth &&
        !history.state?.podiumPreview
      ) {
        history.pushState(
          { ...history.state, podiumPreview: true },
          "",
          url.href,
        );
      }
    };
    sync();
    narrow.addEventListener("change", sync);
    return () => narrow.removeEventListener("change", sync);
  }, [sessionId, creating, previewDepth, covering, childDepth]);

  useLayoutEffect(() => {
    const restore = () => {
      if (unwindChildTarget.current) {
        const target = unwindChildTarget.current;
        unwindChildTarget.current = null;
        if (target.sessionId === sessionId && target.creating === creating) {
          const url = new URL(window.location.href);
          url.searchParams.delete("session");
          if (sessionId) url.searchParams.set("session", sessionId);
          const detail = !!sessionId || creating;
          const state = { ...window.history.state };
          delete state.podiumPreview;
          delete state.podiumChild;
          if (!detail) delete state.podiumDetail;
          window.history.replaceState(state, "", url.href);
          if (sessionId && childDepth > 0) {
            window.history.pushState(
              { ...state, podiumChild: true },
              "",
              url.href,
            );
          }
          return;
        }
      }
      const id = readSelectedSessionFromUrl();
      if (previewDepth && popPreview && id === sessionId) {
        popPreview();
        return;
      }
      // Closing a covering ResourcePreview via its close button clears `previewDepth`
      // synchronously before `history.back()` emits `popstate` back onto the
      // `podiumChild` sentinel. Only pop the child stack when history has actually
      // left the `podiumChild` (and `podiumPreview`) sentinel.
      if (
        childDepth &&
        popChild &&
        id === sessionId &&
        !window.history.state?.podiumChild &&
        !window.history.state?.podiumPreview
      ) {
        popChild();
        return;
      }
      if (id && id === sessionId) return;
      if (id) select(id);
      else if (window.history.state?.podiumDetail === true) newChat();
      else showList();
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [
    select,
    newChat,
    showList,
    previewDepth,
    popPreview,
    childDepth,
    popChild,
    sessionId,
    creating,
  ]);

  return () => {
    if (window.history.state?.podiumDetail === true) window.history.back();
    else showList();
  };
}
