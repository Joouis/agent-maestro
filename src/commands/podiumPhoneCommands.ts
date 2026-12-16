import * as vscode from "vscode";

import type { ProxyServer } from "../server/ProxyServer";
import { createCommandHandler } from "./commandHandler";
import {
  guideCommands,
  phoneGuideHtml,
  podiumAddress,
} from "./podiumPhoneGuide";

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

export function registerPodiumPhoneCommands(
  proxy: ProxyServer,
  context: vscode.ExtensionContext,
): void {
  let panel: vscode.WebviewPanel | undefined;
  let address: string | undefined;

  function render() {
    if (!panel) {
      return;
    }
    const { isRunning, port } = proxy.getStatus();
    const keyStatus = proxy.getApiKeys().admin.status;
    if (!isRunning) {
      address = undefined;
    }
    const html = phoneGuideHtml(port, isRunning, keyStatus, address);
    if (panel.webview.html !== html) {
      panel.webview.html = html;
    }
  }

  function open() {
    if (vscode.env.remoteName) {
      void vscode.window.showInformationMessage(
        "Open the phone guide in the local VS Code window running Agent Maestro.",
      );
      return;
    }
    if (panel) {
      panel.reveal();
    } else {
      panel = vscode.window.createWebviewPanel(
        "agent-maestro.podiumPhone",
        "Podium on Your Phone",
        vscode.ViewColumn.Active,
        {
          enableScripts: false,
          localResourceRoots: [],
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
        "agent-maestro.phoneGuideOpen",
        true,
      );
      const changes = proxy.onDidChangePodiumStatus(render);
      panel.onDidChangeViewState(({ webviewPanel }) => {
        if (webviewPanel.visible) {
          render();
        }
      });
      panel.onDidDispose(() => {
        changes.dispose();
        panel = undefined;
        address = undefined;
        void vscode.commands.executeCommand(
          "setContext",
          "agent-maestro.phoneGuideOpen",
          false,
        );
      });
    }
    render();
  }

  async function showQr(item?: unknown) {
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
      const input = await vscode.window.showInputBox({
        title: "Paste Forwarded Address",
        prompt: `Use the HTTPS Dev Tunnel address from the Ports row for ${port}. Leave out keys and query parameters.`,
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
        open();
      }
      void vscode.window.showWarningMessage(
        `Select the local Dev Tunnel row for port ${port}, or use Paste address in the phone guide.`,
      );
      return;
    }
    address = next;
    open();
  }

  async function forward() {
    if (
      !panel ||
      !proxy.getStatus().isRunning ||
      proxy.getApiKeys().admin.status !== "set"
    ) {
      return render();
    }
    // The built-in command opens Ports and asks the user to enter the port.
    try {
      await vscode.commands.executeCommand(
        "remote.tunnel.forwardCommandPalette",
      );
    } catch {
      void vscode.window.showInformationMessage(
        `Open Ports, select Forward a Port and enter ${proxy.getStatus().port}.`,
      );
    }
  }

  context.subscriptions.push(
    vscode.commands.registerCommand(
      guideCommands.open,
      createCommandHandler(async () => {
        open();
        // Unlocking the OS keychain does not change the stored value.
        if (
          panel &&
          proxy.getStatus().isRunning &&
          proxy.getApiKeys().admin.status === "locked"
        ) {
          await proxy.refreshApiKey("admin");
        }
      }, "Could not open the phone guide"),
    ),
    vscode.commands.registerCommand(
      guideCommands.qr,
      createCommandHandler(showQr, "Could not show the Podium QR code"),
    ),
    vscode.commands.registerCommand(
      guideCommands.forward,
      createCommandHandler(forward, "Could not open Ports"),
    ),
    { dispose: () => panel?.dispose() },
  );
}
