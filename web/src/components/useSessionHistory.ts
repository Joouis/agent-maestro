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
) {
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
      if (detail && narrow.matches && !owned) {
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
        return;
      }
      if (sessionId) url.searchParams.set("session", sessionId);
      if (location.href !== url.href || (owned && !detail)) {
        const state = { ...history.state };
        if (!detail) delete state.podiumDetail;
        history.replaceState(state, "", url.href);
      }
    };
    sync();
    narrow.addEventListener("change", sync);
    return () => narrow.removeEventListener("change", sync);
  }, [sessionId, creating]);

  useLayoutEffect(() => {
    const restore = () => {
      const id = readSelectedSessionFromUrl();
      if (id) select(id);
      else if (window.history.state?.podiumDetail === true) newChat();
      else showList();
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [select, newChat, showList]);

  return () => {
    if (window.history.state?.podiumDetail === true) window.history.back();
    else showList();
  };
}
