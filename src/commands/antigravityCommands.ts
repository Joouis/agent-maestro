import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

import { ProxyServer } from "../server/ProxyServer";
import { logger } from "../utils/logger";
import {
  type EnvVars,
  type PersistPlan,
  applyPlan,
  defaultPlanContext,
  describePlan,
  planPersistence,
  planRemoval,
  planTargets,
} from "../utils/persistEnv";
import { createCommandHandler } from "./commandHandler";

const LOOPBACK_HOST = "127.0.0.1";
const PLACEHOLDER_API_KEY = "Powered by Agent Maestro";
const API_KEY = "GEMINI_API_KEY";
const BASE_URL = "GOOGLE_GEMINI_BASE_URL";
const STATE_KEY = "antigravityCli.persistedEnv";

type KeySource = "agentMaestro" | "placeholder";

interface PersistedState {
  port: number;
  keySource: KeySource;
  paths: string[];
}

function getAntigravitySettingsPath(): string {
  return path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json");
}

function tildify(p: string): string {
  const home = os.homedir();
  return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
}

function baseUrl(port: number): string {
  return `http://${LOOPBACK_HOST}:${port}/api/gemini`;
}

function maskKey(key: string): string {
  return key.length <= 10 ? "****" : `${key.slice(0, 4)}…${key.slice(-4)}`;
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

/** Gemini CLI `.env` files whose values the new variables would override. */
function shadowedGeminiEnvFiles(vars: EnvVars): string[] {
  const files = [path.join(os.homedir(), ".gemini", ".env")];
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (root) {
    files.push(path.join(root, ".gemini", ".env"), path.join(root, ".env"));
  }
  return files.filter((f) => {
    const env = readDotEnv(f);
    return [API_KEY, BASE_URL].some(
      (k) => env[k] !== undefined && env[k] !== vars[k],
    );
  });
}

function findExistingKey(
  context: vscode.ExtensionContext,
): { value: string; source: string } | undefined {
  const candidates: [string | undefined, string][] = [
    [process.env[API_KEY], "process environment"],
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

// Only reached on Linux: Windows always has setx and macOS a LaunchAgent.
function manualInstructions(vars: EnvVars): string {
  return Object.entries(vars)
    .map(([k, v]) => `export ${k}='${v.replace(/'/g, `'\\''`)}'`)
    .join("\n");
}

function plannedPaths(plan: PersistPlan): string[] {
  return plan.edits.map((e) => e.path);
}

function confirmationDetail(
  context: vscode.ExtensionContext,
  vars: EnvVars,
  plan: PersistPlan,
): string {
  const lines = [
    "Agent Maestro will update:",
    ...[
      tildify(getAntigravitySettingsPath()),
      ...planTargets(plan, os.homedir()),
    ].map((l) => `  ${l}`),
  ];
  if (process.platform === "darwin") {
    lines.push(
      "",
      'macOS will report the .plist file as a new login item ("Background Items Added").',
    );
  }
  const existing = findExistingKey(context);
  if (existing && existing.value !== vars[API_KEY]) {
    lines.push(
      "",
      `Your existing ${API_KEY} (${maskKey(existing.value)}, from: ${existing.source}) will be replaced.`,
    );
  }
  if (vars[API_KEY] !== PLACEHOLDER_API_KEY) {
    lines.push(
      "",
      "Your Agent Maestro LLM API Key will be stored in plain text in these locations.",
    );
  }
  const shadowed = shadowedGeminiEnvFiles(vars);
  if (shadowed.length > 0) {
    lines.push(
      "",
      `Gemini CLI settings in ${shadowed.map(tildify).join(", ")} will be overridden, because environment variables take precedence over .env files.`,
    );
  }
  return lines.join("\n");
}

/**
 * Uses the Agent Maestro LLM API Key when set, otherwise the placeholder.
 * An existing GEMINI_API_KEY is replaced after confirmation, never kept, so
 * no other credential can end up in the user environment.
 */
async function chooseApiKey(
  proxy: ProxyServer,
): Promise<{ value: string; source: KeySource } | undefined> {
  const { llm, admin } = proxy.getApiKeys();
  const stop = async (message: string) => {
    await vscode.window.showWarningMessage(message, {
      modal: true,
      detail:
        'Run "Agent Maestro: Set LLM API Key" first, then configure Antigravity CLI again.',
    });
    return undefined;
  };

  if (llm.status !== "set") {
    if (llm.status === "unset" && admin.status === "unset") {
      return { value: PLACEHOLDER_API_KEY, source: "placeholder" };
    }
    // The Admin key also opens LLM routes, but it guards control routes too
    // and must not be copied into the user environment.
    return stop("Agent Maestro requires an LLM API Key for Antigravity CLI.");
  }
  if (admin.status === "set" && admin.value === llm.value) {
    return stop(
      "The Agent Maestro LLM API Key is the same as the Admin API Key.",
    );
  }
  return { value: llm.value, source: "agentMaestro" };
}

/**
 * Rewrites previously persisted variables when the proxy port has changed,
 * limited to the files the user approved last time.
 */
export async function syncAntigravityEnv(
  context: vscode.ExtensionContext,
  proxy: ProxyServer,
): Promise<void> {
  const port = proxy.getStatus().port;
  const state = context.globalState.get<PersistedState>(STATE_KEY);
  if (!state || state.port === port) {
    return;
  }

  const key =
    state.keySource === "agentMaestro"
      ? (proxy.getLlmApiKey() ?? undefined)
      : PLACEHOLDER_API_KEY;
  if (!key) {
    logger.warn(
      "Antigravity CLI environment not updated for the new port: the Agent Maestro LLM API Key is no longer set. Run Configure Antigravity CLI again.",
    );
    return;
  }

  const vars = { [API_KEY]: key, [BASE_URL]: baseUrl(port) };
  // Rewrite exactly what the user approved, not today's detected targets.
  const plan = planPersistence(
    vars,
    defaultPlanContext(),
    state.paths.filter((p) => fs.existsSync(p)),
  );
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
        const apiKey = await chooseApiKey(proxy);
        if (!apiKey) {
          return;
        }

        const port = proxy.getStatus().port;
        const vars = { [API_KEY]: apiKey.value, [BASE_URL]: baseUrl(port) };
        const plan = planPersistence(vars, defaultPlanContext());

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
                    "Agent Maestro does not create shell profiles. Add these lines to your shell configuration:",
                    "",
                    manualInstructions(vars),
                    "",
                    `Copy Commands also updates ${tildify(getAntigravitySettingsPath())} and the VS Code terminal environment.`,
                  ].join("\n"),
                },
                copy,
              );
        if (!choice) {
          return;
        }

        const settingsPath = getAntigravitySettingsPath();
        mergeSettings(settingsPath);
        logger.info(`Antigravity CLI settings updated: ${settingsPath}`);
        setTerminalEnv(context, vars);

        if (choice === copy) {
          await context.globalState.update(STATE_KEY, {
            port,
            keySource: apiKey.source,
            paths: [],
          } satisfies PersistedState);
          await vscode.env.clipboard.writeText(manualInstructions(vars));
          vscode.window.showInformationMessage(
            "Commands copied. Add them to your shell configuration; new VS Code terminals already work.",
          );
          return;
        }

        await applyPlan(plan);
        await context.globalState.update(STATE_KEY, {
          port,
          keySource: apiKey.source,
          paths: plannedPaths(plan),
        } satisfies PersistedState);
        logger.info(
          `Antigravity CLI environment: ${API_KEY}=${vars[API_KEY] === PLACEHOLDER_API_KEY ? PLACEHOLDER_API_KEY : maskKey(vars[API_KEY])}, ${BASE_URL}=${vars[BASE_URL]}`,
        );
        for (const line of describePlan(plan, os.homedir())) {
          logger.info(`Antigravity CLI environment: ${line}`);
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
          context.globalState.get<PersistedState>(STATE_KEY)?.paths,
        );
        const changes = describePlan(plan, os.homedir());
        const remove = "Remove";
        const choice = await vscode.window.showWarningMessage(
          "Remove the Antigravity CLI environment written by Agent Maestro?",
          {
            modal: true,
            detail: [
              "Agent Maestro will clean up:",
              ...[
                ...planTargets(plan, os.homedir()),
                "VS Code terminal environment",
              ].map((l) => `  ${l}`),
              "",
              `${tildify(getAntigravitySettingsPath())} is left unchanged.`,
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
          "Antigravity CLI environment removed. Open a new terminal to apply.",
        );
      }, "Failed to remove Antigravity CLI environment"),
    ),
  ];
}
