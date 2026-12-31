import * as vscode from "vscode";

import { ProxyServer } from "../server/ProxyServer";
import { registerAdminApiKeyCommands } from "./adminApiKeyCommands";
import { registerAntigravityCommands } from "./antigravityCommands";
import { registerConfiguratorCommands } from "./configuratorCommands";
import { registerFleetBundleCommands } from "./fleetBundleCommands";
import { registerLlmApiKeyCommands } from "./llmApiKeyCommands";
import { registerModelCommands } from "./modelCommands";
import { registerPodiumSetupCommands } from "./podiumSetupCommands";
import { registerPrivateTunnelCommands } from "./privateTunnelCommands";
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
  registerPodiumSetupCommands(proxy, context);
  registerPrivateTunnelCommands(proxy, context);
  registerFleetBundleCommands(proxy, context);
  registerWebSearchCommands(context);
  context.subscriptions.push(...registerAntigravityCommands(proxy, context));
}
