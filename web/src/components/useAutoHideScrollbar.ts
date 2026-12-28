import { useCallback, useLayoutEffect, useRef } from "react";

const SCROLLBAR_HIDE_DELAY_MS = 600;

export function useAutoHideScrollbar(
  resetKey?: string,
): (view: HTMLElement) => void {
  const timer = useRef<number | undefined>(undefined);
  useLayoutEffect(() => () => window.clearTimeout(timer.current), [resetKey]);

  return useCallback((view: HTMLElement) => {
    view.toggleAttribute("data-scrolling", true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      view.removeAttribute("data-scrolling");
    }, SCROLLBAR_HIDE_DELAY_MS);
  }, []);
}
