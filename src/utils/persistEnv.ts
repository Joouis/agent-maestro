import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { promisify } from "util";

import { writeClientFile } from "./clientConfigFile";

export type EnvVars = Record<string, string>;

export const BLOCK_START = "# >>> agent-maestro >>>";
export const BLOCK_END = "# <<< agent-maestro <<<";
const LAUNCH_AGENT_LABEL = "com.agent-maestro.env";

/**
 * `block` upserts a marked block into a file the user already owns.
 * `create` writes a whole file that Agent Maestro owns.
 */
export interface FileEdit {
  path: string;
  action: "block" | "create";
  content: string;
}

export interface CommandStep {
  file: string;
  args: string[];
  /** Shown to the user instead of `args`, which may contain secrets. */
  display: string;
  ignoreFailure?: boolean;
}

export interface PersistPlan {
  edits: FileEdit[];
  commands: CommandStep[];
}

export interface PlanContext {
  platform: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
  uid?: number;
  exists: (p: string) => boolean;
}

export function defaultPlanContext(): PlanContext {
  return {
    platform: process.platform,
    home: os.homedir(),
    env: process.env,
    uid: process.getuid?.(),
    exists: (p) => fs.existsSync(p),
  };
}

export function launchAgentPath(home: string): string {
  return path.join(
    home,
    "Library",
    "LaunchAgents",
    `${LAUNCH_AGENT_LABEL}.plist`,
  );
}

function xdgConfig(ctx: PlanContext): string {
  return ctx.env.XDG_CONFIG_HOME || path.join(ctx.home, ".config");
}

const shQuote = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
const fishQuote = (v: string) => `'${v.replace(/[\\']/g, (c) => `\\${c}`)}'`;
const psQuote = (v: string) => `'${v.replace(/'/g, "''")}'`;
const xmlEscape = (v: string) =>
  v
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const HEADER =
  '# Managed by Agent Maestro. Remove with "Agent Maestro: Remove Antigravity CLI Environment".';

/** POSIX shell config files that exist. */
function posixTargets(ctx: PlanContext): string[] {
  const h = (f: string) => path.join(ctx.home, f);
  const targets: string[] = [];
  const add = (p: string | undefined) => {
    if (p && ctx.exists(p) && !targets.includes(p)) {
      targets.push(p);
    }
  };

  add(h(".bashrc"));
  // bash login shells read only the first of these that exists.
  add([".bash_profile", ".bash_login", ".profile"].map(h).find(ctx.exists));
  add(h(".profile"));

  // zsh reads all of these in order, so a later one could override an
  // earlier value; write every one that exists.
  const zdot = ctx.env.ZDOTDIR || ctx.home;
  for (const f of [".zshenv", ".zprofile", ".zshrc"]) {
    add(path.join(zdot, f));
  }
  return targets;
}

function fishFile(ctx: PlanContext): string {
  return path.join(xdgConfig(ctx), "fish", "conf.d", "agent-maestro.fish");
}

function nuCandidates(ctx: PlanContext): string[] {
  const list = [path.join(xdgConfig(ctx), "nushell", "env.nu")];
  if (ctx.platform === "darwin") {
    list.push(
      path.join(
        ctx.home,
        "Library",
        "Application Support",
        "nushell",
        "env.nu",
      ),
    );
  }
  return list;
}

function pwshCandidates(ctx: PlanContext): string[] {
  const dir = path.join(xdgConfig(ctx), "powershell");
  return [
    path.join(dir, "Microsoft.PowerShell_profile.ps1"),
    path.join(dir, "profile.ps1"),
  ];
}

function launchAgentPlist(vars: EnvVars): string {
  const script = Object.entries(vars)
    .map(([k, v]) => `launchctl setenv ${k} ${shQuote(v)}`)
    .join("; ");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-c</string>
    <string>${xmlEscape(script)}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
`;
}

function detectTargets(ctx: PlanContext): string[] {
  const fish = fishFile(ctx);
  return [
    ...posixTargets(ctx),
    ...(ctx.exists(path.dirname(fish)) ? [fish] : []),
    ...nuCandidates(ctx).filter(ctx.exists),
    ...pwshCandidates(ctx).filter(ctx.exists),
  ];
}

/** Builds the write for one path; the syntax follows the file type. */
function editFor(p: string, vars: EnvVars): FileEdit {
  const entries = Object.entries(vars);
  if (p.endsWith(".plist")) {
    return { path: p, action: "create", content: launchAgentPlist(vars) };
  }
  if (path.basename(p) === "agent-maestro.fish") {
    return {
      path: p,
      action: "create",
      content: [
        HEADER,
        ...entries.map(([k, v]) => `set -gx ${k} ${fishQuote(v)}`),
      ].join("\n"),
    };
  }
  let lines: string[];
  if (p.endsWith(".nu")) {
    lines = entries.map(([k, v]) => `$env.${k} = ${JSON.stringify(v)}`);
  } else if (p.endsWith(".ps1")) {
    lines = entries.map(([k, v]) => `$env:${k} = ${psQuote(v)}`);
  } else {
    lines = entries.map(([k, v]) => `export ${k}=${shQuote(v)}`);
  }
  return { path: p, action: "block", content: lines.join("\n") };
}

/**
 * Computes every file write and command needed to persist `vars` for the
 * current user, without side effects. Shell config files are only touched
 * when they already exist.
 */
export function planPersistence(vars: EnvVars, ctx: PlanContext): PersistPlan {
  const entries = Object.entries(vars);

  if (ctx.platform === "win32") {
    return {
      edits: [],
      commands: entries.map(([k, v]) => ({
        file: "setx",
        args: [k, v],
        display: `setx ${k}`,
      })),
    };
  }

  const edits = detectTargets(ctx).map((p) => editFor(p, vars));
  const commands: CommandStep[] = [];

  if (ctx.platform === "darwin") {
    const plist = launchAgentPath(ctx.home);
    edits.push(editFor(plist, vars));
    // launchctl needs a GUI login session (gui/<uid>), which a headless Mac
    // reached over Remote-SSH lacks. Its steps are best effort there; the
    // shell layer still applies.
    for (const [k, v] of entries) {
      commands.push({
        file: "launchctl",
        args: ["setenv", k, v],
        display: `launchctl setenv ${k}`,
        ignoreFailure: true,
      });
    }
    commands.push(
      {
        file: "launchctl",
        args: ["bootout", `gui/${ctx.uid}/${LAUNCH_AGENT_LABEL}`],
        display: `launchctl bootout ${LAUNCH_AGENT_LABEL} (if loaded)`,
        ignoreFailure: true,
      },
      {
        file: "launchctl",
        args: ["bootstrap", `gui/${ctx.uid}`, plist],
        display: `launchctl bootstrap ${LAUNCH_AGENT_LABEL}`,
        ignoreFailure: true,
      },
    );
  }

  return { edits, commands };
}

function hasMarker(p: string): boolean {
  const lines = fs.readFileSync(p, "utf8").split(/\r?\n/);
  return lines.includes(BLOCK_START) || lines.includes(BLOCK_END);
}

/**
 * Plans removal of everything {@link planPersistence} could have written.
 * Shell sections are always found by their markers. The user-level system
 * variables are removed only with `removeSystemVars`, when Agent Maestro is
 * known to have set them, so unrelated values with the same names survive.
 */
export function planRemoval(
  keys: string[],
  ctx: PlanContext,
  removeSystemVars: boolean,
): PersistPlan {
  if (ctx.platform === "win32") {
    // Unlike `reg delete`, this broadcasts WM_SETTINGCHANGE so Explorer stops
    // passing the old values to new processes. Removing a missing variable is
    // a no-op, so failures are real errors.
    const script = keys
      .map(
        (k) => `[Environment]::SetEnvironmentVariable('${k}', $null, 'User')`,
      )
      .join("; ");
    return {
      edits: [],
      commands: removeSystemVars
        ? [
            {
              file: "powershell.exe",
              args: ["-NoProfile", "-NonInteractive", "-Command", script],
              display: "Remove user environment variables",
            },
          ]
        : [],
    };
  }

  const h = (f: string) => path.join(ctx.home, f);
  const zdot = ctx.env.ZDOTDIR || ctx.home;
  const blockFiles = [
    ...[".bashrc", ".bash_profile", ".bash_login", ".profile"].map(h),
    ...[".zshenv", ".zprofile", ".zshrc"].map((f) => path.join(zdot, f)),
    ...nuCandidates(ctx),
    ...pwshCandidates(ctx),
  ];
  const ownedFiles = [fishFile(ctx)];

  const commands: CommandStep[] = [];
  if (ctx.platform === "darwin") {
    ownedFiles.push(launchAgentPath(ctx.home));
    commands.push({
      file: "launchctl",
      args: ["bootout", `gui/${ctx.uid}/${LAUNCH_AGENT_LABEL}`],
      display: `launchctl bootout ${LAUNCH_AGENT_LABEL}`,
      ignoreFailure: true,
    });
    // An existing plist also proves ownership: it sets the variables at
    // login even if the original setenv failed before the flag was saved.
    if (removeSystemVars || ctx.exists(launchAgentPath(ctx.home))) {
      // Best effort, like the persistence steps: a headless session has no
      // GUI domain to clean up.
      for (const k of keys) {
        commands.push({
          file: "launchctl",
          args: ["unsetenv", k],
          display: `launchctl unsetenv ${k}`,
          ignoreFailure: true,
        });
      }
    }
  }

  // An empty `content` means "remove": blocks are stripped, owned files deleted.
  // Only files with a marker are listed; an unmatched one still reaches
  // validation in applyPlan, which reports it.
  const edits: FileEdit[] = [
    ...[...new Set(blockFiles)]
      .filter((p) => ctx.exists(p) && hasMarker(p))
      .map((p) => ({ path: p, action: "block" as const, content: "" })),
    ...ownedFiles
      .filter(ctx.exists)
      .map((p) => ({ path: p, action: "create" as const, content: "" })),
  ];
  return { edits, commands };
}

/**
 * Inserts, replaces, or (with an empty body) removes the Agent Maestro marked
 * block, keeping the file's line endings. Throws on unmatched or repeated
 * markers rather than guessing, since a wrong pairing would delete user lines.
 */
export function upsertBlock(text: string, body: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const starts = lines.flatMap((l, i) => (l === BLOCK_START ? [i] : []));
  const ends = lines.flatMap((l, i) => (l === BLOCK_END ? [i] : []));
  if (
    starts.length > 1 ||
    ends.length > 1 ||
    starts.length !== ends.length ||
    (starts.length === 1 && ends[0] < starts[0])
  ) {
    throw new Error(
      `Unmatched Agent Maestro markers; fix or remove the lines between "${BLOCK_START}" and "${BLOCK_END}" by hand`,
    );
  }

  const block = body ? [BLOCK_START, ...body.split("\n"), BLOCK_END] : [];

  if (starts.length === 1) {
    const [start, end] = [starts[0], ends[0]];
    lines.splice(start, end - start + 1, ...block);
    // Drop the blank separator line left behind by a removal.
    if (!body && start > 0 && lines[start - 1] === "" && lines[start] === "") {
      lines.splice(start - 1, 1);
    }
    return lines.join(eol);
  }

  if (!body) {
    return text;
  }

  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const prefix = lines.length > 0 ? [...lines, ""] : [];
  return [...prefix, ...block, ""].join(eol);
}

export type CommandRunner = (file: string, args: string[]) => Promise<void>;

const execFileAsync = promisify(execFile);
const defaultCommandRunner: CommandRunner = async (file, args) => {
  await execFileAsync(file, args, { windowsHide: true });
};

/**
 * Node's `execFile` errors embed the full command line, which can include an
 * API key. Replace every argument the display text does not already show.
 */
function redactArgs(message: string, step: CommandStep): string {
  return step.args
    .filter((a) => a && !step.display.includes(a))
    .sort((a, b) => b.length - a.length)
    .reduce((m, a) => m.split(a).join("<redacted>"), message);
}

/** Check every destination before confirmation and again before the first write. */
export function validateProfilePaths(
  plan: PersistPlan,
  privateHome?: string,
): void {
  const home = privateHome && path.resolve(privateHome);
  const realHome = home && fs.realpathSync(home);
  for (const edit of plan.edits) {
    if (!edit.content) {
      continue;
    }
    // Check the entire path even if the Fish or LaunchAgent file is new.
    const file = path.resolve(edit.path);
    let current = file;
    while (current !== home && current !== path.dirname(current)) {
      const stat = fs.lstatSync(current, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) {
        if (privateHome) {
          throw new Error(
            `Use a regular file in a private directory before saving credentials. Replace the symbolic link at ${current} and run Configure again.`,
          );
        }
        if (!fs.existsSync(current)) {
          throw new Error(
            `Repair the broken link at ${current} and run Configure again.`,
          );
        }
      }
      if (current === file && stat && !fs.statSync(current).isFile()) {
        throw new Error(
          `Use a regular file at ${edit.path} and run Configure again.`,
        );
      }
      // Explicit ZDOTDIR or XDG_CONFIG_HOME may spell the same home differently.
      if (
        realHome &&
        stat?.isDirectory() &&
        fs.realpathSync(current) === realHome
      ) {
        break;
      }
      current = path.dirname(current);
    }
  }
}

/**
 * Applies a plan produced by {@link planPersistence} or {@link planRemoval}.
 * `onFirstCommand` runs once, right after the first command succeeds, so a
 * caller can record that system state changed only when it actually did.
 */
export async function applyPlan(
  plan: PersistPlan,
  run: CommandRunner = defaultCommandRunner,
  onFirstCommand?: () => PromiseLike<void>,
  privateHome?: string,
): Promise<void> {
  validateProfilePaths(plan, privateHome);
  // Compute every block edit first, so a bad marker leaves all files untouched.
  const blockResults = new Map<string, string>();
  for (const edit of plan.edits) {
    if (edit.action === "block") {
      try {
        blockResults.set(
          edit.path,
          upsertBlock(fs.readFileSync(edit.path, "utf8"), edit.content),
        );
      } catch (error) {
        throw new Error(`${edit.path}: ${(error as Error).message}`);
      }
    }
  }

  for (const edit of plan.edits) {
    if (edit.action === "create") {
      if (!edit.content) {
        fs.rmSync(edit.path, { force: true });
        continue;
      }
      fs.mkdirSync(path.dirname(edit.path), { recursive: true });
      // Owned files may contain an API key.
      const target =
        !privateHome && fs.existsSync(edit.path)
          ? fs.realpathSync(edit.path)
          : edit.path;
      writeClientFile(target, `${edit.content}\n`, true);
      continue;
    }

    if (privateHome && edit.content && process.platform !== "win32") {
      const mode = fs.statSync(edit.path).mode;
      if (mode & 0o077) {
        fs.chmodSync(edit.path, mode & 0o700);
      }
    }
    const next = blockResults.get(edit.path)!;
    if (next !== fs.readFileSync(edit.path, "utf8")) {
      fs.writeFileSync(edit.path, next);
    }
  }

  let ranCommand = false;
  for (const step of plan.commands) {
    try {
      await run(step.file, step.args);
    } catch (error) {
      if (!step.ignoreFailure) {
        throw new Error(
          `${step.display} failed: ${redactArgs((error as Error).message, step)}`,
        );
      }
      continue;
    }
    if (!ranCommand) {
      ranCommand = true;
      await onFirstCommand?.();
    }
  }
}

export function tildify(p: string, home: string): string {
  return p.startsWith(home + path.sep) ? `~${p.slice(home.length)}` : p;
}

/** Describes each change for the log, without values. */
export function describePlan(plan: PersistPlan, home: string): string[] {
  const lines = plan.edits.map((e) => {
    const p = tildify(e.path, home);
    if (e.action === "block") {
      return e.content
        ? `Append an Agent Maestro section to ${p}`
        : `Remove the Agent Maestro section from ${p}`;
    }
    if (e.path.endsWith(".plist")) {
      return e.content ? `Add login item ${p}` : `Remove login item ${p}`;
    }
    return e.content ? `Create ${p}` : `Delete ${p}`;
  });
  if (plan.commands.some((c) => c.file === "setx")) {
    lines.push("Set user environment variables");
  }
  if (
    plan.commands.some(
      (c) =>
        c.file === "powershell.exe" ||
        (c.file === "launchctl" && c.args[0] === "unsetenv"),
    )
  ) {
    lines.push("Remove user environment variables");
  }
  return lines;
}

/** Lists what a plan touches, for dialogs: paths, plus a Windows label. */
export function planTargets(plan: PersistPlan, home: string): string[] {
  const targets = plan.edits.map((edit) => {
    const label = tildify(edit.path, home);
    if (
      edit.content &&
      fs.existsSync(edit.path) &&
      fs.lstatSync(edit.path, { throwIfNoEntry: false })?.isSymbolicLink()
    ) {
      return `${label} → ${tildify(fs.realpathSync(edit.path), home)}`;
    }
    return label;
  });
  if (
    plan.commands.some(
      (c) =>
        c.file === "setx" ||
        c.file === "powershell.exe" ||
        (c.file === "launchctl" && c.args[0] === "unsetenv"),
    )
  ) {
    targets.push("User environment variables");
  }
  return targets;
}
