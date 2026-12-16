import { renderSVG } from "uqr";

import type { ApiKeyState } from "../server/middleware/authMiddleware";

export const guideCommands = {
  open: "agent-maestro.openPodiumOnPhone",
  qr: "agent-maestro.showPodiumQr",
  forward: "agent-maestro.forwardPodiumPort",
  admin: "agent-maestro.setAdminApiKey",
  start: "agent-maestro.startProxyServer",
};

/** Only the forwarded origin may become a scannable URL. Never carry user input into the query or fragment. */
export function podiumAddress(
  input: unknown,
  port: number,
): string | undefined {
  if (typeof input !== "string") {
    return;
  }
  const match =
    /^https:\/\/([a-z0-9-]+-([0-9]+)\.(?:[a-z0-9-]+\.)*devtunnels\.ms)\/?$/i.exec(
      input.trim(),
    );
  if (!match || match[2] !== String(port) || match[1].length > 253) {
    return;
  }
  return `https://${match[1].toLowerCase()}/podium`;
}

function action(command: string, title: string, primary = false): string {
  return `<a class="${primary ? "primary" : "link"}" href="command:${command}">${title}</a>`;
}

export function phoneGuideHtml(
  port: number,
  running: boolean,
  admin: ApiKeyState["status"],
  address?: string,
): string {
  const ready = running && admin === "set";
  const url = ready ? address : undefined;
  const step = !ready ? 1 : url ? 3 : 2;
  const check = action(guideCommands.open, "Check again");
  const paste = action(guideCommands.qr, "Paste address");
  const setup = !running
    ? `This window is not serving port ${port}. If another window owns it, open the guide there.<div class="actions">${action(guideCommands.start, "Start server", true)}${check}</div>`
    : admin === "locked"
      ? `Unlock VS Code secret storage to check your Admin API Key.<div class="actions">${check}</div>`
      : admin === "unset"
        ? `Set an Admin API Key and save it for your phone.<div class="actions">${action(guideCommands.admin, "Set Admin API Key", true)}${check}</div>`
        : "Admin API Key set in VS Code.";

  function item(number: number, heading: string, body: string): string {
    const done = step > number;
    return `<li class="${done ? "done" : ""}" ${step === number ? 'aria-current="step"' : ""}>
      <span class="step">${done ? '<span class="sr">Complete</span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4 10-10"/></svg>' : number}</span>
      <div><h2>${heading}</h2>${number <= step ? body : ""}</div></li>`;
  }

  const qr = url
    ? Buffer.from(renderSVG(url, { border: 4, ecc: "M" })).toString("base64")
    : undefined;
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Podium on Your Phone</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:var(--vscode-editor-background);color:var(--vscode-foreground);font:var(--vscode-font-size)/1.55 var(--vscode-font-family)}
main{width:min(730px,100% - 48px);margin:clamp(28px,8vh,90px) auto}
h1,h2{font-weight:600;color:var(--vscode-foreground)}
h1{margin:10px 0 6px;font-size:clamp(24px,4vw,32px);letter-spacing:-.03em;line-height:1.25}
h2{margin:0 0 3px;font-size:1.12em;line-height:27px}
p{margin:0}.brand,small{color:var(--vscode-descriptionForeground)}.brand{font-weight:600;letter-spacing:.04em}
section{display:flex;align-items:center;gap:24px;padding:26px;margin:24px 0 14px;border:1px solid var(--vscode-widget-border,var(--vscode-panel-border));border-radius:14px}
ol{list-style:none;margin:0;padding:0;flex:1;min-width:0}
li{display:flex;align-items:flex-start;position:relative;gap:13px;color:var(--vscode-descriptionForeground)}
li+li{margin-top:25px}li:not(:last-child)::before{content:'';position:absolute;top:33px;bottom:-19px;left:13px;border-left:1px solid var(--vscode-panel-border)}
.step{width:27px;height:27px;border-radius:50%;display:grid;place-items:center;flex:none;background:var(--vscode-badge-background);color:var(--vscode-badge-foreground);font-weight:600}
[aria-current] .step,.actions a.primary,.actions a.primary:visited{background:var(--vscode-button-background);color:var(--vscode-button-foreground)}
.done .step{color:var(--vscode-testing-iconPassed);background:color-mix(in srgb,currentColor 14%,transparent)}
.actions{display:flex;align-items:center;gap:14px;flex-wrap:wrap;margin-top:12px}
.primary{padding:6px 12px;border-radius:5px;text-decoration:none}.actions a.primary:hover{background:var(--vscode-button-hoverBackground);color:var(--vscode-button-foreground)}
a:focus-visible{outline:2px solid var(--vscode-focusBorder);outline-offset:3px}
aside{display:grid;justify-items:center;text-align:center;gap:10px;width:min(225px,100%);color:var(--vscode-descriptionForeground)}
img{display:block;background:white;border-radius:12px;padding:4px;width:min(204px,100%);height:auto}
code{font:12px/1.45 var(--vscode-editor-font-family);word-break:break-all;user-select:all}
svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
aside svg{width:42px;height:42px;stroke-width:1.4}.sr{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}
@media(max-width:660px){main{width:calc(100% - 28px)}section{flex-direction:column;align-items:stretch;padding:18px}aside{align-self:center}aside.empty{display:none}}
</style></head>
<body><main>
<div class="brand">Agent Maestro</div>
<h1>Open Podium on your phone</h1>
<p>Follow sessions and reply while VS Code stays open.</p>
<section aria-label="Phone setup"><ol>
${item(1, "Protect Podium", setup)}
${item(
  2,
  `Forward port ${port}`,
  url
    ? `Check that visibility is <strong>Private</strong> and protocol is <strong>HTTP</strong>. ${paste} if the address changes.`
    : `Enter ${port} in VS Code. Keep visibility <strong>Private</strong> and protocol <strong>HTTP</strong>. If this port is already forwarded, reuse it. Click the phone icon on its row in Ports or paste its forwarded address.<div class="actions">${action(guideCommands.forward, "Forward a Port", true)}${paste}</div>`,
)}
${item(3, "Scan and sign in", "Check the address matches your Ports row. Scan with your phone camera, sign in with the same GitHub account as VS Code, then enter your Admin API Key.")}
</ol>
${
  qr
    ? `<aside><img alt="Scan to open Podium" src="data:image/svg+xml;base64,${qr}"><code>${url}</code><small>Only the address is in the QR code.</small></aside>`
    : `<aside class="empty"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="2" width="12" height="20" rx="2.5"/><path d="M11 18h2"/></svg>Your QR code will appear here after setup.</aside>`
}
</section>
<small>To disconnect this tunnel, go to Ports and select Stop Forwarding for port ${port}.</small>
</main></body></html>`;
}
