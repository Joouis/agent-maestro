import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { parse, stringify } from "smol-toml";
import * as vscode from "vscode";

import { updateClaudeSettingsFile } from "../agents/drivers/claudeHookConfig";
import { ProxyServer } from "../server/ProxyServer";
import { getChatModelsQuickPickItems } from "../utils/chatModels";
import { withClaudeCode1mSuffix } from "../utils/claude";
import {
  ensureClaudeConfigExists,
  ensureClaudeOnboardingComplete,
} from "../utils/claude";
import {
  createClaudeDesktopGatewayConfig,
  getClaudeDesktopConfigDirectory,
  updateClaudeDesktopMetadata,
} from "../utils/claudeDesktop";
import {
  GROK_BUILD_MODEL_KEY,
  GROK_BUILD_PLACEHOLDER_API_KEY,
  type GrokBuildConfig,
  buildGrokBuildConfig,
  getGrokBuildConfigPath,
} from "../utils/grokBuildConfig";
import { logger } from "../utils/logger";
import { updateEnvFile } from "../utils/updateEnvFile";
import { createCommandHandler } from "./commandHandler";

const LOOPBACK_HOST = "127.0.0.1";
const LEGACY_CLAUDE_AUTOCOMPACT_PCT_DEFAULT = "85";

export function buildClaudeCodeSettings(options: {
  current: Record<string, unknown>;
  proxyPort: number;
  defaultModelValue: string;
  autoModeModelId?: string;
}): Record<string, unknown> {
  const { current, proxyPort, defaultModelValue, autoModeModelId } = options;
  const existingEnv =
    current.env &&
    typeof current.env === "object" &&
    !Array.isArray(current.env)
      ? { ...(current.env as Record<string, unknown>) }
      : {};
  const currentToken =
    typeof existingEnv.ANTHROPIC_AUTH_TOKEN === "string"
      ? existingEnv.ANTHROPIC_AUTH_TOKEN
      : undefined;
  const authToken = currentToken ? currentToken : "Powered by Agent Maestro";

  // Remove legacy configurator overrides when rewriting settings. Preserve
  // user-customized CLAUDE_AUTOCOMPACT_PCT_OVERRIDE values other than the
  // old "85" default that earlier versions wrote when unset.
  delete existingEnv.ANTHROPIC_SMALL_FAST_MODEL;
  delete existingEnv.CLAUDE_CODE_AUTO_MODE_MODEL;
  delete existingEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  if (
    existingEnv.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE ===
    LEGACY_CLAUDE_AUTOCOMPACT_PCT_DEFAULT
  ) {
    delete existingEnv.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE;
  }

  return {
    ...current,
    env: {
      ...existingEnv,
      ANTHROPIC_BASE_URL: `http://${LOOPBACK_HOST}:${proxyPort}/api/anthropic`,
      ANTHROPIC_AUTH_TOKEN: authToken,
      ANTHROPIC_MODEL: defaultModelValue,
      ...(autoModeModelId
        ? {
            CLAUDE_CODE_AUTO_MODE_MODEL: autoModeModelId,
          }
        : {}),
      // The proxy cannot forward the server-side classifier's safeguards field, so keep auto mode classifier requests on the client.
      CLAUDE_CODE_AUTO_MODE_SERVER: "0",
      // Equivalent of setting `DISABLE_AUTOUPDATER`, `DISABLE_BUG_COMMAND`, `DISABLE_ERROR_REPORTING`, and `DISABLE_TELEMETRY` to true
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      // Disable the x-anthropic-billing-header (CCH) which can break prompt caching on non-Anthropic LLM gateways
      CLAUDE_CODE_ATTRIBUTION_HEADER: "0",
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function buildCodexConfig(options: {
  existingConfig: Record<string, unknown>;
  modelId: string;
  proxyPort: number;
}): Record<string, unknown> {
  const { existingConfig, modelId, proxyPort } = options;
  const restConfig = { ...existingConfig };
  // Clear top-level model_context_window so Codex uses its built-in defaults.
  delete restConfig.model_context_window;

  const existingFeatures = asRecord(existingConfig.features);
  const existingProviders = asRecord(existingConfig.model_providers);
  const existingAgentMaestroProvider = asRecord(
    existingProviders["agent-maestro"],
  );

  return {
    ...restConfig,
    model: modelId,
    model_provider: "agent-maestro",
    web_search: existingConfig.web_search === "disabled" ? "disabled" : "live",
    features: {
      ...existingFeatures,
      standalone_web_search: true,
    },
    model_providers: {
      ...existingProviders,
      "agent-maestro": {
        ...existingAgentMaestroProvider,
        name: "Agent Maestro",
        base_url: `http://${LOOPBACK_HOST}:${proxyPort}/api/openai/v1`,
        wire_api: "responses",
        supports_standalone_web_search: true,
      },
    },
  };
}

function writeGrokBuildConfig(
  configPath: string,
  contents: string,
  restrictToOwner: boolean,
): void {
  const flags =
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC;
  const fd = fs.openSync(configPath, flags, restrictToOwner ? 0o600 : 0o644);
  try {
    if (restrictToOwner) {
      fs.fchmodSync(fd, 0o600);
    }
    fs.writeFileSync(fd, contents);
  } finally {
    fs.closeSync(fd);
  }
}

export function registerConfiguratorCommands(
  proxy: ProxyServer,
  context: vscode.ExtensionContext,
) {
  const disposables = [
    vscode.commands.registerCommand(
      "agent-maestro.configureClaudeCode",
      createCommandHandler(async () => {
        // Ask user whether to configure user settings or project settings
        const settingsType = await vscode.window.showQuickPick(
          [
            {
              label: "User Settings",
              description:
                "Personal global settings for all projects (~/.claude/settings.json)",
            },
            {
              label: "Project Settings",
              description:
                "Team-shared project settings in source control (.claude/settings.json)",
            },
          ],
          {
            title: "Configure Claude Code Settings",
            placeHolder: "Choose where to save Claude Code settings",
          },
        );

        if (!settingsType) {
          return;
        }

        let claudeDir: vscode.Uri;
        let settingsFile: vscode.Uri;

        if (settingsType.label === "User Settings") {
          // Use user's home directory
          const homePath = os.homedir();
          claudeDir = vscode.Uri.file(homePath).with({
            path: homePath + "/.claude",
          });
          settingsFile = vscode.Uri.joinPath(claudeDir, "settings.json");
        } else {
          // Use project directory
          const workspaceRoot =
            vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
          if (!workspaceRoot) {
            vscode.window.showErrorMessage(
              "No workspace folder found. Please open a workspace to configure project Claude Code settings.",
            );
            return;
          }

          claudeDir = vscode.Uri.joinPath(
            vscode.Uri.file(workspaceRoot),
            ".claude",
          );
          settingsFile = vscode.Uri.joinPath(claudeDir, "settings.json");
        }

        // Check if settings file exists and confirm override
        let existingSettings: any = {};
        let fileExists = false;
        try {
          const settingsContent =
            await vscode.workspace.fs.readFile(settingsFile);
          existingSettings = JSON.parse(settingsContent.toString());
          fileExists = true;

          const shouldOverride = await vscode.window.showQuickPick(
            ["Yes", "No"],
            {
              title: "Claude Code Settings Found",
              placeHolder:
                "Settings file already exists. Do you want to update it?",
            },
          );

          if (shouldOverride !== "Yes") {
            return;
          }
        } catch (error) {
          // File doesn't exist, continue with creation
        }

        const modelOptions = await getChatModelsQuickPickItems({
          priorityFamily: "claude",
        });

        if (modelOptions.length === 0) {
          vscode.window.showErrorMessage(
            "No chat models are currently available from the VS Code Language Model API.",
          );
          return;
        }

        const selectedDefaultModel = await vscode.window.showQuickPick(
          modelOptions,
          {
            title: "Select default model (ANTHROPIC_MODEL)",
            placeHolder: "Name of default model to use",
          },
        );

        if (!selectedDefaultModel?.modelId) {
          return;
        }

        const currentAutoModeModel: string | undefined =
          existingSettings?.env?.CLAUDE_CODE_AUTO_MODE_MODEL;
        const selectedAutoModeModel = await vscode.window.showQuickPick(
          [
            ...(currentAutoModeModel
              ? [
                  {
                    label: "Keep current",
                    description: currentAutoModeModel,
                    modelId: currentAutoModeModel,
                  },
                ]
              : []),
            {
              label: "Skip",
              description: "Let Claude Code choose the auto mode model",
              modelId: undefined,
            },
            ...modelOptions,
          ],
          {
            title:
              "Select auto mode classifier model (CLAUDE_CODE_AUTO_MODE_MODEL, optional)",
            placeHolder:
              "Model used by the client-side auto mode classifier (Claude Code 2.1.301+)",
          },
        );

        if (!selectedAutoModeModel) {
          return;
        }

        const proxyPort = proxy.getStatus().port;
        const defaultModelValue = withClaudeCode1mSuffix(
          selectedDefaultModel.modelId,
          selectedDefaultModel.maxInputTokens,
        );

        // Re-read and merge under the shared Claude settings lock so a hook
        // installed/removed in Podium while the QuickPick was open is never lost.
        const { existed } = await updateClaudeSettingsFile(
          settingsFile.fsPath,
          (current) =>
            buildClaudeCodeSettings({
              current,
              proxyPort,
              defaultModelValue,
              autoModeModelId: selectedAutoModeModel.modelId,
            }),
        );
        fileExists = existed;

        // Ensure Claude config exists with primaryApiKey for seamless compatibility
        ensureClaudeConfigExists();

        // Ensure Claude onboarding is marked as complete
        ensureClaudeOnboardingComplete();

        vscode.window.showInformationMessage(
          `Claude Code settings ${fileExists ? "updated" : "created"} successfully! The settings point to Agent Maestro proxy server for Anthropic-compatible API.`,
        );

        logger.info(
          `Claude Code settings ${fileExists ? "updated" : "created"}: ${settingsFile.fsPath}`,
        );
      }, "Failed to configure Claude Code settings"),
    ),

    vscode.commands.registerCommand(
      "agent-maestro.configureClaudeDesktop",
      createCommandHandler(async () => {
        const configDirectory = getClaudeDesktopConfigDirectory();
        const metadataPath = path.join(configDirectory, "_meta.json");
        let metadata: {
          appliedId?: string;
          entries?: Array<{ id: string; name: string }>;
        } = {};

        try {
          metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            vscode.window.showErrorMessage(
              `Failed to read Claude Desktop metadata: ${(error as Error).message}`,
            );
            return;
          }
        }

        const updatedMetadata = updateClaudeDesktopMetadata(metadata);
        const settingsPath = path.join(
          configDirectory,
          `${updatedMetadata.appliedId}.json`,
        );
        let existingSettings: Record<string, unknown> = {};
        let fileExists = false;

        try {
          existingSettings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
          fileExists = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            vscode.window.showErrorMessage(
              `Failed to read Claude Desktop settings: ${(error as Error).message}`,
            );
            return;
          }
        }

        if (fileExists) {
          const shouldOverride = await vscode.window.showQuickPick(
            ["Yes", "No"],
            {
              title: "Claude Desktop Settings Found",
              placeHolder:
                "Settings already exist for Agent Maestro. Do you want to update them?",
            },
          );

          if (shouldOverride !== "Yes") {
            return;
          }
        }

        const proxyPort = proxy.getStatus().port;
        const updatedSettings = {
          ...existingSettings,
          ...createClaudeDesktopGatewayConfig(proxyPort),
        };

        fs.mkdirSync(configDirectory, { recursive: true });
        fs.writeFileSync(
          settingsPath,
          JSON.stringify(updatedSettings, null, 2),
        );
        fs.writeFileSync(
          metadataPath,
          JSON.stringify(updatedMetadata, null, 2),
        );

        vscode.window.showInformationMessage(
          `Claude Desktop settings ${fileExists ? "updated" : "created"} successfully! Fully quit and reopen Claude Desktop to apply the Agent Maestro proxy configuration.`,
        );
        logger.info(
          `Claude Desktop settings ${fileExists ? "updated" : "created"}: ${settingsPath}`,
        );
      }, "Failed to configure Claude Desktop settings"),
    ),

    vscode.commands.registerCommand(
      "agent-maestro.configureCodex",
      createCommandHandler(async () => {
        const codexConfigPath = path.join(
          os.homedir(),
          ".codex",
          "config.toml",
        );

        // Try to read existing config
        let existingConfig: any = {};
        let fileExists = false;
        let parseError = false;

        try {
          fs.accessSync(codexConfigPath);
          fileExists = true;

          try {
            existingConfig = parse(fs.readFileSync(codexConfigPath, "utf-8"));
          } catch (error) {
            parseError = true;
            logger.warn(
              `Failed to parse existing Codex config: ${error instanceof Error ? error.message : String(error)}`,
            );
          }

          // Prompt user to confirm update
          const prompt = parseError
            ? "Failed to load existing config file. Do you want to create a fresh configuration?"
            : "Config file already exists. Do you want to update it?";

          const shouldOverride = await vscode.window.showQuickPick(
            ["Yes", "No"],
            {
              title: "Codex Configuration Found",
              placeHolder: prompt,
            },
          );

          if (shouldOverride !== "Yes") {
            return;
          }

          // Reset to empty config if parse failed
          if (parseError) {
            existingConfig = {};
          }
        } catch (error) {
          // File doesn't exist, continue with creation
        }

        const modelOptions = await getChatModelsQuickPickItems({
          recommendedModelId: "gpt-5.5",
          priorityFamily: "openai",
        });

        if (modelOptions.length === 0) {
          vscode.window.showErrorMessage(
            "No chat models are currently available from the VS Code Language Model API.",
          );
          return;
        }

        const selectedModel = await vscode.window.showQuickPick(modelOptions, {
          title: "Select model",
          placeHolder: "Choose which model to use with Codex",
        });

        if (!selectedModel?.modelId) {
          return;
        }

        const proxyPort = proxy.getStatus().port;

        // Build updated config by merging with existing config
        const updatedConfig = buildCodexConfig({
          existingConfig,
          modelId: selectedModel.modelId,
          proxyPort,
        });

        // Ensure .codex directory exists
        const codexDir = path.dirname(codexConfigPath);

        try {
          fs.mkdirSync(codexDir, { recursive: true });
        } catch (error) {
          // Directory might already exist, ignore error
        }

        // Write config file using smol-toml stringify
        fs.writeFileSync(codexConfigPath, stringify(updatedConfig));

        vscode.window.showInformationMessage(
          `Codex configuration ${fileExists ? "updated" : "created"} successfully! The configuration points to Agent Maestro proxy server for OpenAI-compatible API.`,
        );

        logger.info(
          `Codex configuration ${fileExists ? "updated" : "created"}: ${codexConfigPath}`,
        );

        // Ask user if they want to reload window to make Codex configuration take effect
        const shouldReload = await vscode.window.showQuickPick(["Yes", "No"], {
          title: "Reload Window",
          placeHolder:
            "Reload VS Code window to apply Codex configuration changes?",
        });

        if (shouldReload === "Yes") {
          await vscode.commands.executeCommand("workbench.action.reloadWindow");
        }
      }, "Failed to configure Codex settings"),
    ),

    vscode.commands.registerCommand(
      "agent-maestro.configureGrokBuild",
      createCommandHandler(async () => {
        const grokConfigPath = getGrokBuildConfigPath();

        let existingConfig: GrokBuildConfig = {};
        let fileExists = false;

        try {
          fs.accessSync(grokConfigPath);
          fileExists = true;

          try {
            existingConfig = parse(
              fs.readFileSync(grokConfigPath, "utf-8"),
            ) as GrokBuildConfig;
          } catch (error) {
            logger.warn(
              `Failed to parse existing Grok Build config: ${error instanceof Error ? error.message : String(error)}`,
            );
            vscode.window.showErrorMessage(
              `Grok Build config at ${grokConfigPath} could not be parsed. Fix the file before configuring Agent Maestro so existing settings are preserved.`,
            );
            return;
          }

          const shouldOverride = await vscode.window.showQuickPick(
            ["Yes", "No"],
            {
              title: "Grok Build Configuration Found",
              placeHolder:
                "Config file already exists. Do you want to update it?",
            },
          );

          if (shouldOverride !== "Yes") {
            return;
          }
        } catch (error) {
          // File doesn't exist, continue with creation
        }

        const modelOptions = await getChatModelsQuickPickItems({
          priorityFamily: "grok",
        });

        if (modelOptions.length === 0) {
          vscode.window.showErrorMessage(
            "No chat models are currently available from the VS Code Language Model API.",
          );
          return;
        }

        const selectedModel = await vscode.window.showQuickPick(modelOptions, {
          title: "Select model",
          placeHolder: "Choose which model to use with Grok Build",
        });

        if (!selectedModel?.modelId) {
          return;
        }

        const proxyPort = proxy.getStatus().port;
        const { llm, admin } = proxy.getApiKeys();
        if (admin.status === "locked" || llm.status === "locked") {
          vscode.window.showErrorMessage(
            "Could not verify the stored API keys. Check VS Code secret storage before configuring Grok Build.",
          );
          return;
        }
        const updatedConfig = buildGrokBuildConfig({
          existingConfig,
          modelId: selectedModel.modelId,
          baseUrl: `http://${LOOPBACK_HOST}:${proxyPort}/api/openai/v1`,
          configuredApiKey: llm.status === "set" ? llm.value : null,
        });

        const writtenApiKey =
          updatedConfig.model?.[GROK_BUILD_MODEL_KEY]?.api_key;
        if (admin.status === "set" && writtenApiKey === admin.value) {
          vscode.window.showErrorMessage(
            "Grok Build cannot store the Admin API Key. Set a separate LLM API Key and try again.",
          );
          return;
        }
        const grokDir = path.dirname(grokConfigPath);

        try {
          fs.mkdirSync(grokDir, { recursive: true });
        } catch (error) {
          // Directory might already exist, ignore error
        }

        const restrictsConfigFile =
          typeof writtenApiKey === "string" &&
          writtenApiKey !== GROK_BUILD_PLACEHOLDER_API_KEY;
        writeGrokBuildConfig(
          grokConfigPath,
          stringify(updatedConfig),
          restrictsConfigFile,
        );

        vscode.window.showInformationMessage(
          `Grok Build configuration ${fileExists ? "updated" : "created"} successfully! Start a new Grok Build session to use the Agent Maestro model.`,
        );

        logger.info(
          `Grok Build configuration ${fileExists ? "updated" : "created"}: ${grokConfigPath}`,
        );
      }, "Failed to configure Grok Build settings"),
    ),

    vscode.commands.registerCommand(
      "agent-maestro.configureGeminiCli",
      createCommandHandler(async () => {
        const workspaceRootUri = vscode.workspace.workspaceFolders?.[0]?.uri;

        let projectEnvExists = false;
        if (workspaceRootUri) {
          try {
            const envUri = vscode.Uri.joinPath(workspaceRootUri, ".env");
            await vscode.workspace.fs.stat(envUri);
            projectEnvExists = true;
          } catch (error) {
            // .env doesn't exist
          }
        }

        // Ask user whether to configure user settings or project settings
        const settingsType = await vscode.window.showQuickPick(
          [
            {
              label: "Project Settings",
              description:
                "Team-shared project settings in source control (.gemini/.env)",
            },
            {
              label: "User Settings",
              description:
                "Personal global settings for all projects (~/.gemini/.env)",
              detail: projectEnvExists
                ? "$(warning) Note: A .env file exists at workspace root. Gemini CLI will prioritize it over user settings."
                : undefined,
            },
          ],
          {
            title: "Configure Gemini CLI Settings",
            placeHolder: "Choose where to save Gemini CLI settings",
          },
        );

        if (!settingsType) {
          return;
        }

        let envFilePath: string;

        if (settingsType.label === "User Settings") {
          // Use user's home directory
          envFilePath = path.join(os.homedir(), ".gemini", ".env");
        } else {
          // Use project directory
          if (!workspaceRootUri) {
            vscode.window.showErrorMessage(
              "No workspace folder found. Please open a workspace to configure project Gemini CLI settings.",
            );
            return;
          }

          envFilePath = path.join(workspaceRootUri.fsPath, ".gemini", ".env");
        }

        // Check if .env file exists and confirm override
        let fileExists = false;
        try {
          fs.accessSync(envFilePath);
          fileExists = true;

          const shouldOverride = await vscode.window.showQuickPick(
            ["Yes", "No"],
            {
              title: "Gemini CLI Settings Found",
              placeHolder:
                ".env file already exists. Do you want to update it?",
            },
          );

          if (shouldOverride !== "Yes") {
            return;
          }
        } catch (error) {
          // File doesn't exist, continue with creation
        }

        const modelOptions = await getChatModelsQuickPickItems({
          recommendedModelId: "gemini-3.5-flash",
          priorityFamily: "gemini",
        });

        if (modelOptions.length === 0) {
          vscode.window.showErrorMessage(
            "No chat models are currently available from the VS Code Language Model API.",
          );
          return;
        }

        const selectedModel = await vscode.window.showQuickPick(modelOptions, {
          title: "Select model",
          placeHolder: "Choose which model to use with Gemini CLI",
        });

        if (!selectedModel?.modelId) {
          return;
        }

        const proxyPort = proxy.getStatus().port;

        // Update .env file with the three required variables
        await updateEnvFile(
          envFilePath,
          {
            GOOGLE_GEMINI_BASE_URL: `http://${LOOPBACK_HOST}:${proxyPort}/api/gemini`,
            GEMINI_API_KEY: '"Powered by Agent Maestro"',
            GEMINI_MODEL: selectedModel.modelId,
            GEMINI_TELEMETRY_ENABLED: "false",
          },
          ["GEMINI_API_KEY"], // Preserve existing GEMINI_API_KEY if it exists
        );

        // Create or update settings.json to skip auth selection on first launch
        const geminiDir = path.dirname(envFilePath);
        const settingsJsonPath = path.join(geminiDir, "settings.json");

        let settingsContent = {
          security: {
            auth: {
              selectedType: "gemini-api-key",
            },
          },
        };

        try {
          const existingSettingsContent = fs.readFileSync(
            settingsJsonPath,
            "utf8",
          );
          const existingSettings = JSON.parse(existingSettingsContent);

          // Preserve existing settings and update selectedType
          settingsContent = {
            ...existingSettings,
            security: {
              ...existingSettings?.security,
              auth: {
                ...existingSettings?.security?.auth,
                selectedType: "gemini-api-key",
              },
            },
          };
        } catch (error) {
          // File doesn't exist, use default settings
        }

        fs.writeFileSync(
          settingsJsonPath,
          JSON.stringify(settingsContent, null, 2),
        );

        vscode.window.showInformationMessage(
          `Gemini CLI settings ${fileExists ? "updated" : "created"} successfully! The settings point to Agent Maestro proxy server for Gemini-compatible API.`,
        );

        logger.info(
          `Gemini CLI settings ${fileExists ? "updated" : "created"}: ${envFilePath}`,
        );
        logger.info(`Gemini CLI settings.json created: ${settingsJsonPath}`);
      }, "Failed to configure Gemini CLI settings"),
    ),
  ];

  context.subscriptions.push(...disposables);
}
