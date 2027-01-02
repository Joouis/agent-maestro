import { chmod, lstat, readFile, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";

import { devTunnelAddress } from "../devTunnel";
import type { ProxyServer } from "../server/ProxyServer";
import {
  FLEET_BUNDLE_MAX_BYTES,
  FLEET_PASSPHRASE_MIN_LENGTH,
  FleetBundleError,
  decryptFleetBundle,
  encryptFleetBundle,
  generateFleetPassphrase,
} from "../server/endpoints/fleetBundle";
import { normalizeAndValidateEndpointUrl } from "../server/endpoints/urlSafety";
import { logger } from "../utils/logger";
import { createCommandHandler } from "./commandHandler";

const BUNDLE_FILE_NAME = "podium-fleet.am-fleet.json";

function requireHostBundleUri(
  uri: vscode.Uri,
  action: "save" | "open",
): string {
  // VS Code's extension-host URI transformer maps the extension host's own
  // filesystem to `file:` (even in WSL/Remote-SSH, where client-side "Show Local"
  // selections arrive as `vscode-local:`). Reject non-`file` URIs before Node fs
  // calls so `fsPath` never targets the wrong machine.
  if (uri.scheme !== "file") {
    throw new FleetBundleError(
      "invalid_bundle",
      vscode.env.remoteName
        ? `Please ${action} the fleet bundle on the remote host (${vscode.env.remoteName}) filesystem rather than the local client.`
        : `Please ${action} the fleet bundle using a local file path.`,
    );
  }
  return uri.fsPath;
}

export function registerFleetBundleCommands(
  proxy: ProxyServer,
  context: vscode.ExtensionContext,
  clipboard: Pick<vscode.Clipboard, "writeText"> = vscode.env.clipboard,
): void {
  const manager = proxy.getEndpointManager();

  function requireServingHost(): boolean {
    if (!proxy.getStatus().isRunning || !manager.multiEndpointEnabled) {
      void vscode.window.showInformationMessage(
        "Run this command in the VS Code window serving Podium.",
      );
      return false;
    }
    return true;
  }

  async function exportFleetBundle(): Promise<void> {
    if (!requireServingHost()) {
      return;
    }

    const includeChoice = await vscode.window.showQuickPick(
      [
        {
          label: "Include this Primary host in the bundle",
          description: "Recommended when switching Primary",
          detail:
            "Allows the new Primary to pair back to this machine automatically.",
          value: "include" as const,
        },
        {
          label: "Export saved remote endpoints only",
          detail:
            "Only include endpoints currently listed in Podium Endpoints.",
          value: "peersOnly" as const,
        },
      ],
      {
        title: "Export Podium Fleet Bundle",
        placeHolder:
          "Choose whether to include this computer as a peer for the new Primary",
        ignoreFocusOut: true,
      },
    );
    if (!includeChoice) {
      return;
    }

    let sourceNode:
      { name: string; baseUrl: string; apiKey?: string } | undefined;
    if (includeChoice.value === "include") {
      const localInfo = manager.getLocalNodeInfo();
      const rawUrl = await vscode.window.showInputBox({
        title: "Export Podium Fleet Bundle — Current Primary URL",
        prompt:
          "Enter the HTTPS Dev Tunnel (or reachable) URL that the new Primary should use to reach this computer.",
        placeHolder: "https://example-23333.usw2.devtunnels.ms/podium",
        ignoreFocusOut: true,
        validateInput: (value) => {
          const trimmed = value.trim();
          if (!trimmed) {
            return "Enter a reachable URL for this computer.";
          }
          try {
            const parsed = devTunnelAddress(trimmed);
            normalizeAndValidateEndpointUrl(parsed?.origin ?? trimmed);
            return undefined;
          } catch (err) {
            return err instanceof Error ? err.message : "Invalid endpoint URL.";
          }
        },
      });
      if (!rawUrl) {
        return;
      }
      const trimmedUrl = rawUrl.trim();
      const sourceName = await vscode.window.showInputBox({
        title: "Export Podium Fleet Bundle — Display Name",
        prompt:
          "Name for this computer when it appears in the new Primary's Endpoints list.",
        value: localInfo.hostname || "Previous Primary",
        ignoreFocusOut: true,
        validateInput: (value) => {
          const normalized = value.replace(/\s+/g, " ").trim();
          if (!normalized || normalized.length > 60) {
            return "Name must be between 1 and 60 characters.";
          }
          return undefined;
        },
      });
      if (!sourceName) {
        return;
      }
      const adminState = proxy.getApiKeys().admin;
      const localAdminKey =
        adminState.status === "set" ? adminState.value : undefined;
      sourceNode = {
        name: sourceName.replace(/\s+/g, " ").trim(),
        baseUrl: trimmedUrl,
        ...(localAdminKey ? { apiKey: localAdminKey } : {}),
      };
    }

    const passphraseMode = await vscode.window.showQuickPick(
      [
        {
          label: "Generate a one-time high-entropy passphrase",
          description: "(Recommended)",
          detail:
            "Creates a random 32-character passphrase and copies it to your clipboard.",
          value: "generate" as const,
        },
        {
          label: "Enter a custom passphrase",
          detail: `At least ${FLEET_PASSPHRASE_MIN_LENGTH} characters.`,
          value: "custom" as const,
        },
      ],
      {
        title: "Export Podium Fleet Bundle — Encryption Passphrase",
        placeHolder: "Choose how to encrypt the .am-fleet.json bundle",
        ignoreFocusOut: true,
      },
    );
    if (!passphraseMode) {
      return;
    }

    let passphrase: string;
    if (passphraseMode.value === "generate") {
      passphrase = generateFleetPassphrase();
    } else {
      const entered = await vscode.window.showInputBox({
        title: "Export Podium Fleet Bundle — Passphrase",
        prompt: `Enter an encryption passphrase (at least ${FLEET_PASSPHRASE_MIN_LENGTH} characters).`,
        password: true,
        ignoreFocusOut: true,
        validateInput: (value) =>
          value.length >= FLEET_PASSPHRASE_MIN_LENGTH
            ? undefined
            : `Passphrase must be at least ${FLEET_PASSPHRASE_MIN_LENGTH} characters.`,
      });
      if (!entered) {
        return;
      }
      const confirmed = await vscode.window.showInputBox({
        title: "Export Podium Fleet Bundle — Confirm Passphrase",
        prompt: "Re-enter the encryption passphrase to confirm.",
        password: true,
        ignoreFocusOut: true,
        validateInput: (value) =>
          value === entered ? undefined : "Passphrases do not match.",
      });
      if (!confirmed) {
        return;
      }
      passphrase = entered;
    }

    const defaultUri = vscode.Uri.file(
      path.join(os.homedir(), BUNDLE_FILE_NAME),
    );
    const targetUri = await vscode.window.showSaveDialog({
      title: "Save Encrypted Podium Fleet Bundle",
      defaultUri,
      filters: {
        "Agent Maestro Fleet Bundle": ["am-fleet.json", "json"],
      },
      saveLabel: "Export Fleet Bundle",
    });
    if (!targetUri) {
      return;
    }
    const targetPath = requireHostBundleUri(targetUri, "save");

    const encrypted = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Encrypting Podium fleet bundle…",
      },
      async () => {
        const payload = await manager.buildFleetBundlePayload({
          ...(sourceNode ? { sourceNode } : {}),
        });
        return encryptFleetBundle(payload, passphrase);
      },
    );

    const existingStat = await lstat(targetPath).catch(() => null);
    if (
      existingStat &&
      (!existingStat.isFile() || existingStat.isSymbolicLink())
    ) {
      throw new FleetBundleError(
        "invalid_bundle",
        "Refusing to overwrite a symlink or non-regular file.",
      );
    }

    await writeFile(targetPath, encrypted, {
      encoding: "utf8",
      mode: 0o600,
    });
    if (process.platform !== "win32") {
      try {
        await chmod(targetPath, 0o600);
      } catch (err) {
        logger.warn(
          `Could not tighten permissions (0600) on fleet bundle ${targetPath}:`,
          err,
        );
      }
    }

    if (passphraseMode.value === "generate") {
      await clipboard.writeText(passphrase);
      const copyAgain = "Copy Passphrase Again";
      const picked = await vscode.window.showInformationMessage(
        `Encrypted fleet bundle saved to ${targetPath}. The one-time passphrase was copied to your clipboard. Delete the bundle file after importing on the new Primary.`,
        copyAgain,
      );
      if (picked === copyAgain) {
        await clipboard.writeText(passphrase);
      }
    } else {
      void vscode.window.showInformationMessage(
        `Encrypted fleet bundle saved to ${targetPath}. Delete the bundle file after importing on the new Primary.`,
      );
    }
  }

  async function importFleetBundle(): Promise<void> {
    if (!requireServingHost()) {
      return;
    }

    const defaultUri = vscode.Uri.file(
      path.join(os.homedir(), BUNDLE_FILE_NAME),
    );
    const pickedFiles = await vscode.window.showOpenDialog({
      title: "Open Encrypted Podium Fleet Bundle",
      defaultUri,
      canSelectMany: false,
      canSelectFiles: true,
      canSelectFolders: false,
      filters: {
        "Agent Maestro Fleet Bundle": ["am-fleet.json", "json"],
      },
      openLabel: "Import Fleet Bundle",
    });
    const fileUri = pickedFiles?.[0];
    if (!fileUri) {
      return;
    }
    const filePath = requireHostBundleUri(fileUri, "open");

    const stat = await lstat(filePath);
    if (!stat.isFile()) {
      throw new FleetBundleError(
        "invalid_bundle",
        "Selected path is not a regular file.",
      );
    }
    if (stat.size > FLEET_BUNDLE_MAX_BYTES) {
      throw new FleetBundleError(
        "bundle_too_large",
        `Fleet bundle file exceeds the ${FLEET_BUNDLE_MAX_BYTES} byte limit.`,
      );
    }
    const rawText = await readFile(filePath, "utf8");

    const passphrase = await vscode.window.showInputBox({
      title: "Import Podium Fleet Bundle — Passphrase",
      prompt: "Enter the passphrase used to encrypt this .am-fleet.json file.",
      password: true,
      ignoreFocusOut: true,
      validateInput: (value) =>
        value.length > 0 ? undefined : "Enter the bundle passphrase.",
    });
    if (!passphrase) {
      return;
    }

    const report = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Decrypting and importing Podium fleet bundle…",
      },
      async () => {
        const payload = await decryptFleetBundle(rawText, passphrase);
        const entries = [
          ...(payload.sourceNode
            ? [
                {
                  name: payload.sourceNode.name,
                  baseUrl: payload.sourceNode.baseUrl,
                  nodeId: payload.sourceNode.nodeId,
                  enabled: true,
                  privateTunnelId: payload.sourceNode.privateTunnelId,
                  privateTunnelProvider:
                    payload.sourceNode.privateTunnelProvider,
                  apiKey: payload.sourceNode.apiKey,
                },
              ]
            : []),
          ...payload.endpoints,
        ];
        return manager.importFleetEntries(entries, { allowSecrets: true });
      },
    );

    const summaryParts = [
      `Imported with key: ${report.importedCount}`,
      `Imported (needs key): ${report.needsKeyCount}`,
      `Skipped self: ${report.skippedSelfCount}`,
      `Skipped existing: ${report.skippedDuplicateCount}`,
      ...(report.failedCount > 0 ? [`Failed: ${report.failedCount}`] : []),
    ];
    const details = report.items
      .map(
        (item) =>
          `• ${item.name} (${item.baseUrl}): ${item.outcome}${item.message ? ` — ${item.message}` : ""}`,
      )
      .join("\n");

    await vscode.window.showInformationMessage(
      `Podium fleet import complete (${summaryParts.join(", ")}).`,
      {
        modal: true,
        detail: `${details}\n\nNote: Web Push subscriptions are bound to each Primary origin. Re-enable phone notifications on this new Primary and remove old device registrations from the previous Primary.`,
      },
    );
  }

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "agent-maestro.exportFleetBundle",
      createCommandHandler(
        exportFleetBundle,
        "Could not export Podium fleet bundle",
      ),
    ),
    vscode.commands.registerCommand(
      "agent-maestro.importFleetBundle",
      createCommandHandler(
        importFleetBundle,
        "Could not import Podium fleet bundle",
      ),
    ),
  );
}
