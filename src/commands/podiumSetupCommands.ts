import * as vscode from "vscode";

import type { ProxyServer } from "../server/ProxyServer";
import { createCommandHandler } from "./commandHandler";
import {
  ADDRESS_LOOKUP_TIMEOUT_MS,
  guideCommands,
  podiumAddress,
  podiumSetupHtml,
} from "./podiumSetupGuide";

const CHECK_INTERVAL_MS = 500;
const SETUP_VIEW_TYPE = "agent-maestro.podiumSetup";

function isSetupTab(tab: vscode.Tab): boolean {
  const input = tab.input;
  // VS Code can expose the workbench's prefixed view type in TabInputWebview.
  return (
    input instanceof vscode.TabInputWebview &&
    (input.viewType === SETUP_VIEW_TYPE ||
      input.viewType === `mainThreadWebview-${SETUP_VIEW_TYPE}`)
  );
}

function findSetupTab(): vscode.Tab | undefined {
  return vscode.window.tabGroups.all
    .flatMap((group) => group.tabs)
    .find(isSetupTab);
}

async function revealSetupTab(tab: vscode.Tab): Promise<void> {
  // openEditorAtIndex operates only on the active group.
  const groupCount = vscode.window.tabGroups.all.length;
  for (let i = 1; i < groupCount && !tab.group.isActive; i++) {
    await vscode.commands.executeCommand("workbench.action.focusNextGroup");
  }
  const index = tab.group.tabs.indexOf(tab);
  if (tab.group.isActive && index >= 0) {
    await vscode.commands.executeCommand(
      "workbench.action.openEditorAtIndex",
      index,
    );
  }
}

interface AddressLookup {
  interval?: NodeJS.Timeout;
  timeout?: NodeJS.Timeout;
  expiresAt?: number;
}

// Ports passes a workbench row, not a public extension API type.
export function addressFromPortRow(
  item: unknown,
  port: number,
): string | undefined {
  const row: unknown =
    Array.isArray(item) && item.length === 1 ? item[0] : item;
  if (
    !row ||
    typeof row !== "object" ||
    !("remotePort" in row) ||
    row.remotePort !== port
  ) {
    return;
  }
  if (
    "remoteHost" in row &&
    row.remoteHost !== undefined &&
    (typeof row.remoteHost !== "string" ||
      !["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0", "::"].includes(
        row.remoteHost,
      ))
  ) {
    return;
  }
  const address = "localAddress" in row ? row.localAddress : undefined;
  const uri = "localUri" in row ? row.localUri : undefined;
  return (
    podiumAddress(address, port) ??
    (uri instanceof vscode.Uri
      ? podiumAddress(uri.toString(), port)
      : undefined)
  );
}

export function registerPodiumSetupCommands(
  proxy: ProxyServer,
  context: vscode.ExtensionContext,
  clipboard: Pick<vscode.Clipboard, "readText" | "writeText"> = vscode.env
    .clipboard,
): void {
  const assets = vscode.Uri.joinPath(
    context.extensionUri,
    "dist",
    "web",
    "assets",
  );
  let panel: vscode.WebviewPanel | undefined;
  let revealing: Promise<void> | undefined;
  let offeredReopen: { tab: vscode.Tab; address?: string } | undefined;
  let address: string | undefined;
  let step: "forward" | "manual" = "forward";
  let lookup: AddressLookup | undefined;

  function cancelLookup() {
    if (!lookup) {
      return;
    }
    clearInterval(lookup.interval);
    clearTimeout(lookup.timeout);
    lookup = undefined;
  }

  function render() {
    if (!panel) {
      return;
    }
    const { isRunning, port } = proxy.getStatus();
    const keyStatus = proxy.getApiKeys().admin.status;
    if (!isRunning || keyStatus !== "set") {
      cancelLookup();
      step = "forward";
    }
    if (!isRunning) {
      address = undefined;
    }
    const html = podiumSetupHtml(
      {
        href: panel.webview
          .asWebviewUri(vscode.Uri.joinPath(assets, "setup-fonts.css"))
          .toString(),
        cspSource: panel.webview.cspSource,
      },
      port,
      isRunning,
      keyStatus,
      address,
      lookup?.interval ? "checking" : step,
    );
    if (panel.webview.html !== html) {
      panel.webview.html = html;
    }
  }

  // After an extension host restart a Tab can survive without a WebviewPanel.
  // VS Code lets us select it but cannot reattach its controls.
  const offerReopen = createCommandHandler(
    async (tab: vscode.Tab, nextAddress?: string) => {
      if (offeredReopen?.tab === tab) {
        offeredReopen.address = nextAddress ?? offeredReopen.address;
        return;
      }
      const offer = { tab, address: nextAddress };
      offeredReopen = offer;
      try {
        const reopen = "Reopen Setup";
        const choice = await vscode.window.showInformationMessage(
          "Agent Maestro restarted. Reopen Podium Setup to reconnect its controls.",
          reopen,
        );
        if (
          choice === reopen &&
          !panel &&
          findSetupTab() === tab &&
          (await vscode.window.tabGroups.close(tab))
        ) {
          if (offer.address) {
            await open(offer.address);
          } else {
            await vscode.commands.executeCommand(guideCommands.open);
          }
        }
      } finally {
        if (offeredReopen === offer) {
          offeredReopen = undefined;
        }
      }
    },
    "Could not reopen Podium Setup",
  );

  async function open(nextAddress?: string): Promise<void> {
    if (vscode.env.remoteName) {
      void vscode.window.showInformationMessage(
        "Open Podium Setup in the local VS Code window running Agent Maestro.",
      );
      return;
    }
    if (panel) {
      panel.reveal(panel.viewColumn);
    } else {
      const existing = findSetupTab();
      if (existing) {
        // Overlapping group navigation can move focus past the target.
        revealing ??= revealSetupTab(existing).finally(() => {
          revealing = undefined;
        });
        await revealing;
        if (!panel && findSetupTab() === existing) {
          void offerReopen(existing, nextAddress);
        }
        return;
      }
      panel = vscode.window.createWebviewPanel(
        SETUP_VIEW_TYPE,
        "Podium Setup",
        vscode.ViewColumn.Active,
        {
          enableScripts: false,
          localResourceRoots: [assets],
          enableCommandUris: Object.values(guideCommands),
        },
      );
      panel.iconPath = vscode.Uri.joinPath(
        context.extensionUri,
        "assets",
        "icons",
        "icon.png",
      );
      void vscode.commands.executeCommand(
        "setContext",
        "agent-maestro.podiumSetupOpen",
        true,
      );
      const changes = proxy.onDidChangePodiumStatus(render);
      const focus = vscode.window.onDidChangeWindowState(({ focused }) => {
        if (!focused && lookup) {
          cancelLookup();
          render();
        }
      });
      panel.onDidChangeViewState(({ webviewPanel }) => {
        if (!webviewPanel.active) {
          cancelLookup();
        }
        if (webviewPanel.visible) {
          render();
        }
      });
      panel.onDidDispose(() => {
        changes.dispose();
        focus.dispose();
        cancelLookup();
        panel = undefined;
        address = undefined;
        step = "forward";
        void vscode.commands.executeCommand(
          "setContext",
          "agent-maestro.podiumSetupOpen",
          false,
        );
      });
    }
    address = nextAddress ?? address;
    render();
  }

  async function showQr(item?: unknown, copyFailed = false) {
    const { port, isRunning } = proxy.getStatus();
    if (vscode.env.remoteName || !isRunning) {
      return open();
    }
    let next: string | undefined;
    if (item === undefined) {
      const owner = panel;
      if (!owner) {
        return;
      }
      if (lookup) {
        cancelLookup();
        render();
      }
      const input = await vscode.window.showInputBox({
        title: "Paste Forwarded Address",
        prompt: copyFailed
          ? `No new address found. Copy the Forwarded Address for port ${port} from Ports and paste it here.`
          : `Use the HTTPS Dev Tunnel address from the Ports row for ${port}. Leave out keys and query parameters.`,
        validateInput: (value) =>
          podiumAddress(value, port)
            ? undefined
            : `Enter the forwarded address for port ${port}.`,
      });
      if (!input || panel !== owner) {
        return;
      }
      next = podiumAddress(input, port);
    } else {
      next = addressFromPortRow(item, port);
    }
    if (!next) {
      if (!panel) {
        await open();
      }
      void vscode.window.showWarningMessage(
        `Select the local Dev Tunnel row for port ${port}, or use Paste Forwarded Address in Podium Setup.`,
      );
      return;
    }
    cancelLookup();
    await open(next);
  }

  function isCurrent(attempt: AddressLookup) {
    return (
      lookup === attempt &&
      !!panel?.active &&
      (attempt.expiresAt === undefined || Date.now() < attempt.expiresAt)
    );
  }

  async function copyAddress(
    port: number,
    attempt: AddressLookup,
  ): Promise<string | undefined> {
    try {
      // The built-in command returns void even when the port does not exist.
      // Compare only validated addresses, never keep or log other clipboard text.
      const before = podiumAddress(await clipboard.readText(), port);
      if (!isCurrent(attempt)) {
        return;
      }
      await vscode.commands.executeCommand("remote.tunnel.copyAddressInline", {
        tunnelType: "Forwarded",
        remoteHost: "localhost",
        remotePort: port,
        source: { source: 0, description: "User Forwarded" },
      });
      if (!isCurrent(attempt)) {
        return;
      }
      const after = podiumAddress(await clipboard.readText(), port);
      return after !== before ? after : undefined;
    } catch {
      // Older hosts may not expose this Ports action or allow clipboard access.
      return undefined;
    }
  }

  function selectStep(next: "forward" | "manual") {
    if (!panel?.active || step === next || address) {
      return;
    }
    cancelLookup();
    step = next;
    render();
  }

  function beginLookup(
    required: "forward" | "manual",
  ): AddressLookup | undefined {
    if (
      step !== required ||
      !panel?.active ||
      address ||
      lookup ||
      !proxy.getStatus().isRunning ||
      proxy.getApiKeys().admin.status !== "set"
    ) {
      return;
    }
    lookup = {};
    return lookup;
  }

  async function copyAndShowQr() {
    const attempt = beginLookup("manual");
    if (!attempt) {
      return;
    }
    const next = await copyAddress(proxy.getStatus().port, attempt);
    if (!isCurrent(attempt)) {
      return;
    }
    cancelLookup();
    if (!next) {
      return showQr(undefined, true);
    }
    address = next;
    render();
  }

  async function forward() {
    const attempt = beginLookup("forward");
    if (!attempt) {
      return;
    }
    const { port } = proxy.getStatus();
    try {
      await vscode.commands.executeCommand(
        "remote.tunnel.forwardCommandPalette",
      );
    } catch {
      if (lookup !== attempt) {
        return;
      }
      selectStep("manual");
      void vscode.window.showInformationMessage(
        `Open Ports, select Forward a Port and enter ${port}.`,
      );
      return;
    }
    if (!isCurrent(attempt)) {
      return;
    }

    // Dismissal does not confirm forwarding. Offer manual entry if the lookup ends without a match.
    step = "manual";
    let busy = false;
    const check = async () => {
      if (busy || !isCurrent(attempt)) {
        return;
      }
      busy = true;
      const next = await copyAddress(port, attempt);
      busy = false;
      if (!next || !isCurrent(attempt)) {
        return;
      }
      cancelLookup();
      address = next;
      render();
    };
    attempt.expiresAt = Date.now() + ADDRESS_LOOKUP_TIMEOUT_MS;
    attempt.timeout = setTimeout(() => {
      if (lookup !== attempt) {
        return;
      }
      cancelLookup();
      render();
    }, ADDRESS_LOOKUP_TIMEOUT_MS);
    attempt.interval = setInterval(() => void check(), CHECK_INTERVAL_MS);
    render();
    void check();
  }

  context.subscriptions.push(
    vscode.commands.registerCommand(
      guideCommands.open,
      createCommandHandler(async () => {
        await open();
        // Unlocking the OS keychain does not change the stored value.
        if (
          panel &&
          proxy.getStatus().isRunning &&
          proxy.getApiKeys().admin.status === "locked"
        ) {
          await proxy.refreshApiKey("admin");
        }
      }, "Could not open Podium Setup"),
    ),
    vscode.commands.registerCommand(
      guideCommands.qr,
      createCommandHandler(
        (item?: unknown) => showQr(item),
        "Could not show the Podium QR code",
      ),
    ),
    vscode.commands.registerCommand(guideCommands.manual, () =>
      selectStep("manual"),
    ),
    vscode.commands.registerCommand(guideCommands.back, () =>
      selectStep("forward"),
    ),
    vscode.commands.registerCommand(
      guideCommands.copyLink,
      createCommandHandler(async () => {
        if (
          !panel?.active ||
          !address ||
          !proxy.getStatus().isRunning ||
          proxy.getApiKeys().admin.status !== "set"
        ) {
          return;
        }
        await clipboard.writeText(address);
        vscode.window.setStatusBarMessage("Podium link copied", 2000);
      }, "Could not copy the Podium link"),
    ),
    vscode.commands.registerCommand(
      guideCommands.copy,
      createCommandHandler(copyAndShowQr, "Could not show the Podium QR code"),
    ),
    vscode.commands.registerCommand(
      guideCommands.forward,
      createCommandHandler(forward, "Could not open Ports"),
    ),
    { dispose: () => panel?.dispose() },
  );
}
