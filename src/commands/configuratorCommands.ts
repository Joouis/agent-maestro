import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { parse, stringify } from "smol-toml";
import { isDeepStrictEqual } from "util";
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
import { readClientFile, writeClientFile } from "../utils/clientConfigFile";
import {
  GROK_BUILD_MODEL_KEY,
  GROK_BUILD_PLACEHOLDER_API_KEY,
  type GrokBuildConfig,
  buildGrokBuildConfig,
  getGrokBuildConfigPath,
} from "../utils/grokBuildConfig";
import { logger } from "../utils/logger";
import {
  parseDotEnv,
  quoteEnvKey,
  updateEnvFile,
} from "../utils/updateEnvFile";
import {
  type ClientCredential,
  confirmClientSettings,
} from "./clientCredentials";
import { createCommandHandler } from "./commandHandler";

const LOOPBACK_HOST = "127.0.0.1";

export function buildClaudeCodeSettings(options: {
  current: Record<string, unknown>;
  proxyPort: number;
  defaultModelValue: string;
  autoModeModelId?: string;
  credential?: ClientCredential;
}): Record<string, unknown> {
  const { current, proxyPort, defaultModelValue, autoModeModelId } = options;
  const existingEnv =
    current.env &&
    typeof current.env === "object" &&
    !Array.isArray(current.env)
      ? { ...(current.env as Record<string, unknown>) }
      : {};
  const credential = options.credential;
  if (credential?.kind === "write") {
    delete existingEnv.ANTHROPIC_AUTH_TOKEN;
    existingEnv.ANTHROPIC_API_KEY = credential.value;
  } else if (credential?.kind === "external") {
    if (existingEnv.ANTHROPIC_AUTH_TOKEN === "Powered by Agent Maestro") {
      delete existingEnv.ANTHROPIC_AUTH_TOKEN;
    }
  } else {
    if (credential?.kind === "clear") {
      delete existingEnv.ANTHROPIC_API_KEY;
    }
    if (!existingEnv.ANTHROPIC_AUTH_TOKEN && !existingEnv.ANTHROPIC_API_KEY) {
      existingEnv.ANTHROPIC_AUTH_TOKEN = "Powered by Agent Maestro";
    }
  }

  delete existingEnv.ANTHROPIC_SMALL_FAST_MODEL;
  delete existingEnv.CLAUDE_CODE_AUTO_MODE_MODEL;

  return {
    ...current,
    env: {
      ...existingEnv,
      ANTHROPIC_BASE_URL: `http://${LOOPBACK_HOST}:${proxyPort}/api/anthropic`,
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
  credential?: ClientCredential;
}): Record<string, unknown> {
  const { existingConfig, modelId, proxyPort } = options;

  const existingFeatures = asRecord(existingConfig.features);
  const existingProviders = asRecord(existingConfig.model_providers);
  const provider = { ...asRecord(existingProviders["agent-maestro"]) };
  if (options.credential?.kind === "write") {
    // Provider-specific auth sources can take precedence over a bearer token.
    for (const field of [
      "env_key",
      "env_key_instructions",
      "auth",
      "aws",
      "gateway_oauth",
    ]) {
      delete provider[field];
    }
    for (const field of ["http_headers", "env_http_headers"]) {
      if (!provider[field]) {
        continue;
      }
      const headers = { ...asRecord(provider[field]) };
      for (const name of Object.keys(headers)) {
        if (name.toLowerCase() === "authorization") {
          delete headers[name];
        }
      }
      provider[field] = headers;
    }
    provider.experimental_bearer_token = options.credential.value;
  } else if (options.credential?.kind === "clear") {
    delete provider.experimental_bearer_token;
  }

  return {
    ...existingConfig,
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
        ...provider,
        name: "Agent Maestro",
        base_url: `http://${LOOPBACK_HOST}:${proxyPort}/api/openai/v1`,
        wire_api: "responses",
        supports_standalone_web_search: true,
      },
    },
  };
}

export function buildGeminiKeyUpdate(
  credential: ClientCredential,
  source: string | undefined,
  existingKey: string | undefined,
): Record<string, string> {
  if (credential.kind === "external") {
    return {};
  }
  if (credential.kind !== "write") {
    return { GEMINI_API_KEY: '"Powered by Agent Maestro"' };
  }
  // Gemini's dotenv expands both escapes in double quotes. Node's parseEnv can leave \r literal.
  const expandsEscapes =
    /\\[rn]/.test(credential.value) &&
    /^\s*(?:export\s+)?GEMINI_API_KEY\s*=\s*"/m.test(source ?? "");
  return credential.value === existingKey && !expandsEscapes
    ? {}
    : { GEMINI_API_KEY: quoteEnvKey(credential.value) };
}

function readSettings(file: string): Record<string, unknown> | undefined {
  const content = readClientFile(file);
  if (content === undefined) {
    return undefined;
  }
  try {
    const data: unknown = JSON.parse(content);
    if (data && typeof data === "object" && !Array.isArray(data)) {
      return data as Record<string, unknown>;
    }
  } catch {
    // A parser message can contain fragments of a credential.
  }
  throw new Error(
    `Invalid settings in ${file}. Fix the JSON before configuring this client.`,
  );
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
              description: "Shared settings in .claude/settings.json",
              detail:
                "No LLM key is saved here. Supply ANTHROPIC_API_KEY privately if required.",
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

        const project = settingsType.label === "Project Settings";
        const root = project
          ? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
          : os.homedir();
        if (!root) {
          vscode.window.showErrorMessage(
            "Open a workspace to configure project Claude Code settings.",
          );
          return;
        }
        const settingsFile = path.join(root, ".claude", "settings.json");
        const existingSettings = readSettings(settingsFile);
        const existingEnv = asRecord(existingSettings?.env);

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

        const currentAutoModeModel =
          typeof existingEnv.CLAUDE_CODE_AUTO_MODE_MODEL === "string"
            ? existingEnv.CLAUDE_CODE_AUTO_MODE_MODEL
            : undefined;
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

        const plan = await confirmClientSettings(proxy, context.secrets, {
          client: "Claude Code",
          file: settingsFile,
          exists: !!existingSettings,
          existingKey: existingEnv.ANTHROPIC_API_KEY,
          project,
          detail:
            !project && process.env.CLAUDE_CONFIG_DIR
              ? "This command updates the default profile. Check the destination if you use CLAUDE_CONFIG_DIR."
              : undefined,
        });
        if (!plan) {
          return;
        }

        // Re-read and merge under the shared Claude settings lock so a hook
        // installed/removed in Podium while the QuickPick was open is never lost.
        const { existed: fileExists } = await updateClaudeSettingsFile(
          plan.file,
          (current, exists) => {
            const env = asRecord(current.env);
            if (
              exists !== !!existingSettings ||
              env.ANTHROPIC_API_KEY !== existingEnv.ANTHROPIC_API_KEY ||
              env.ANTHROPIC_AUTH_TOKEN !== existingEnv.ANTHROPIC_AUTH_TOKEN
            ) {
              throw new Error(
                "Claude Code credentials changed during setup. Run Configure again.",
              );
            }
            return buildClaudeCodeSettings({
              current,
              proxyPort,
              defaultModelValue,
              autoModeModelId: selectedAutoModeModel.modelId,
              credential: plan.credential,
            });
          },
          { restrictToOwner: plan.credential.kind === "write" },
        );
        await plan.saved();

        // Ensure Claude config exists with primaryApiKey for seamless compatibility
        ensureClaudeConfigExists(project ? undefined : path.dirname(plan.file));

        // Ensure Claude onboarding is marked as complete
        ensureClaudeOnboardingComplete();

        vscode.window.showInformationMessage(
          `Claude Code settings ${fileExists ? "updated" : "created"} successfully! The settings point to Agent Maestro proxy server for Anthropic-compatible API.`,
        );

        logger.info(
          `Claude Code settings ${fileExists ? "updated" : "created"}: ${settingsFile}`,
        );
      }, "Failed to configure Claude Code settings"),
    ),

    vscode.commands.registerCommand(
      "agent-maestro.configureClaudeDesktop",
      createCommandHandler(async () => {
        const configDirectory = getClaudeDesktopConfigDirectory();
        const metadataPath = path.join(configDirectory, "_meta.json");
        const metadata = readSettings(metadataPath);
        const updatedMetadata = updateClaudeDesktopMetadata(metadata ?? {});
        if (!/^[a-zA-Z0-9_-]+$/.test(updatedMetadata.appliedId)) {
          throw new Error("Invalid Claude Desktop configuration identifier.");
        }
        const settingsPath = path.join(
          configDirectory,
          `${updatedMetadata.appliedId}.json`,
        );
        const existingSettings = readSettings(settingsPath);
        const fileExists = !!existingSettings;
        const existingKey = existingSettings?.inferenceGatewayApiKey;
        const plan = await confirmClientSettings(proxy, context.secrets, {
          client: "Claude Desktop",
          file: settingsPath,
          exists: fileExists || !!metadata,
          detail: `This also activates Agent Maestro in ${metadataPath}.`,
          existingKey,
        });
        if (!plan) {
          return;
        }
        const approvedMetadata = path.join(
          path.dirname(plan.file),
          path.basename(metadataPath),
        );
        if (
          !isDeepStrictEqual(readSettings(plan.file), existingSettings) ||
          !isDeepStrictEqual(readSettings(approvedMetadata), metadata)
        ) {
          throw new Error(
            "Claude Desktop settings changed. Run Configure again.",
          );
        }
        const { credential } = plan;
        const key =
          credential.kind === "write"
            ? credential.value
            : credential.kind === "preserve" && typeof existingKey === "string"
              ? existingKey
              : undefined;
        const updatedSettings = {
          ...existingSettings,
          ...createClaudeDesktopGatewayConfig(proxy.getStatus().port, key),
        };
        writeClientFile(
          plan.file,
          JSON.stringify(updatedSettings, null, 2),
          credential.kind === "write" || credential.kind === "clear",
          {
            file: approvedMetadata,
            contents: JSON.stringify(updatedMetadata, null, 2),
          },
        );
        await plan.saved();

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

        const source = readClientFile(codexConfigPath);
        const fileExists = source !== undefined;
        let existingConfig: Record<string, unknown> = {};
        let parseError = false;
        if (fileExists) {
          try {
            existingConfig = parse(source);
          } catch {
            parseError = true;
          }
        }
        const provider = asRecord(
          asRecord(existingConfig.model_providers)["agent-maestro"],
        );
        const plan = await confirmClientSettings(proxy, context.secrets, {
          client: "Codex",
          file: codexConfigPath,
          exists: fileExists,
          existingKey: provider.experimental_bearer_token,
          detail: [
            process.env.CODEX_HOME &&
              "This command updates the default profile. Check the destination if you use CODEX_HOME.",
            parseError &&
              "The existing TOML could not be parsed. Continuing will replace the entire file with a fresh configuration.",
          ]
            .filter(Boolean)
            .join("\n"),
        });
        if (!plan) {
          return;
        }
        const updatedConfig = buildCodexConfig({
          existingConfig,
          modelId: selectedModel.modelId,
          proxyPort,
          credential: plan.credential,
        });
        if (readClientFile(plan.file) !== source) {
          throw new Error("Codex configuration changed. Run Configure again.");
        }
        writeClientFile(
          plan.file,
          stringify(updatedConfig),
          plan.credential.kind === "write" || plan.credential.kind === "clear",
        );
        await plan.saved();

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
        const source = readClientFile(grokConfigPath);
        const fileExists = source !== undefined;
        let existingConfig: GrokBuildConfig = {};
        if (fileExists) {
          try {
            existingConfig = parse(source) as GrokBuildConfig;
          } catch {
            throw new Error(
              `Fix the TOML in ${grokConfigPath} before configuring Grok Build.`,
            );
          }
        }
        const plan = await confirmClientSettings(proxy, context.secrets, {
          client: "Grok Build",
          file: grokConfigPath,
          exists: fileExists,
          existingKey: existingConfig.model?.[GROK_BUILD_MODEL_KEY]?.api_key,
        });
        if (!plan) {
          return;
        }
        const { credential } = plan;
        const updatedConfig = buildGrokBuildConfig({
          existingConfig,
          modelId: selectedModel.modelId,
          baseUrl: `http://${LOOPBACK_HOST}:${proxyPort}/api/openai/v1`,
          configuredApiKey:
            credential.kind === "write"
              ? credential.value
              : credential.kind === "clear"
                ? GROK_BUILD_PLACEHOLDER_API_KEY
                : undefined,
        });
        if (readClientFile(plan.file) !== source) {
          throw new Error(
            "Grok Build configuration changed. Run Configure again.",
          );
        }
        writeClientFile(
          credential.kind === "preserve" && fileExists
            ? fs.realpathSync(plan.file)
            : plan.file,
          stringify(updatedConfig),
          credential.kind === "clear" ||
            updatedConfig.model?.[GROK_BUILD_MODEL_KEY]?.api_key !==
              GROK_BUILD_PLACEHOLDER_API_KEY,
        );
        await plan.saved();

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

        const projectEnv =
          workspaceRootUri &&
          [".gemini/.env", ".env"].find((name) => {
            const file = path.join(workspaceRootUri.fsPath, name);
            return (
              file !== path.join(os.homedir(), ".gemini", ".env") &&
              fs.existsSync(file)
            );
          });

        // Ask user whether to configure user settings or project settings
        const settingsType = await vscode.window.showQuickPick(
          [
            {
              label: "User Settings",
              description:
                "Personal global settings for all projects (~/.gemini/.env)",
              detail: projectEnv
                ? `$(warning) Workspace ${projectEnv} may override user settings. Check it before launching Gemini CLI.`
                : undefined,
            },
            {
              label: "Project Settings",
              description: "Shared settings in .gemini/.env",
              detail:
                "No LLM key is saved here. Supply GEMINI_API_KEY privately if required.",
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

        const project = settingsType.label === "Project Settings";
        const root = project ? workspaceRootUri?.fsPath : os.homedir();
        if (!root) {
          vscode.window.showErrorMessage(
            "Open a workspace to configure project Gemini CLI settings.",
          );
          return;
        }
        const envFilePath = path.join(root, ".gemini", ".env");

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

        const settingsJsonPath = path.join(root, ".gemini", "settings.json");
        const existingSettings = readSettings(settingsJsonPath);
        const source = readClientFile(envFilePath);
        const fileExists = source !== undefined || !!existingSettings;
        const existingKey = parseDotEnv(source ?? "").GEMINI_API_KEY;
        const plan = await confirmClientSettings(proxy, context.secrets, {
          client: "Gemini CLI",
          file: envFilePath,
          exists: fileExists,
          existingKey,
          project,
          detail: `This also updates ${settingsJsonPath}.`,
        });
        if (!plan) {
          return;
        }
        const { credential } = plan;
        const security = asRecord(existingSettings?.security);
        const settingsContent = {
          ...existingSettings,
          security: {
            ...security,
            auth: {
              ...asRecord(security.auth),
              selectedType: "gemini-api-key",
            },
          },
        };
        const approvedSettings = path.join(
          path.dirname(plan.file),
          path.basename(settingsJsonPath),
        );
        if (
          readClientFile(plan.file) !== source ||
          !isDeepStrictEqual(readSettings(approvedSettings), existingSettings)
        ) {
          throw new Error("Gemini configuration changed. Run Configure again.");
        }
        await updateEnvFile(
          plan.file,
          {
            GOOGLE_GEMINI_BASE_URL: `http://${LOOPBACK_HOST}:${proxyPort}/api/gemini`,
            ...buildGeminiKeyUpdate(credential, source, existingKey),
            GEMINI_MODEL: selectedModel.modelId,
            GEMINI_TELEMETRY_ENABLED: "false",
          },
          credential.kind === "preserve" ? ["GEMINI_API_KEY"] : [],
          credential.kind === "write" || credential.kind === "clear",
          {
            file: approvedSettings,
            contents: JSON.stringify(settingsContent, null, 2),
          },
        );
        await plan.saved();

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
