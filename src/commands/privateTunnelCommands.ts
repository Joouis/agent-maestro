import * as vscode from "vscode";

import { devTunnelAddress } from "../devTunnel";
import type { ProxyServer } from "../server/ProxyServer";
import { VSCodeTunnelProvider } from "../server/endpoints/devTunnelAccess";
import { createCommandHandler } from "./commandHandler";

export function registerPrivateTunnelCommands(
  proxy: ProxyServer,
  context: vscode.ExtensionContext,
  provider = new VSCodeTunnelProvider(),
): void {
  const manager = proxy.getEndpointManager();
  function localHost() {
    if (vscode.env.remoteName || !proxy.getStatus().isRunning) {
      void vscode.window.showInformationMessage(
        "Run this command in the local VS Code window serving Podium.",
      );
      return false;
    }
    if (!manager.multiEndpointEnabled) {
      void vscode.window.showInformationMessage(
        "Enable agent-maestro.experimental.multiEndpoint and reload the VS Code window to manage private endpoints.",
      );
      return false;
    }
    return true;
  }
  async function find(origin: string): Promise<string | undefined> {
    return vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Checking your Dev Tunnels",
        cancellable: true,
      },
      async (_, cancel) => {
        const ctrl = new AbortController();
        const listener = cancel.onCancellationRequested(() => ctrl.abort());
        try {
          return await provider.find(origin, ctrl.signal);
        } catch (err) {
          if (!ctrl.signal.aborted) {
            throw err;
          }
          return undefined;
        } finally {
          listener.dispose();
        }
      },
    );
  }
  async function connect() {
    if (!localHost()) {
      return;
    }
    const allow = "Allow access";
    const mode = await vscode.window.showQuickPick(
      [
        {
          label: "Sign in to GitHub for automatic Private Dev Tunnels",
          description: "Recommended",
          detail:
            "Authorize your VS Code GitHub account once so Podium can discover and connect Private Dev Tunnels automatically.",
          value: "account" as const,
        },
        {
          label: "Authorize a specific Private Dev Tunnel URL",
          detail:
            "Paste a single Forwarded Address or Podium link to pre-authorize access for 10 minutes.",
          value: "url" as const,
        },
      ],
      {
        title: "Connect Private Dev Tunnel",
        placeHolder: "Choose how to authorize Private Dev Tunnels on this host",
      },
    );
    if (!mode) {
      return;
    }
    if (mode.value === "account") {
      await provider.ensureSignedIn();
      manager.resetPrivateAuthentication("github");
      void vscode.window.showInformationMessage(
        "GitHub Dev Tunnels sign-in is ready. Discover or add Private Dev Tunnel endpoints in Podium.",
      );
      return;
    }
    const raw = await vscode.window.showInputBox({
      title: "Connect Private Dev Tunnel",
      prompt:
        "Paste the remote Forwarded Address or Podium link. Leave out credentials.",
      placeHolder: "https://example-23333.usw2.devtunnels.ms/podium",
      validateInput: (v) =>
        devTunnelAddress(v)
          ? undefined
          : "Use a complete HTTPS Dev Tunnel link without query parameters or fragments.",
    });
    const target = raw && devTunnelAddress(raw);
    if (!target) {
      return;
    }
    const id = await find(target.origin);
    if (!id) {
      return;
    }
    const confirmed = await vscode.window.showWarningMessage(
      `Allow Agent Maestro to connect to ${target.origin}?`,
      {
        modal: true,
        detail: `Agent Maestro will use your VS Code GitHub account to request access to port ${target.port} only. Once the endpoint is saved, it can renew access for background notifications until you disconnect it.`,
      },
      allow,
    );
    if (confirmed !== allow) {
      return;
    }
    await manager.setPrivateTunnel(target.origin, id, "github");
    const saved = manager
      .listPublicEndpoints()
      .some((e) => e.baseUrl === target.origin);
    void vscode.window.showInformationMessage(
      saved
        ? "Private access configured. Test this endpoint in Podium."
        : "Private access ready. Add this endpoint in Podium within 10 minutes using its remote Admin API Key.",
    );
  }
  async function disconnect() {
    if (!localHost()) {
      return;
    }
    const origins = manager.privateTunnelOrigins();
    if (!origins.length) {
      void vscode.window.showInformationMessage(
        "No private tunnel access is configured on this host.",
      );
      return;
    }
    const origin = await vscode.window.showQuickPick(origins, {
      title: "Disconnect Private Dev Tunnel",
      placeHolder:
        "Stop using the tunnel credential. Keep the saved endpoint and its Admin API Key.",
    });
    if (!origin) {
      return;
    }
    await manager.setPrivateTunnel(origin, undefined);
    void vscode.window.showInformationMessage(
      "Agent Maestro has stopped using this tunnel credential. Port forwarding and VS Code sign-in are unchanged.",
    );
  }
  context.subscriptions.push(
    vscode.authentication.onDidChangeSessions(({ provider }) => {
      if (provider.id === "github") {
        manager.resetPrivateAuthentication("github");
      }
    }),
    vscode.commands.registerCommand(
      "agent-maestro.connectPrivateDevTunnel",
      createCommandHandler(connect, "Could not connect the private tunnel"),
    ),
    vscode.commands.registerCommand(
      "agent-maestro.disconnectPrivateDevTunnel",
      createCommandHandler(
        disconnect,
        "Could not disconnect the private tunnel",
      ),
    ),
  );
}
