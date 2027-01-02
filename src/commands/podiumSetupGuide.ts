import { renderSVG } from "uqr";

import type { ApiKeyState } from "../server/middleware/authMiddleware";

export const ADDRESS_LOOKUP_TIMEOUT_MS = 10_000;

export const guideCommands = {
  open: "agent-maestro.openPodiumOnPhone",
  qr: "agent-maestro.showPodiumQr",
  copy: "agent-maestro.copyPodiumAddress",
  copyLink: "agent-maestro.copyPodiumLink",
  forward: "agent-maestro.forwardPodiumPort",
  manual: "agent-maestro.useForwardedPort",
  back: "agent-maestro.backToPortForwarding",
  admin: "agent-maestro.setAdminApiKey",
  start: "agent-maestro.startProxyServer",
  authorizePrivateTunnel: "agent-maestro.authorizePrivateDevTunnel",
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

function action(
  command: string,
  label: string,
  style: "primary" | "link" = "link",
  describedBy?: string,
): string {
  const description = describedBy ? ` aria-describedby="${describedBy}"` : "";
  return `<a class="${style}" href="command:${command}"${description}>${label}</a>`;
}

const mark = `<svg viewBox="0 0 56 56" aria-hidden="true">
  <path stroke="none" fill="#fbbf24" d="M22 4Q23 9 28 10Q23 11 22 16Q21 11 16 10Q21 9 22 4M41 10Q42 16 48 17Q42 18 41 24Q40 18 34 17Q40 16 41 10M9 17Q10 23 16 24Q10 25 9 31Q8 25 2 24Q8 23 9 17M17 31Q19 40 28 42Q19 44 17 53Q15 44 6 42Q15 40 17 31"/>
  <path stroke="currentColor" stroke-width="6" d="M24 24 49 49"/>
  <path stroke="var(--canvas)" stroke-width="2" d="M24 24 31 31"/>
</svg>`;
const checkmark =
  '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m4.5 10 3.5 3.5 7.5-7.5"/></svg>';
const phone =
  '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="5" y="2" width="10" height="16" rx="2"/><path d="M9 15h2"/></svg>';

const devices = `<svg class="devices" viewBox="0 0 168 88" aria-hidden="true">
  <g stroke-width="1" opacity=".42">
    <path d="M68 36C92 36 94 15 124 15M68 41C92 41 94 20 124 20M68 46C92 46 94 25 124 25M68 51C92 51 94 30 124 30M68 56C92 56 94 35 124 35"/>
  </g>
  <rect x="5" y="20" width="63" height="46" rx="5"/>
  <path d="M5 31h63M14 25.5h.1m5 0h.1m5 0h.1M18 42l6 6-6 6m12 0h10M30 66l-2 8m15-8 2 8m-24 0h31"/>
  <rect x="124" y="6" width="38" height="69" rx="7"/>
  <path d="M139 12h8m-8 57h8m-13-29 6 6 12-13"/>
</svg>`;

function setup(
  port: number,
  running: boolean,
  status: ApiKeyState["status"],
): string {
  if (!running) {
    return `<p>Start the server in this window. If another VS Code window already serves port <bdi>${port}</bdi>, open Podium Setup there.</p>
      <div class="actions">${action(guideCommands.start, "Start server", "primary")}${action(guideCommands.open, "Check again")}</div>`;
  }
  if (status === "locked") {
    return `<p>Unlock VS Code secret storage to check your Admin API Key.</p>
      <div class="actions">${action(guideCommands.open, "Check again", "primary")}</div>`;
  }
  return `<p>Set a key for this computer and save it somewhere safe. You’ll need it to sign in to Podium on your phone.</p>
    <div class="actions">${action(guideCommands.admin, "Set Admin API Key", "primary")}${action(guideCommands.open, "Check again")}</div>`;
}

function forward(port: number): string {
  return `<p>Type <bdi>${port}</bdi> at the prompt and press <kbd>Enter</kbd>. Keep visibility <strong>Private</strong> and protocol <strong>HTTP</strong>.</p>
    <p class="hint" id="clipboard-notice">Save your key first. After the prompt, Podium reads and may replace your clipboard for up to ${ADDRESS_LOOKUP_TIMEOUT_MS / 1000} seconds.</p>
    <div class="actions">${action(guideCommands.forward, "Forward a Port", "primary", "clipboard-notice")}${action(guideCommands.manual, "Already forwarded?")}</div>`;
}

function getAddress(port: number, checking: boolean): string {
  if (checking) {
    return `<p class="checking" role="status"><span aria-hidden="true"></span>Looking for the forwarded address (up to ${ADDRESS_LOOKUP_TIMEOUT_MS / 1000} seconds)…</p>`;
  }
  return `<p>In <strong>Ports</strong>, wait for the forwarded address to appear next to <bdi>${port}</bdi>.</p>
    <div class="actions">${action(guideCommands.copy, "Copy Address and Show QR Code", "primary")}${action(guideCommands.qr, "Paste Forwarded Address")}</div>
    <p class="hint">To skip copying, use the ${phone} phone icon or choose Show Podium QR Code from the menu for <bdi>${port}</bdi>.</p>
    <p class="hint">${action(guideCommands.back, "Back to port forwarding")}</p>`;
}

function scan(port: number, url: string): string {
  const qr = Buffer.from(renderSVG(url, { border: 4, ecc: "M" })).toString(
    "base64",
  );
  return `<div class="scan">
    <img alt="Scan to open Podium" src="data:image/svg+xml;base64,${qr}">
    <div>
      <p>In <strong>Ports</strong>, verify that <bdi>${port}</bdi> uses <strong>Private</strong> and <strong>HTTP</strong>. Check the host below against the forwarded address.</p>
      <div class="link-row"><code>${url}</code>
        <a class="copy-link" href="command:${guideCommands.copyLink}" title="Copy link" aria-label="Copy link"><svg viewBox="0 0 20 20" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2"/><path d="M4 13H3a1 1 0 0 1-1-1V4a2 2 0 0 1 2-2h8a1 1 0 0 1 1 1v1"/></svg></a>
      </div>
      <div class="address">The QR code contains only the link. ${action(guideCommands.qr, "Change address")}</div>
      <p>Scan the code. Sign in with the same GitHub account as VS Code, then enter your <strong>Admin API Key</strong>.</p>
      <p class="hint">Connecting multiple computers over Private Dev Tunnels? ${action(guideCommands.authorizePrivateTunnel, "Allow GitHub Dev Tunnels access")} once in VS Code.</p>
    </div>
  </div>`;
}

export function podiumSetupHtml(
  fonts: { href: string; cspSource: string },
  port: number,
  running: boolean,
  admin: ApiKeyState["status"],
  address?: string,
  mode: "forward" | "checking" | "manual" = "forward",
): string {
  const ready = running && admin === "set";
  const url = ready ? address : undefined;
  const current = !ready ? 1 : url ? 4 : mode === "forward" ? 2 : 3;
  function step(n: number, title: string, content = ""): string {
    // Closing the native prompt, including cancellation, never proves a port was forwarded.
    const done = n === 1 ? ready : !!url && n < 4;
    const state = done ? "done" : current === n ? "active" : "later";
    return `<li class="${state}"${current === n ? ' aria-current="step"' : ""}>
      <span>${done ? '<span class="sr">Complete</span>' + checkmark : n}</span>
      <div><h2>${title}</h2>${n === current ? content : ""}</div>
    </li>`;
  }
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline' ${fonts.cspSource}; font-src ${fonts.cspSource}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Podium Setup</title>
<link rel="stylesheet" href="${fonts.href}">
<style>${styles}</style></head>
<body><main>
  <header>
    <div>
      <div class="brand">${mark}Agent Maestro</div>
      <h1>Podium Anywhere</h1>
      <p>Review requests and reply from your phone or another computer.</p>
    </div>
    ${devices}
  </header>
  <ol aria-label="Podium setup">
    ${step(1, !running ? "Start Agent Maestro" : ready ? "Admin API Key set" : admin === "locked" ? "Unlock secret storage" : "Set up your Admin API Key", setup(port, running, admin))}
    ${step(2, url ? `Address for port <bdi>${port}</bdi>` : `Forward port <bdi>${port}</bdi>`, forward(port))}
    ${step(3, url ? "QR code ready" : "Get your QR code", getAddress(port, mode === "checking"))}
    ${step(4, "Ready to connect", url ? scan(port, url) : "")}
  </ol>
  <footer>
    Keep VS Code open. To disconnect, choose <strong>Stop Forwarding</strong> in <strong>Ports</strong>.
    <details>
      <summary>Can’t connect after reloading VS Code?</summary>
      <p>If Podium works locally, check <strong>Ports</strong>. The old entry can remain after forwarding stops. If it’s still listed, choose <strong>Stop Forwarding</strong>. Forward port <bdi>${port}</bdi> again and scan the new QR code if the address changes.</p>
    </details>
  </footer>
</main></body></html>`;
}

const styles = `
* { box-sizing: border-box }
body {
  --canvas: color-mix(in srgb, var(--vscode-editor-background) 24%, #0b1222);
  --ink: #f1f5f9; --text: #cbd5e1; --muted: #9dacbf; --line: #364259;
  --accent: #a5b4fc; --on-accent: #171d42; --hover: #c7d2fe;
  --tint: color-mix(in srgb, var(--accent) 11%, transparent);
  margin: 0; padding: 0; background: var(--canvas); color: var(--text);
  font: max(14px, var(--vscode-font-size))/1.55 var(--maestro-sans, var(--vscode-font-family));
}
body.vscode-light {
  --canvas: var(--vscode-editor-background); --ink: #0f172a; --text: #334155; --muted: #52627a; --line: #cbd5e1;
  --accent: #4f46e5; --on-accent: white; --hover: #4338ca;
}
body.vscode-high-contrast, body.vscode-high-contrast-light {
  --canvas: var(--vscode-editor-background); --ink: var(--vscode-foreground); --text: var(--ink); --muted: var(--ink);
  --accent: var(--vscode-textLink-foreground); --on-accent: var(--canvas); --line: var(--ink);
  --tint: transparent; --hover: var(--accent);
}
main { width: min(672px, 100% - 56px); margin: clamp(24px, 7vh, 80px) auto 24px; overflow-wrap: anywhere }
main:dir(rtl) { text-align: right }
h1, h2, p, ol { margin: 0; padding: 0 }
h1, h2, strong { color: var(--ink); font-weight: 600 }
header { display: flex; align-items: center; justify-content: space-between; gap: 20px; margin-bottom: 30px }
.brand { display: flex; align-items: center; gap: 8px; margin-bottom: 14px; font-weight: 600; color: var(--text) }
.brand svg { width: 24px; height: 24px; flex: none; color: var(--ink) }
h1 { font: 520 clamp(28px, 5vw, 36px)/1.1 Newsreader, Georgia, serif; letter-spacing: -.035em }
h2 { font-size: 1.22em; line-height: 28px; letter-spacing: -.02em }
h2, p, footer, .address { unicode-bidi: plaintext; text-align: match-parent }
p { margin-top: 6px; text-wrap: pretty }
code, bdi, kbd { font-family: var(--maestro-mono, var(--vscode-editor-font-family)); font-variant-ligatures: none }
bdi { font-size: .94em; user-select: all; font-weight: 600; color: var(--ink) }
kbd { display: inline-block; padding: 0 5px; font-size: .86em; color: var(--ink); background: var(--tint); border: 1px solid var(--line); border-radius: 4px }
svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; vertical-align: -.2em }
.devices { width: min(25%, 158px); height: auto; flex: none; stroke-width: 1.65; color: var(--accent) }
ol { list-style: none }
li { display: grid; grid-template-columns: 28px minmax(0, 1fr); gap: 16px; position: relative; padding-bottom: 20px }
li:not(:last-child)::before { content: ''; position: absolute; inset-inline-start: 13.5px; inset-block: 28px 0; border-inline-start: 1px solid var(--line) }
li > span { display: grid; place-items: center; height: 28px; color: var(--muted); border: 1px solid var(--line); border-radius: 50%; font-size: 13px; font-weight: 600 }
li.done > span { color: var(--accent); background: var(--tint); border-color: currentColor }
li:not([aria-current]) h2, li:not([aria-current]) bdi { font-weight: 500; color: var(--muted) }
li:not([aria-current]) h2 { font-size: 1.04em; letter-spacing: -.01em }
li[aria-current] > span { color: var(--on-accent); background: var(--accent); border-color: transparent }
li[aria-current] { padding-bottom: 26px }
.sr { position: absolute; clip-path: inset(50%); height: 1px; width: 1px; overflow: hidden }
main a, main a:visited, summary { color: var(--accent); font-weight: 500; text-underline-offset: 3px }
main a:hover, summary:hover { text-decoration: underline }
main :is(a, summary):focus-visible { outline: 2px solid var(--accent); outline-offset: 3px }
.actions, .address { display: flex; align-items: center; gap: 8px 18px; flex-wrap: wrap; color: var(--muted) }
.actions { margin-top: 16px }
main a.primary { padding: 8px 16px; border-radius: 9px; text-align: center; font-weight: 600; text-decoration: none; background: var(--accent); color: var(--on-accent) }
main a.primary:hover { background: var(--hover) }
.actions .link { text-decoration: none }
.hint, .address, footer { color: var(--muted); font-size: .93em }
.hint { margin-top: 10px }
.checking { display: flex; align-items: center; gap: 8px }
.checking span { width: 14px; height: 14px; border: 2px solid var(--line); border-block-start-color: var(--accent); border-radius: 50%; flex: none }
@media (prefers-reduced-motion: no-preference) {
  .checking span { animation: spin .85s linear infinite }
  @keyframes spin { to { transform: rotate(1turn) } }
}
.scan { display: flex; align-items: center; gap: 22px; margin-top: 14px }
.scan img { flex: none; width: 192px; max-width: 100%; height: auto; padding: 4px; background: white; border-radius: 12px }
.scan > div { min-width: 0 }
.scan p:first-child { margin: 0 }
.link-row { display: flex; align-items: center; gap: 6px; margin: 10px 0 6px; padding-inline: 11px 3px; background: var(--tint); border: 1px solid var(--line); border-radius: 8px }
code { min-width: 0; flex: 1; direction: ltr; unicode-bidi: isolate; text-align: left; padding: 9px 0; background: transparent; font-size: .88em; line-height: 1.5; color: var(--ink); overflow-wrap: anywhere; user-select: all }
.copy-link { display: grid; place-items: center; width: 34px; height: 34px; border-radius: 6px; flex: none }
.copy-link:hover { background: var(--tint) }
.address { justify-content: space-between; margin-bottom: 14px; row-gap: 2px }
footer { border-block-start: 1px solid var(--line); padding-top: 16px }
footer strong { color: var(--text) }
summary { margin-top: 8px; cursor: pointer; width: fit-content }
footer p { max-width: 70ch }
@media(max-width: 600px) {
  main { width: calc(100% - 36px); margin-top: 22px }
  li { gap: 12px }
  .scan { flex-direction: column; align-items: flex-start; gap: 14px }
  .scan img { align-self: center }
}
@media(max-width: 480px) {
  .devices { display: none }
  header { margin-bottom: 22px }
  li.done { padding-bottom: 12px }
}
@media(max-width: 420px) {
  .actions { align-items: stretch; flex-direction: column }
  .actions .link { align-self: start }
}
@media(max-height: 580px) {
  main { margin-block: 14px }
  header { margin-bottom: 16px }
  header p, .devices { display: none }
  .brand { margin-bottom: 6px }
  li, li[aria-current] { padding-bottom: 12px }
  .actions, .hint, .scan { margin-top: 8px }
  footer { padding-top: 10px }
}
`;
