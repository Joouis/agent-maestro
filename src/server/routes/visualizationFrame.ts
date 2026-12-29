// The SPA forbids inline scripts. Serve a fixed document with its own policy
// instead of weakening that policy for srcdoc or serving a user file as HTML.
const policy = [
  "sandbox allow-scripts",
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "font-src data:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join("; ");

const page = `<!doctype html>
<meta charset="utf-8">
<script>
(() => {
  if (parent === window || window.origin !== "null") return;
  // The constructor alone succeeds even when WebRTC is blocked. Only a local
  // enforcement report confirms that this frame received the empty allowlist.
  function networkBlocked() {
    let observer;
    try {
      observer = new ReportingObserver(() => {}, { types: ["connection-allowlist"] });
      observer.observe();
      new RTCPeerConnection({ iceServers: [] }).close();
      return observer.takeRecords().some(({ body }) =>
        body?.disposition === "enforce" && body.connection === "webrtc" && body.allowlist?.length === 0
      );
    } catch {
      return false;
    } finally {
      observer?.disconnect();
    }
  }
  if (!networkBlocked()) {
    parent.postMessage("podium-visualization-static", location.origin);
    return;
  }
  const channel = new MessageChannel();
  channel.port1.onmessage = ({data}) => {
    channel.port1.onmessage = null;
    if (typeof data.content !== "string") return;
    const scheme = data.theme === "dark" ? "dark" : "light";
    document.open();
    // A fragment needs a body for its first script. A complete document owns its head and body.
    let start = data.content.trimStart();
    while (start.startsWith("<!--")) {
      const end = start.indexOf("-->", 4);
      if (end < 0) break;
      start = start.slice(end + 3).trimStart();
    }
    const prefix = /^<(?:!doctype\\s+html|html|head)\\b/i.test(start) ? "" : \`<!doctype html>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <style>
        :root { color-scheme: \${scheme}; font: 14px/1.5 system-ui, sans-serif }
        body { margin: 12px; overflow-wrap: anywhere }
        * { box-sizing: border-box }
        button, input, select, textarea { font: inherit }
        input, select, textarea { font-size: max(1rem, 16px) }
        button { cursor: pointer }
        .btn { padding: 6px 12px; border: 1px solid GrayText; border-radius: 8px; background: Canvas; color: CanvasText }
        .btn[aria-pressed=true] { background: Highlight; color: HighlightText }
        .viz-controls, .visualize-controls { display: flex; flex-wrap: wrap; gap: 6px }
        .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%) }
      </style>
      <body>\`;
    document.write(prefix + data.content);
    document.close();
    // Later window listeners can still cancel this key during the same dispatch.
    window.addEventListener("keydown", event => {
      if (event.isTrusted && event.key === "Escape" && !event.isComposing &&
          !document.querySelector("dialog[open]")) {
        setTimeout(() => {
          if (!event.defaultPrevented) channel.port1.postMessage("escape");
        }, 0);
      }
    });
  };
  parent.postMessage("podium-visualization-ready", location.origin, [channel.port2]);
})();
</script>`;

export function visualizationFrame(): Response {
  return new Response(page, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": policy,
      "Connection-Allowlist": "()",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-DNS-Prefetch-Control": "off",
    },
  });
}
