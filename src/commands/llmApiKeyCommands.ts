import * as vscode from "vscode";

import { ProxyServer } from "../server/ProxyServer";
import { generateApiKey, validateLlmApiKey } from "../utils/apiKeys";
import { LLM_API_KEY_SECRET_KEY } from "../utils/constant";
import { logger } from "../utils/logger";
import { confirmDistinctFromOtherKey } from "./apiKeyPrompts";
import { createCommandHandler } from "./commandHandler";

type Action = "generate" | "enter" | "clear";

export function registerLlmApiKeyCommands(
  proxy: ProxyServer,
  context: vscode.ExtensionContext,
) {
  const disposable = vscode.commands.registerCommand(
    "agent-maestro.setLlmApiKey",
    createCommandHandler(async () => {
      const hasKey = proxy.getApiKeys().llm.status !== "unset";
      const items: (vscode.QuickPickItem & { action: Action })[] = [
        {
          label: "Generate a random key",
          description: "(Recommended)",
          action: "generate",
        },
        { label: "Enter a key manually", action: "enter" },
      ];
      if (hasKey) {
        items.push({ label: "Clear the key", action: "clear" });
      }

      const picked = await vscode.window.showQuickPick(items, {
        title: "Set LLM API Key",
        placeHolder:
          "The LLM API Key grants only LLM routes (/api/anthropic, /api/openai, /api/gemini)",
        ignoreFocusOut: true,
      });
      if (!picked) {
        return;
      }

      if (picked.action === "clear") {
        // Delete from storage first: if that fails, keep enforcing the key
        // rather than leaving memory and storage out of sync.
        try {
          await context.secrets.delete(LLM_API_KEY_SECRET_KEY);
        } catch (error) {
          logger.error(
            "Failed to delete LLM API key from secrets storage:",
            error,
          );
          vscode.window.showErrorMessage(
            "Failed to remove the LLM API key from secure storage. The key is still active.",
          );
          return;
        }
        // Re-read instead of forcing unset: if another window stored a new key
        // after this delete, that newer key must stay in effect.
        await proxy.refreshApiKey("llm");
        const { llm, admin } = proxy.getApiKeys();
        if (llm.status === "locked") {
          vscode.window.showErrorMessage(
            "The LLM API key was deleted, but secure storage could not be read to confirm it. LLM routes return 503 until you set the key again.",
          );
        } else if (llm.status === "set") {
          vscode.window.showWarningMessage(
            "The LLM API key was deleted, but another window has since set a new one. That key is still active.",
          );
        } else {
          vscode.window.showInformationMessage(
            admin.status === "unset"
              ? "LLM API key has been cleared. LLM routes no longer require a key."
              : "LLM API key has been cleared. LLM routes now accept only the Admin API Key.",
          );
        }
        return;
      }

      let key: string;
      if (picked.action === "generate") {
        key = generateApiKey();
      } else {
        const input = await vscode.window.showInputBox({
          title: "Set LLM API Key",
          prompt:
            "Enter an LLM API key using printable ASCII characters with no spaces.",
          placeHolder: "Enter your LLM API key",
          password: true,
          ignoreFocusOut: true,
          validateInput: validateLlmApiKey,
        });
        if (input === undefined) {
          return;
        }
        key = input;
      }

      const adminKey = proxy.getApiKeys().admin;
      if (
        !(await confirmDistinctFromOtherKey(
          key,
          adminKey.status === "set" ? adminKey.value : null,
        ))
      ) {
        return;
      }

      if (picked.action === "generate") {
        try {
          await vscode.env.clipboard.writeText(key);
        } catch (error) {
          logger.error(
            "Failed to copy generated LLM API key to clipboard:",
            error,
          );
          vscode.window.showErrorMessage(
            "Failed to copy the generated LLM API key to the clipboard. Your existing key was not changed.",
          );
          return;
        }
      }

      proxy.setLlmApiKey(key);
      let persisted = true;
      try {
        await context.secrets.store(LLM_API_KEY_SECRET_KEY, key);
      } catch (error) {
        persisted = false;
        logger.error("Failed to store LLM API key in secrets storage:", error);
        vscode.window.showWarningMessage(
          "LLM API key set for this session, but failed to save to secure storage. The key will not persist after restart.",
        );
      }

      if (picked.action === "generate") {
        const copy = "Copy Again";
        const choice = await vscode.window.showInformationMessage(
          "A new LLM API key was generated and copied to the clipboard. It will not be shown again; generate a new one if it is lost.",
          copy,
        );
        if (choice === copy) {
          await vscode.env.clipboard.writeText(key);
        }
      } else if (persisted) {
        vscode.window.showInformationMessage(
          "LLM API key has been set. All LLM API requests now require authentication.",
        );
      }
    }, "Failed to set LLM API key"),
  );

  context.subscriptions.push(disposable);
}
