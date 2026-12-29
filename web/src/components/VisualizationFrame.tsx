import { useLayoutEffect, useRef, useState } from "react";

import type { ResolvedTheme } from "../theme";

export function VisualizationFrame({
  content,
  theme,
}: {
  content: string;
  theme: ResolvedTheme;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  // A theme change must not restart scripts or repeat the one-shot transfer.
  const [initialTheme] = useState(theme);
  const [failed, setFailed] = useState(false);
  useLayoutEffect(() => {
    // The isolated document gives us a private port. Never resend the file on
    // iframe load or post it to a window that may have navigated elsewhere.
    const ready = (event: MessageEvent) => {
      if (
        !frame.current?.contentWindow ||
        event.source !== frame.current.contentWindow ||
        event.origin !== "null" ||
        event.data !== "podium-visualization-ready" ||
        !event.ports[0]
      )
        return;
      cleanup();
      const port = event.ports[0];
      port.postMessage({ content, theme: initialTheme });
      port.close();
    };
    const timeout = window.setTimeout(() => {
      cleanup();
      setFailed(true);
    }, 10000);
    function cleanup() {
      window.clearTimeout(timeout);
      window.removeEventListener("message", ready);
    }
    window.addEventListener("message", ready);
    return cleanup;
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
