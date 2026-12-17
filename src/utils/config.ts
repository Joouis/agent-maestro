import * as vscode from "vscode";

export interface AgentMaestroConfiguration {
  proxyServerPort: number;
  multiEndpoint: boolean;
  allowOutsideWorkspaceAccess: boolean;
  fallbackModelId: string;
  proxyServerCorsOrigins: string[];
  codexHome: string;
  claudeHome: string;
  copilotHome: string;
  agyHome: string;
}

/**
 * Configuration keys used in VS Code workspace configuration
 */
export const CONFIG_KEYS = {
  PROXY_SERVER_PORT: "agent-maestro.proxyServerPort",
  MULTI_ENDPOINT: "agent-maestro.experimental.multiEndpoint",
  ALLOW_OUTSIDE_WORKSPACE_ACCESS: "agent-maestro.allowOutsideWorkspaceAccess",
  FALLBACK_MODEL_ID: "agent-maestro.fallbackModelId",
  PROXY_SERVER_CORS_ORIGINS: "agent-maestro.proxyServerCorsOrigins",
  CODEX_HOME: "agent-maestro.codexHome",
  CLAUDE_HOME: "agent-maestro.claudeHome",
  COPILOT_HOME: "agent-maestro.copilotHome",
  AGY_HOME: "agent-maestro.agyHome",
} as const;

/**
 * Default configuration values
 */
export const DEFAULT_CONFIG: AgentMaestroConfiguration = {
  proxyServerPort: 23333,
  multiEndpoint: false,
  allowOutsideWorkspaceAccess: false,
  fallbackModelId: "",
  proxyServerCorsOrigins: [],
  codexHome: "",
  claudeHome: "",
  copilotHome: "",
  agyHome: "",
};

/**
 * Reads the current configuration from VS Code workspace settings
 */
export const readConfiguration = (): AgentMaestroConfiguration => {
  const config = vscode.workspace.getConfiguration();

  return {
    multiEndpoint: config.get<boolean>(
      CONFIG_KEYS.MULTI_ENDPOINT,
      DEFAULT_CONFIG.multiEndpoint,
    ),
    proxyServerPort: config.get<number>(
      CONFIG_KEYS.PROXY_SERVER_PORT,
      DEFAULT_CONFIG.proxyServerPort,
    ),
    allowOutsideWorkspaceAccess: config.get<boolean>(
      CONFIG_KEYS.ALLOW_OUTSIDE_WORKSPACE_ACCESS,
      DEFAULT_CONFIG.allowOutsideWorkspaceAccess,
    ),
    fallbackModelId: config.get<string>(
      CONFIG_KEYS.FALLBACK_MODEL_ID,
      DEFAULT_CONFIG.fallbackModelId,
    ),
    proxyServerCorsOrigins: config.get<string[]>(
      CONFIG_KEYS.PROXY_SERVER_CORS_ORIGINS,
      DEFAULT_CONFIG.proxyServerCorsOrigins,
    ),
    codexHome: config.get<string>(
      CONFIG_KEYS.CODEX_HOME,
      DEFAULT_CONFIG.codexHome,
    ),
    claudeHome: config.get<string>(
      CONFIG_KEYS.CLAUDE_HOME,
      DEFAULT_CONFIG.claudeHome,
    ),
    copilotHome: config.get<string>(
      CONFIG_KEYS.COPILOT_HOME,
      DEFAULT_CONFIG.copilotHome,
    ),
    agyHome: config.get<string>(CONFIG_KEYS.AGY_HOME, DEFAULT_CONFIG.agyHome),
  };
};
