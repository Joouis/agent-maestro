import { useLayoutEffect } from "react";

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
) {
  const { depth: previewDepth = 0, covering, pop: popPreview } = preview ?? {};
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
      if (detail && narrow.matches && !owned && !history.state?.podiumPreview) {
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
      if (location.href !== url.href || (owned && !detail)) {
        const state = { ...history.state };
        delete state.podiumPreview;
        if (!detail) delete state.podiumDetail;
        history.replaceState(state, "", url.href);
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
  }, [sessionId, creating, previewDepth, covering]);

  useLayoutEffect(() => {
    const restore = () => {
      const id = readSelectedSessionFromUrl();
      if (previewDepth && popPreview && id === sessionId) {
        popPreview();
        return;
      }
      if (id && id === sessionId) return;
      if (id) select(id);
      else if (window.history.state?.podiumDetail === true) newChat();
      else showList();
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [select, newChat, showList, previewDepth, popPreview, sessionId]);

  return () => {
    if (window.history.state?.podiumDetail === true) window.history.back();
    else showList();
  };
}
