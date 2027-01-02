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

function collectWindowsPathDirs(env: NodeJS.ProcessEnv): string[] {
  // Collect all case-insensitive `PATH`/`Path` keys in deterministic order so
  // merged env objects (e.g. `{ ...process.env, PATH: ... }` where Windows
  // natively holds `Path`) never drop directories behind an empty/partial sibling.
  const pathValues = Object.keys(env)
    .filter((k) => k.toLowerCase() === "path")
    .sort()
    .map((k) => env[k])
    .filter((v): v is string => typeof v === "string" && v.length > 0);
  const seenDirs = new Set<string>();
  const dirs: string[] = [];
  for (const val of pathValues) {
    for (const rawDir of val.split(";")) {
      const cleaned = rawDir.replace(/"/g, "").trim();
      if (!cleaned) {
        continue;
      }
      const dedupeKey = cleaned.toLowerCase();
      if (!seenDirs.has(dedupeKey)) {
        seenDirs.add(dedupeKey);
        dirs.push(cleaned);
      }
    }
  }
  return dirs;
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
  const dirs = collectWindowsPathDirs(env);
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
    if (platform === "win32") {
      const stripLower = new Set(options.stripEnv.map((k) => k.toLowerCase()));
      for (const existingKey of Object.keys(env)) {
        if (stripLower.has(existingKey.toLowerCase())) {
          delete env[existingKey];
        }
      }
    } else {
      for (const key of options.stripEnv) {
        delete env[key];
      }
    }
  }
  if (options.setEnv) {
    for (const [key, value] of Object.entries(options.setEnv)) {
      if (value !== undefined) {
        if (platform === "win32") {
          const targetLower = key.toLowerCase();
          for (const existingKey of Object.keys(env)) {
            if (
              existingKey !== key &&
              existingKey.toLowerCase() === targetLower
            ) {
              delete env[existingKey];
            }
          }
        }
        env[key] = value;
      }
    }
  }

  const cwdField = options.cwd ? { cwd: options.cwd } : {};

  if (platform !== "win32") {
    return { command, args, env, ...cwdField };
  }

  // Collapse duplicate case-variant `PATH`/`Path` keys into one normalized entry
  // so Windows child processes (e.g. npm `.cmd` shims invoking `node`) see the
  // exact merged PATH that `findExecutableOnWindowsPath` resolved against.
  const pathKeys = Object.keys(env).filter((k) => k.toLowerCase() === "path");
  if (pathKeys.length > 1) {
    const mergedDirs = collectWindowsPathDirs(env);
    for (const key of pathKeys) {
      delete env[key];
    }
    env.PATH = mergedDirs.join(";");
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

const DEFAULT_VERSION_TIMEOUT_MS = 3_000;
const VERSION_OUTPUT_MAX_BYTES = 4_096;
const VERSION_CACHE_TTL_MS = 60_000;
// Match CSI (including private-mode `?` params) and OSC ANSI escape sequences.
const ANSI_ESCAPE_PATTERN =
  /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
// Matches 3-part semver (optional `v`/`V` prefix, optional prerelease/build),
// excluding 4-part strings such as IPv4 addresses.
const SEMVER_PATTERN =
  /(?:^|[^\w.])[vV]?(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?![\w-]|\.\d)/;

/**
 * Extracts a clean 3-part semantic version string from typical CLI `--version` output
 * (e.g. `"codex-cli 0.175.0"`, `"2.1.333 (Claude Code)"`, `"GitHub Copilot CLI 1.0.124."`, `"1.5.28"`).
 */
export function parseCliVersionOutput(raw: string): string | undefined {
  const cleaned = raw.replace(ANSI_ESCAPE_PATTERN, "").trim();
  if (!cleaned) {
    return undefined;
  }
  const firstLine =
    cleaned
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) ?? "";
  const match = SEMVER_PATTERN.exec(firstLine) ?? SEMVER_PATTERN.exec(cleaned);
  return match?.[1];
}

function appendCappedBuffer(
  chunks: Buffer[],
  currentBytes: number,
  chunk: Buffer | string,
  maxBytes: number,
): number {
  const remaining = maxBytes - currentBytes;
  if (remaining <= 0) {
    return currentBytes;
  }
  const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
  const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
  chunks.push(slice);
  return currentBytes + slice.length;
}

/**
 * Probes a CLI binary's version via `<command> --version` with a short timeout
 * and strict byte cap. Prefers `stdout` over `stderr` so runtime deprecation
 * warnings on `stderr` cannot shadow the binary's own version. Never throws.
 */
export async function probeCliVersion(
  command: string,
  options: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
  } = {},
): Promise<string | undefined> {
  const platform = options.platform ?? process.platform;
  const timeoutMs = options.timeoutMs ?? DEFAULT_VERSION_TIMEOUT_MS;
  const spec = buildCliSpawnSpec(command, ["--version"], {
    platform,
    baseEnv: options.env,
  });

  return new Promise<string | undefined>((resolve) => {
    let settled = false;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let killTimer: NodeJS.Timeout | undefined;
    let child: ChildProcess;

    const clearKillTimer = () => {
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };

    const destroyStreams = () => {
      child.stdout?.removeAllListeners("data");
      child.stderr?.removeAllListeners("data");
      child.stdout?.destroy();
      child.stderr?.destroy();
    };

    const finish = (value: string | undefined, timedOut = false) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (timedOut) {
        destroyStreams();
      }
      resolve(value);
    };

    const isPosixProcessGroup = platform !== "win32";
    const killProcessGroup = (signal: NodeJS.Signals) => {
      if (isPosixProcessGroup && child.pid) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          // Fall through to killing the direct child PID.
        }
      }
      try {
        child.kill(signal);
      } catch {
        // Ignore kill error if process already exited.
      }
    };

    try {
      child = spawn(spec.command, spec.args, {
        env: spec.env,
        stdio: ["ignore", "pipe", "pipe"],
        // Run in its own process group on POSIX so timeout termination kills
        // wrapper descendants (e.g. shell -> child binary) cleanly too.
        detached: isPosixProcessGroup,
        windowsHide: true,
        ...(spec.windowsVerbatimArguments
          ? { windowsVerbatimArguments: true }
          : {}),
      });
    } catch {
      resolve(undefined);
      return;
    }

    const timer = setTimeout(() => {
      if (isPosixProcessGroup && child.pid) {
        const pgid = child.pid;
        killProcessGroup("SIGTERM");
        // Keep the SIGKILL escalation independent of `child`'s exit so a
        // descendant in `-pgid` that ignores SIGTERM is still killed even if
        // its shell wrapper exited promptly on SIGTERM.
        const pgKillTimer = setTimeout(() => {
          try {
            process.kill(-pgid, "SIGKILL");
          } catch {
            // ESRCH: entire process group already exited.
          }
        }, 250);
        pgKillTimer.unref();
      } else {
        killTimer = terminateChildProcess(child, {
          usesWindowsCmdWrapper: spec.usesWindowsCmdWrapper,
          platform,
          // `stdio[0]` is ignored (stdin is null), so Windows `.cmd` wrappers
          // will not exit on stdin EOF; escalate immediately to taskkill on timeout.
          graceMs: spec.usesWindowsCmdWrapper ? 0 : 250,
        });
      }
      finish(undefined, true);
    }, timeoutMs);
    timer.unref();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdoutBytes = appendCappedBuffer(
        stdoutChunks,
        stdoutBytes,
        chunk,
        VERSION_OUTPUT_MAX_BYTES,
      );
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderrBytes = appendCappedBuffer(
        stderrChunks,
        stderrBytes,
        chunk,
        VERSION_OUTPUT_MAX_BYTES,
      );
    });
    child.once("exit", clearKillTimer);
    child.once("error", () => {
      clearKillTimer();
      finish(undefined);
    });
    child.once("close", (code) => {
      clearKillTimer();
      if (code !== 0) {
        finish(undefined);
        return;
      }
      const stdoutText = Buffer.concat(stdoutChunks).toString("utf8");
      const parsed =
        parseCliVersionOutput(stdoutText) ??
        parseCliVersionOutput(Buffer.concat(stderrChunks).toString("utf8"));
      finish(parsed);
    });
  });
}

/**
 * Coalesces concurrent non-forced version probes and caches settled lookups
 * for a short TTL so repeated `/api/v1/agents` requests across tabs do not
 * spawn duplicate `<cli> --version` subprocesses. Explicit Doctor re-checks
 * pass `force: true` to bypass both the cache and any stale in-flight probe,
 * using a monotonic generation so earlier probes never overwrite newer results.
 */
export function createCliVersionCache(
  probeFn: () => Promise<string | undefined>,
  ttlMs = VERSION_CACHE_TTL_MS,
): (force?: boolean) => Promise<string | undefined> {
  let cached: { value: string | undefined; checkedAt: number } | undefined;
  let inFlight: Promise<string | undefined> | undefined;
  let generation = 0;

  return (force = false) => {
    const now = Date.now();
    if (!force && cached && now - cached.checkedAt < ttlMs) {
      return Promise.resolve(cached.value);
    }
    if (!force && inFlight) {
      return inFlight;
    }
    const gen = ++generation;
    const run = probeFn()
      .catch(() => undefined)
      .then((value) => {
        if (gen === generation) {
          cached = { value, checkedAt: Date.now() };
        }
        return value;
      })
      .finally(() => {
        if (inFlight === run) {
          inFlight = undefined;
        }
      });
    inFlight = run;
    return run;
  };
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
