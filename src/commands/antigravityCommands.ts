import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

import { ProxyServer } from "../server/ProxyServer";
import { logger } from "../utils/logger";
import {
  BLOCK_END,
  BLOCK_START,
  type EnvVars,
  type PersistPlan,
  applyPlan,
  defaultPlanContext,
  describePlan,
  planPersistence,
  planRemoval,
  planTargets,
  tildify,
} from "../utils/persistEnv";
import { createCommandHandler } from "./commandHandler";

const LOOPBACK_HOST = "127.0.0.1";
const PLACEHOLDER_API_KEY = "Powered by Agent Maestro";
const API_KEY = "GEMINI_API_KEY";
const BASE_URL = "GOOGLE_GEMINI_BASE_URL";
// Set once Agent Maestro has written the user-level system variables, so
// removal never deletes same-named values it did not set. globalState is
// shared across local and remote windows, so the key names the host.
const SYSTEM_VARS_KEY = `antigravityCli.setSystemVars:${os.hostname()}:${process.platform}`;

function getAntigravitySettingsPath(): string {
  return path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json");
}

function baseUrl(port: number): string {
  return `http://${LOOPBACK_HOST}:${port}/api/gemini`;
}

function readDotEnv(file: string): Record<string, string> {
  try {
    const out: Record<string, string> = {};
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      const m = line.match(
        /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/,
      );
      if (m) {
        out[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, "$2");
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** Whether a Gemini CLI `.env` file sets a value the new variables override. */
function overridesGeminiEnvFile(vars: EnvVars): boolean {
  const files = [path.join(os.homedir(), ".gemini", ".env")];
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const root = folder.uri.fsPath;
    files.push(path.join(root, ".gemini", ".env"), path.join(root, ".env"));
  }
  return files.some((f) => {
    const env = readDotEnv(f);
    return [API_KEY, BASE_URL].some(
      (k) => env[k] !== undefined && env[k] !== vars[k],
    );
  });
}

/** Whether a different GEMINI_API_KEY is already set and would be replaced. */
function replacesExistingKey(
  context: vscode.ExtensionContext,
  value: string,
): boolean {
  return [
    process.env[API_KEY],
    context.environmentVariableCollection.get(API_KEY)?.value,
  ].some((v) => v && v !== PLACEHOLDER_API_KEY && v !== value);
}

/** Reads settings.json up front, so a parse error stops before any write. */
function readSettings(settingsPath: string): Record<string, unknown> {
  let settings: Record<string, unknown> = {};
  try {
    settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(
        `Cannot parse ${settingsPath}: ${(error as Error).message}`,
      );
    }
  }
  return settings;
}

function writeSettings(
  settingsPath: string,
  settings: Record<string, unknown>,
): void {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(
    settingsPath,
    `${JSON.stringify({ ...settings, modelProvider: "gemini" }, null, 4)}\n`,
  );
}

function setTerminalEnv(context: vscode.ExtensionContext, vars: EnvVars) {
  // Session only: VS Code's own environment is a snapshot from launch, so
  // new integrated terminals need this until VS Code restarts and picks up
  // the persisted values itself. Persisting it could later mask them.
  const collection = context.environmentVariableCollection;
  collection.persistent = false;
  for (const [k, v] of Object.entries(vars)) {
    collection.replace(k, v);
  }
}

// Only reached on Linux: Windows always has setx and macOS a LaunchAgent.
// Wrapped in the same markers, so Remove finds the pasted lines.
function manualInstructions(vars: EnvVars, maskKey = false): string {
  const exports = Object.entries(vars).map(([k, v]) => {
    const shown =
      maskKey && k === API_KEY && v !== PLACEHOLDER_API_KEY
        ? "<your Agent Maestro LLM API Key>"
        : v;
    return `export ${k}='${shown.replace(/'/g, `'\\''`)}'`;
  });
  return [BLOCK_START, ...exports, BLOCK_END].join("\n");
}

function confirmationDetail(
  context: vscode.ExtensionContext,
  vars: EnvVars,
  plan: PersistPlan,
): string {
  const lines = [
    "Agent Maestro will update:",
    ...[
      tildify(getAntigravitySettingsPath(), os.homedir()),
      ...planTargets(plan, os.homedir()),
    ].map((l) => `• ${l}`),
  ];
  if (process.platform === "darwin") {
    lines.push(
      "",
      'macOS will report the .plist file as a new login item ("Background Items Added").',
    );
  }
  if (replacesExistingKey(context, vars[API_KEY])) {
    lines.push("", `Your existing ${API_KEY} will be replaced.`);
  }
  if (vars[API_KEY] !== PLACEHOLDER_API_KEY) {
    lines.push(
      "",
      "Your Agent Maestro LLM API Key will be stored in plain text in these locations.",
    );
  }
  if (overridesGeminiEnvFile(vars)) {
    lines.push(
      "",
      "Gemini CLI .env settings will be overridden, because environment variables take precedence over .env files.",
    );
  }
  return lines.join("\n");
}

/**
 * Uses the Agent Maestro LLM API Key when set, otherwise the placeholder.
 * An existing GEMINI_API_KEY is replaced after confirmation, never kept, so
 * no other credential can end up in the user environment.
 */
async function chooseApiKey(proxy: ProxyServer): Promise<string | undefined> {
  const { llm, admin } = proxy.getApiKeys();
  const stop = async (message: string, detail: string) => {
    await vscode.window.showWarningMessage(message, { modal: true, detail });
    return undefined;
  };
  const setLlmKey =
    'Run "Agent Maestro: Set LLM API Key" to set a key different from the Admin API Key, then configure Antigravity CLI again.';

  // LLM routes return 503 while either key cannot be read.
  if (llm.status === "locked" || admin.status === "locked") {
    return stop(
      "Agent Maestro cannot read a stored API key.",
      "LLM requests fail until it is readable. Set the key again, then configure Antigravity CLI again.",
    );
  }
  if (llm.status === "unset") {
    if (admin.status === "unset") {
      return PLACEHOLDER_API_KEY;
    }
    // The Admin key also opens LLM routes, but it guards control routes too
    // and must not be copied into the user environment.
    return stop(
      "Agent Maestro requires an LLM API Key for Antigravity CLI.",
      setLlmKey,
    );
  }
  if (admin.status === "set" && admin.value === llm.value) {
    return stop(
      "The Agent Maestro LLM API Key is the same as the Admin API Key.",
      setLlmKey,
    );
  }
  return llm.value;
}

export function registerAntigravityCommands(
  proxy: ProxyServer,
  context: vscode.ExtensionContext,
): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand(
      "agent-maestro.configureAntigravityCli",
      createCommandHandler(async () => {
        const apiKey = await chooseApiKey(proxy);
        if (!apiKey) {
          return;
        }

        const vars = {
          [API_KEY]: apiKey,
          [BASE_URL]: baseUrl(proxy.getStatus().port),
        };
        const plan = planPersistence(vars, defaultPlanContext());
        const settingsPath = getAntigravitySettingsPath();
        const shownSettingsPath = tildify(settingsPath, os.homedir());

        const proceed = "Continue";
        const copy = "Copy Commands";
        const choice =
          plan.edits.length + plan.commands.length > 0
            ? await vscode.window.showWarningMessage(
                "Configure Antigravity CLI to use Agent Maestro?",
                {
                  modal: true,
                  detail: confirmationDetail(context, vars, plan),
                },
                proceed,
              )
            : await vscode.window.showWarningMessage(
                "No existing shell configuration file was found.",
                {
                  modal: true,
                  detail: [
                    "Agent Maestro does not create shell profiles. Create ~/.profile or ~/.bashrc and add these lines:",
                    "",
                    manualInstructions(vars, true),
                    "",
                    `Copy Commands also updates ${shownSettingsPath} and the VS Code terminal environment.`,
                  ].join("\n"),
                },
                copy,
              );
        if (!choice) {
          return;
        }

        // Parse first and write last, so a failed plan changes nothing else.
        const settings = readSettings(settingsPath);
        if (choice === proceed) {
          // Record ownership once a system write has succeeded: a failure
          // before any write must not let Remove delete the user's own
          // values, and a failure after one must keep it removable.
          await applyPlan(plan, undefined, () =>
            context.globalState.update(SYSTEM_VARS_KEY, true),
          );
        }
        writeSettings(settingsPath, settings);
        setTerminalEnv(context, vars);
        logger.info(`Antigravity CLI settings updated: ${settingsPath}`);
        logger.info(
          `Antigravity CLI environment: ${BASE_URL}=${vars[BASE_URL]}`,
        );
        for (const line of describePlan(plan, os.homedir())) {
          logger.info(`Antigravity CLI environment: ${line}`);
        }

        if (choice === copy) {
          await vscode.env.clipboard.writeText(manualInstructions(vars));
          vscode.window.showInformationMessage(
            "Commands copied. Add them to your shell configuration; new VS Code terminals already work.",
          );
          return;
        }
        vscode.window.showInformationMessage(
          'Antigravity CLI configured. Open a new terminal to run agy. To undo, run "Agent Maestro: Remove Antigravity CLI Environment".',
        );
      }, "Failed to configure Antigravity CLI"),
    ),

    vscode.commands.registerCommand(
      "agent-maestro.removeAntigravityCliEnv",
      createCommandHandler(async () => {
        const plan = planRemoval(
          [API_KEY, BASE_URL],
          defaultPlanContext(),
          context.globalState.get<boolean>(SYSTEM_VARS_KEY) === true,
        );
        const targets = planTargets(plan, os.homedir());
        if (targets.length === 0) {
          context.environmentVariableCollection.clear();
          vscode.window.showInformationMessage(
            "No Antigravity CLI environment written by Agent Maestro was found.",
          );
          return;
        }
        const remove = "Remove";
        const choice = await vscode.window.showWarningMessage(
          "Remove the Antigravity CLI environment written by Agent Maestro?",
          {
            modal: true,
            detail: [
              "Agent Maestro will clean up:",
              ...targets.map((l) => `• ${l}`),
            ].join("\n"),
          },
          remove,
        );
        if (choice !== remove) {
          return;
        }

        await applyPlan(plan);
        context.environmentVariableCollection.clear();
        await context.globalState.update(SYSTEM_VARS_KEY, undefined);
        for (const line of describePlan(plan, os.homedir())) {
          logger.info(`Antigravity CLI environment: ${line}`);
        }
        vscode.window.showInformationMessage(
          "Antigravity CLI environment removed. Restart VS Code and any open terminals to apply.",
        );
      }, "Failed to remove Antigravity CLI environment"),
    ),
  ];
}
