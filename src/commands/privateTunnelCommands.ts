import * as vscode from "vscode";

import { devTunnelAddress } from "../devTunnel";
import type { ProxyServer } from "../server/ProxyServer";
import {
  TunnelAccessError,
  type TunnelProvider,
} from "../server/endpoints/devTunnelAccess";
import { logger } from "../utils/logger";
import { createCommandHandler } from "./commandHandler";

export function registerPrivateTunnelCommands(
  proxy: ProxyServer,
  context: vscode.ExtensionContext,
  providerOverride?: TunnelProvider,
): void {
  const manager = proxy.getEndpointManager();
  const provider = providerOverride ?? manager.getTunnelProvider();
  function requireServingHost() {
    if (!proxy.getStatus().isRunning || !manager.multiEndpointEnabled) {
      void vscode.window.showInformationMessage(
        "Run this command in the VS Code window serving Podium.",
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
          return await provider.find?.(origin, ctrl.signal);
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
  async function connect(initialMode?: unknown) {
    if (!requireServingHost()) {
      return;
    }
    const allow = "Allow access";
    const selectedMode =
      initialMode === "account"
        ? "account"
        : (
            await vscode.window.showQuickPick(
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
                placeHolder:
                  "Choose how to authorize Private Dev Tunnels on this host",
              },
            )
          )?.value;
    if (!selectedMode) {
      return;
    }
    if (selectedMode === "account") {
      const verifyDevTunnelAccess = async (): Promise<
        "ok" | "cancelled" | "missing_session" | "token_rejected"
      > => {
        let status: "ok" | "cancelled" | "missing_session" | "token_rejected" =
          "ok";
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Verifying GitHub Dev Tunnels access",
            cancellable: true,
          },
          async (_, cancel) => {
            if (cancel.isCancellationRequested) {
              status = "cancelled";
              return;
            }
            const ctrl = new AbortController();
            const listener = cancel.onCancellationRequested(() => {
              status = "cancelled";
              ctrl.abort();
            });
            try {
              await provider.listActive?.(ctrl.signal);
            } catch (err) {
              if (cancel.isCancellationRequested || ctrl.signal.aborted) {
                status = "cancelled";
              } else if (
                err instanceof TunnelAccessError &&
                err.code === "tunnel_sign_in_required"
              ) {
                status =
                  err.signInReason === "token_rejected"
                    ? "token_rejected"
                    : "missing_session";
              } else {
                logger.debug(
                  "Skipping post-sign-in Dev Tunnels verification due to transient error:",
                  err,
                );
              }
            } finally {
              if (cancel.isCancellationRequested) {
                status = "cancelled";
              }
              listener.dispose();
            }
          },
        );
        return status;
      };

      await provider.ensureSignedIn?.();
      let verification = await verifyDevTunnelAccess();
      if (verification === "cancelled") {
        return;
      }
      if (verification === "missing_session") {
        throw new TunnelAccessError(
          "tunnel_sign_in_required",
          "GitHub sign-in did not complete. Please try again.",
          "missing_session",
        );
      }
      if (verification === "token_rejected") {
        await provider.ensureSignedIn?.({ forceNewSession: true });
        verification = await verifyDevTunnelAccess();
        if (verification === "cancelled") {
          return;
        }
        if (verification !== "ok") {
          throw new TunnelAccessError(
            "tunnel_sign_in_required",
            verification === "token_rejected"
              ? "Dev Tunnels still rejected your GitHub token after re-authentication. Please try again with the GitHub account that owns your Dev Tunnels."
              : "GitHub sign-in did not complete. Please try again.",
            verification,
          );
        }
      }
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
    if (!requireServingHost()) {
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
      "agent-maestro.authorizePrivateDevTunnel",
      createCommandHandler(
        () => connect("account"),
        "Could not connect the private tunnel",
      ),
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
