import { type ChildProcess, spawn } from "child_process";
import * as fs from "fs";
import * as fsPromises from "fs/promises";
import * as path from "path";

export interface ResolvedSpawnSpec {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd?: string;
  windowsVerbatimArguments?: boolean;
  /** True when the resolved Windows command was wrapped via `cmd.exe /c`. */
  usesWindowsCmdWrapper?: boolean;
}

export interface BuildCliSpawnOptions {
  cwd?: string;
  baseEnv?: NodeJS.ProcessEnv;
  setEnv?: Record<string, string | undefined>;
  stripEnv?: string[];
  platform?: NodeJS.Platform;
}

function isWindowsBatchFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith(".cmd") || lower.endsWith(".bat");
}

function quoteCmdArg(arg: string): string {
  if (/^[A-Za-z0-9_./:\\=-]+$/.test(arg)) {
    return arg;
  }
  if (/[\r\n]/.test(arg)) {
    throw new Error("CLI argument cannot contain newline characters");
  }
  // Double trailing backslashes so a closing quote isn't escaped by Windows
  // CommandLineToArgvW, double embedded quotes, and split `%` outside quotes
  // as `"^%"` so `cmd.exe /c` treats it literally instead of expanding `%VAR%`.
  const escaped = arg
    .replace(/(\\*)"/g, '$1$1""')
    .replace(/(\\+)$/, "$1$1")
    .replace(/%/g, '"^%"');
  return `"${escaped}"`;
}

/**
 * Resolves a bare command name on Windows `PATH`, preferring native `.exe`
 * executables over npm `.cmd` wrappers when both exist.
 */
export function findExecutableOnWindowsPath(
  command: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (
    path.isAbsolute(command) ||
    command.includes("\\") ||
    command.includes("/")
  ) {
    return command;
  }
  const pathEnv = env.PATH ?? env.Path ?? "";
  const dirs = pathEnv.split(";").filter(Boolean);
  const exts = [".exe", ".cmd", ".bat"];

  for (const ext of exts) {
    for (const dir of dirs) {
      const candidate = path.join(dir, `${command}${ext}`);
      try {
        if (fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // Continue searching PATH.
      }
    }
  }
  return undefined;
}

/**
 * Builds a cross-platform `spawn` spec for local CLI binaries.
 *
 * Wraps `.cmd`/`.bat` shims via `cmd.exe /d /s /c` on Windows so Node 22+
 * never throws `EINVAL` when spawning npm-installed CLIs without `shell: true`.
 */
export function buildCliSpawnSpec(
  command: string,
  args: string[],
  options: BuildCliSpawnOptions = {},
): ResolvedSpawnSpec {
  const platform = options.platform ?? process.platform;
  const env: NodeJS.ProcessEnv = { ...(options.baseEnv ?? process.env) };

  if (options.stripEnv) {
    for (const key of options.stripEnv) {
      delete env[key];
    }
  }
  if (options.setEnv) {
    for (const [key, value] of Object.entries(options.setEnv)) {
      if (value !== undefined) {
        env[key] = value;
      }
    }
  }

  const cwdField = options.cwd ? { cwd: options.cwd } : {};

  if (platform !== "win32") {
    return { command, args, env, ...cwdField };
  }

  const resolved = isWindowsBatchFile(command)
    ? command
    : command.toLowerCase().endsWith(".exe")
      ? command
      : (findExecutableOnWindowsPath(command, env) ?? `${command}.cmd`);

  if (isWindowsBatchFile(resolved)) {
    const comspec = env.ComSpec ?? env.COMSPEC ?? "cmd.exe";
    const cmdLine = [resolved, ...args].map(quoteCmdArg).join(" ");
    return {
      command: comspec,
      args: ["/d", "/s", "/c", `"${cmdLine}"`],
      env,
      ...cwdField,
      windowsVerbatimArguments: true,
      usesWindowsCmdWrapper: true,
    };
  }

  return { command: resolved, args, env, ...cwdField };
}

/** Checks whether a CLI binary is discoverable on `PATH` (or at an explicit path). */
export async function isCliAvailable(
  command: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (
    path.isAbsolute(command) ||
    command.includes(path.sep) ||
    command.includes("/") ||
    command.includes("\\")
  ) {
    try {
      await fsPromises.access(command, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }

  if (platform === "win32") {
    return findExecutableOnWindowsPath(command, env) !== undefined;
  }

  const dirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, command);
    try {
      const st = await fsPromises.stat(candidate);
      if (st.isFile()) {
        await fsPromises.access(candidate, fs.constants.X_OK);
        return true;
      }
    } catch {
      // Keep scanning PATH.
    }
  }
  return false;
}

export interface TerminateChildOptions {
  /** Whether the child was spawned via a Windows `cmd.exe` wrapper. */
  usesWindowsCmdWrapper?: boolean;
  /** Grace period before escalating to SIGKILL / `taskkill /T /F`. */
  graceMs?: number;
  platform?: NodeJS.Platform;
  /** Injectable command runner for tests. */
  runTaskkill?: (pid: number) => void;
}

const DEFAULT_KILL_GRACE_MS = 2_000;

function defaultRunTaskkill(pid: number): void {
  try {
    const killer = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], {
      stdio: "ignore",
      windowsHide: true,
    });
    killer.unref();
  } catch {
    // Ignore taskkill spawn failures if process already exited.
  }
}

/**
 * Terminates a child process gracefully and returns a fallback timer (if one
 * was scheduled) so callers can clear it on exit.
 *
 * When a `.cmd` wrapper is used on Windows, `child.kill()` only stops `cmd.exe`
 * and leaves the wrapped CLI orphaned; `taskkill /T /F /PID` tears down the
 * entire process tree once the grace period expires (or immediately if stdin
 * did not cause a clean exit).
 */
export function terminateChildProcess(
  child: Pick<ChildProcess, "pid" | "exitCode" | "killed" | "kill" | "stdin">,
  options: TerminateChildOptions = {},
): NodeJS.Timeout | undefined {
  const platform = options.platform ?? process.platform;
  const graceMs = options.graceMs ?? DEFAULT_KILL_GRACE_MS;
  const runTaskkill = options.runTaskkill ?? defaultRunTaskkill;

  try {
    child.stdin?.end();
  } catch {
    // Ignore already-closed stdin.
  }

  if (child.exitCode !== null) {
    return undefined;
  }

  if (platform === "win32" && options.usesWindowsCmdWrapper && child.pid) {
    const pid = child.pid;
    const timer = setTimeout(() => {
      if (child.exitCode === null) {
        runTaskkill(pid);
      }
    }, graceMs);
    timer.unref();
    return timer;
  }

  if (!child.killed) {
    try {
      child.kill("SIGTERM");
    } catch {
      // Ignore kill error.
    }
  }

  const timer = setTimeout(() => {
    if (child.exitCode === null) {
      if (platform === "win32" && child.pid) {
        runTaskkill(child.pid);
        return;
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore kill error.
      }
    }
  }, graceMs);
  timer.unref();
  return timer;
}
