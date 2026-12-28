import { createHash } from "crypto";
import * as os from "os";
import * as vscode from "vscode";

import type { ProxyServer } from "../server/ProxyServer";
import type { ApiKeys } from "../server/middleware/authMiddleware";
import { validateLlmApiKey } from "../utils/apiKeys";
import { constantTimeEqual } from "../utils/crypto";

export type ClientCredential =
  | { kind: "write"; value: string }
  | { kind: "clear" | "preserve" | "external" };

export function clientLlmKey({ llm, admin }: ApiKeys): string | undefined {
  if (llm.status === "locked" || admin.status === "locked") {
    throw new Error(
      "Cannot verify API keys. Check VS Code secret storage and try again.",
    );
  }
  if (llm.status === "unset") {
    return undefined;
  }
  const validationError = validateLlmApiKey(llm.value);
  if (validationError) {
    throw new Error(validationError);
  }
  if (admin.status === "set" && constantTimeEqual(llm.value, admin.value)) {
    throw new Error(
      "The LLM and Admin API keys are identical. Set a separate LLM API key before configuring clients.",
    );
  }
  return llm.value;
}

function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

interface ClientSettings {
  client: string;
  file: string;
  exists: boolean;
  existingKey: unknown;
  project?: boolean;
  detail?: string;
}

export async function confirmClientSettings(
  proxy: Pick<ProxyServer, "getApiKeys">,
  secrets: Pick<vscode.SecretStorage, "get" | "store" | "delete">,
  settings: ClientSettings,
): Promise<
  { credential: ClientCredential; saved(): Promise<void> } | undefined
> {
  const { client, file, exists, existingKey, project, detail } = settings;
  const keys = proxy.getApiKeys();
  const key = clientLlmKey(keys);
  // Track ownership per destination without retaining a second copy of the key.
  const marker =
    "clientLlmKey." +
    fingerprint(JSON.stringify([os.hostname(), client, file]));
  let credential: ClientCredential = { kind: "preserve" };
  if (key) {
    credential = project ? { kind: "external" } : { kind: "write", value: key };
  } else if (
    !project &&
    typeof existingKey === "string" &&
    existingKey &&
    (await secrets.get(marker)) === fingerprint(existingKey)
  ) {
    credential = { kind: "clear" };
  }
  if (
    credential.kind !== "write" &&
    credential.kind !== "clear" &&
    keys.admin.status === "set" &&
    existingKey === keys.admin.value
  ) {
    throw new Error(
      "The current client credential matches the Admin API key. Remove it before continuing.",
    );
  }

  if (exists || credential.kind === "write" || detail) {
    const action = exists ? "Update Settings" : "Save Settings";
    const lines = [
      `Agent Maestro will ${exists ? "update" : "create"} ${file}.`,
    ];
    if (detail) {
      lines.push(detail);
    }
    if (credential.kind === "write") {
      lines.push(
        "Your LLM API key will be saved in plain text and replace any existing credentials for this connection.",
      );
    } else if (credential.kind === "clear") {
      lines.push(
        "The LLM API key previously saved by Agent Maestro will be removed.",
      );
    } else if (credential.kind === "external") {
      lines.push(
        "Provide the LLM API key privately when launching the client. Project settings will not include it.",
      );
    }
    const choice = await vscode.window.showWarningMessage(
      `${exists ? "Update" : "Create"} ${client} settings?`,
      { modal: true, detail: lines.join("\n\n") },
      action,
    );
    if (choice !== action) {
      return undefined;
    }
  }
  const latest = proxy.getApiKeys();
  if (
    clientLlmKey(latest) !== key ||
    (latest.admin.status === "set" &&
      latest.admin.value === existingKey &&
      credential.kind === "preserve")
  ) {
    throw new Error("API keys changed during setup. Run Configure again.");
  }
  return {
    credential,
    async saved() {
      try {
        if (credential.kind === "write") {
          await secrets.store(marker, fingerprint(credential.value));
        } else if (credential.kind === "clear") {
          await secrets.delete(marker);
        }
      } catch {
        void vscode.window.showWarningMessage(
          `${client} settings were saved, but Agent Maestro could not record the key change. Check ${file} manually when clearing the key.`,
        );
      }
    },
  };
}
