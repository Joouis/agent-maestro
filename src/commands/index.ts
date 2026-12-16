import * as vscode from "vscode";

import { ProxyServer } from "../server/ProxyServer";
import { registerAdminApiKeyCommands } from "./adminApiKeyCommands";
import { registerAntigravityCommands } from "./antigravityCommands";
import { registerConfiguratorCommands } from "./configuratorCommands";
import { registerLlmApiKeyCommands } from "./llmApiKeyCommands";
import { registerModelCommands } from "./modelCommands";
import { registerPodiumPhoneCommands } from "./podiumPhoneCommands";
import { registerProxyCommands } from "./proxyCommands";
import { registerWebSearchCommands } from "./webSearchCommands";

export function registerAllCommands(
  context: vscode.ExtensionContext,
  proxy: ProxyServer,
) {
  registerProxyCommands(proxy, context);
  registerConfiguratorCommands(proxy, context);
  registerModelCommands(context);
  registerLlmApiKeyCommands(proxy, context);
  registerAdminApiKeyCommands(proxy, context);
  registerPodiumPhoneCommands(proxy, context);
  registerWebSearchCommands(context);
  context.subscriptions.push(...registerAntigravityCommands(proxy, context));
}
