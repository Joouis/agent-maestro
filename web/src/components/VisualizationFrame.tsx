import { useEffectEvent, useLayoutEffect, useRef, useState } from "react";

import type { ResolvedTheme } from "../theme";

export function VisualizationFrame({
  content,
  theme,
  onEscape,
  onStatic,
}: {
  content: string;
  theme: ResolvedTheme;
  onEscape: () => void;
  onStatic: () => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const escape = useEffectEvent(onEscape);
  const showStatic = useEffectEvent(onStatic);
  // A theme change must not restart scripts or repeat the one-shot transfer.
  const [initialTheme] = useState(theme);
  const [failed, setFailed] = useState(false);
  useLayoutEffect(() => {
    let port: MessagePort | undefined;
    // The isolated document gives us a private port. Never resend the file on
    // iframe load or post it to a window that may have navigated elsewhere.
    const ready = (event: MessageEvent) => {
      if (
        !frame.current?.contentWindow ||
        event.source !== frame.current.contentWindow ||
        event.origin !== "null"
      )
        return;
      if (event.data === "podium-visualization-static") {
        stopWaiting();
        showStatic();
        return;
      }
      if (event.data !== "podium-visualization-ready" || !event.ports[0])
        return;
      stopWaiting();
      port = event.ports[0];
      port.onmessage = ({ data }) => {
        if (data === "escape" && document.activeElement === frame.current)
          escape();
      };
      port.postMessage({ content, theme: initialTheme });
    };
    const timeout = window.setTimeout(() => {
      stopWaiting();
      setFailed(true);
    }, 10000);
    function stopWaiting() {
      window.clearTimeout(timeout);
      window.removeEventListener("message", ready);
    }
    window.addEventListener("message", ready);
    return () => {
      stopWaiting();
      port?.close();
    };
  }, [content, initialTheme]);
  if (failed)
    return (
      <p role="alert" className="p-5 text-sm">
        Interactive preview could not start. Refresh or open Raw to read the
        source.
      </p>
    );
  return (
    <iframe
      ref={frame}
      title="Interactive visualization"
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      className="block h-full w-full border-0"
      src="/podium/visualization"
    />
  );
}
