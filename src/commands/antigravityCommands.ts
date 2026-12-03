import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

import { ProxyServer } from "../server/ProxyServer";
import { logger } from "../utils/logger";
import {
  type EnvVars,
  LAUNCH_AGENT_LABEL,
  type PersistPlan,
  amEnvShPath,
  applyPlan,
  defaultPlanContext,
  describePlan,
  planPersistence,
  planRemoval,
} from "../utils/persistEnv";
import { createCommandHandler } from "./commandHandler";

const LOOPBACK_HOST = "127.0.0.1";
const PLACEHOLDER_API_KEY = "Powered by Agent Maestro";
const API_KEY = "GEMINI_API_KEY";
const BASE_URL = "GOOGLE_GEMINI_BASE_URL";
const STATE_KEY = "antigravityCli.persistedEnv";

interface PersistedState {
  port: number;
  keepExistingKey: boolean;
  paths: string[];
}

export function getAntigravitySettingsPath(): string {
  return path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json");
}

function baseUrl(port: number): string {
  return `http://${LOOPBACK_HOST}:${port}/api/gemini`;
}

export function maskKey(key: string): string {
  return key.length <= 10 ? "****" : `${key.slice(0, 4)}…${key.slice(-4)}`;
}

function readEnvShValue(name: string): string | undefined {
  try {
    const text = fs.readFileSync(amEnvShPath(os.homedir()), "utf8");
    const m = text.match(
      new RegExp(`^export ${name}='((?:[^']|'\\\\'')*)'$`, "m"),
    );
    return m?.[1].replace(/'\\''/g, "'");
  } catch {
    return undefined;
  }
}

function findExistingKey(
  context: vscode.ExtensionContext,
): { value: string; source: string } | undefined {
  const candidates: [string | undefined, string][] = [
    [process.env[API_KEY], "process environment"],
    [readEnvShValue(API_KEY), "~/.agent-maestro/env.sh"],
    [
      context.environmentVariableCollection.get(API_KEY)?.value,
      "VS Code terminal environment",
    ],
  ];
  for (const [value, source] of candidates) {
    if (value && value !== PLACEHOLDER_API_KEY) {
      return { value, source };
    }
  }
  return undefined;
}

function mergeSettings(settingsPath: string): void {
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
  settings.modelProvider = "gemini";
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 4)}\n`);
}

function setTerminalEnv(context: vscode.ExtensionContext, vars: EnvVars) {
  const collection = context.environmentVariableCollection;
  collection.persistent = true;
  for (const [k, v] of Object.entries(vars)) {
    collection.replace(k, v);
  }
}

function manualInstructions(vars: EnvVars): string {
  return Object.entries(vars)
    .map(([k, v]) =>
      process.platform === "win32"
        ? `setx ${k} "${v}"`
        : `export ${k}='${v.replace(/'/g, `'\\''`)}'`,
    )
    .join("\n");
}

function plannedPaths(plan: PersistPlan): string[] {
  return plan.edits.map((e) => e.path);
}

function confirmationDetail(
  vars: EnvVars,
  plan: PersistPlan,
  previousBaseUrl: string | undefined,
): string {
  const shown = Object.entries(vars).map(([k, v]) =>
    k === API_KEY && v !== PLACEHOLDER_API_KEY
      ? `  ${k}=${maskKey(v)}`
      : `  ${k}=${v}`,
  );
  const lines = [
    "Agent Maestro will persist these variables for your user account:",
    ...shown,
  ];
  if (previousBaseUrl && previousBaseUrl !== vars[BASE_URL]) {
    lines.push(`  (replaces ${BASE_URL}=${previousBaseUrl})`);
  }
  lines.push("", "Changes:", ...describePlan(plan).map((l) => `  - ${l}`));
  if (process.platform === "darwin") {
    lines.push(
      "",
      `macOS will show a "Background Items Added" notification for the login item ${LAUNCH_AGENT_LABEL}.`,
    );
  }
  if (vars[API_KEY] !== PLACEHOLDER_API_KEY) {
    lines.push(
      "",
      "Your API key will be stored in plain text in these files. Take care if you sync dotfiles.",
    );
  }
  lines.push(
    "",
    "Gemini CLI and Google GenAI SDKs read the same variables and will also use Agent Maestro.",
    'Restart already-open terminals and apps to apply. Undo with "Agent Maestro: Remove Antigravity CLI Environment".',
  );
  return lines.join("\n");
}

async function chooseApiKey(
  context: vscode.ExtensionContext,
  proxy: ProxyServer,
): Promise<{ value: string; keep: boolean } | undefined> {
  const existing = findExistingKey(context);
  if (!existing) {
    return { value: PLACEHOLDER_API_KEY, keep: false };
  }

  const keep = "Keep existing key";
  const replace = "Replace with placeholder";
  const amKeySet = proxy.getLlmApiKey() !== null;
  const choice = await vscode.window.showWarningMessage(
    `An existing ${API_KEY} was found (${maskKey(existing.value)}, from: ${existing.source}).`,
    {
      modal: true,
      detail: [
        "Keep it if it is your Agent Maestro LLM API Key, so agy can authenticate.",
        "Replace it if it is a real Google key, so agy uses Agent Maestro instead.",
        amKeySet
          ? "\nAn Agent Maestro LLM API Key is set: requests with the placeholder will be rejected."
          : "",
      ].join("\n"),
    },
    keep,
    replace,
  );
  if (!choice) {
    return undefined;
  }
  return choice === keep
    ? { value: existing.value, keep: true }
    : { value: PLACEHOLDER_API_KEY, keep: false };
}

/**
 * Rewrites previously persisted variables when the proxy port has changed,
 * limited to the files the user approved last time.
 */
export async function syncAntigravityEnv(
  context: vscode.ExtensionContext,
  port: number,
): Promise<void> {
  const state = context.globalState.get<PersistedState>(STATE_KEY);
  if (!state || state.port === port) {
    return;
  }

  const key = state.keepExistingKey
    ? findExistingKey(context)?.value
    : PLACEHOLDER_API_KEY;
  if (!key) {
    logger.warn(
      "Antigravity CLI environment not updated for the new port: the kept API key was not found. Run Configure Antigravity CLI again.",
    );
    return;
  }

  const vars = { [API_KEY]: key, [BASE_URL]: baseUrl(port) };
  const plan = planPersistence(vars, defaultPlanContext());
  plan.edits = plan.edits.filter((e) => state.paths.includes(e.path));
  try {
    await applyPlan(plan);
    setTerminalEnv(context, vars);
    await context.globalState.update(STATE_KEY, { ...state, port });
    logger.info(`Antigravity CLI environment updated for port ${port}`);
  } catch (error) {
    logger.error("Failed to update Antigravity CLI environment", error);
  }
}

export function registerAntigravityCommands(
  proxy: ProxyServer,
  context: vscode.ExtensionContext,
): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand(
      "agent-maestro.configureAntigravityCli",
      createCommandHandler(async () => {
        const apiKey = await chooseApiKey(context, proxy);
        if (!apiKey) {
          return;
        }

        const port = proxy.getStatus().port;
        const vars = { [API_KEY]: apiKey.value, [BASE_URL]: baseUrl(port) };
        const plan = planPersistence(vars, defaultPlanContext());

        const systemWide = "Continue";
        const terminalsOnly = "VS Code Terminals Only";
        const copy = "Copy Commands";
        const choice =
          plan.edits.length + plan.commands.length > 0
            ? await vscode.window.showWarningMessage(
                "Configure Antigravity CLI to use Agent Maestro?",
                {
                  modal: true,
                  detail: confirmationDetail(vars, plan, process.env[BASE_URL]),
                },
                systemWide,
                terminalsOnly,
              )
            : await vscode.window.showWarningMessage(
                "No existing shell configuration file was found.",
                {
                  modal: true,
                  detail: `Agent Maestro does not create shell profiles. Add these lines to your shell configuration:\n\n${manualInstructions(vars)}`,
                },
                copy,
                terminalsOnly,
              );
        if (!choice) {
          return;
        }

        const settingsPath = getAntigravitySettingsPath();
        mergeSettings(settingsPath);
        logger.info(`Antigravity CLI settings updated: ${settingsPath}`);
        setTerminalEnv(context, vars);

        if (choice === copy) {
          await vscode.env.clipboard.writeText(manualInstructions(vars));
        }

        if (choice !== systemWide) {
          vscode.window.showInformationMessage(
            "Antigravity CLI configured for new VS Code terminals. Open a new terminal and run agy.",
          );
          return;
        }

        await applyPlan(plan);
        await context.globalState.update(STATE_KEY, {
          port,
          keepExistingKey: apiKey.keep,
          paths: plannedPaths(plan),
        } satisfies PersistedState);
        for (const line of describePlan(plan)) {
          logger.info(`Antigravity CLI environment: ${line}`);
        }

        vscode.window.showInformationMessage(
          "Antigravity CLI configured. Restart open terminals and apps, then run agy. New VS Code terminals work now.",
        );
      }, "Failed to configure Antigravity CLI"),
    ),

    vscode.commands.registerCommand(
      "agent-maestro.removeAntigravityCliEnv",
      createCommandHandler(async () => {
        const plan = planRemoval([API_KEY, BASE_URL], defaultPlanContext());
        const changes = describePlan(plan);
        const remove = "Remove";
        const choice = await vscode.window.showWarningMessage(
          "Remove the Antigravity CLI environment written by Agent Maestro?",
          {
            modal: true,
            detail: [
              ...changes.map((l) => `- ${l}`),
              "- Clear the VS Code terminal environment",
              "",
              `${getAntigravitySettingsPath()} is left unchanged.`,
            ].join("\n"),
          },
          remove,
        );
        if (choice !== remove) {
          return;
        }

        await applyPlan(plan);
        context.environmentVariableCollection.clear();
        await context.globalState.update(STATE_KEY, undefined);
        for (const line of changes) {
          logger.info(`Antigravity CLI environment: ${line}`);
        }
        vscode.window.showInformationMessage(
          "Antigravity CLI environment removed. Restart open terminals and apps to apply.",
        );
      }, "Failed to remove Antigravity CLI environment"),
    ),
  ];
}
