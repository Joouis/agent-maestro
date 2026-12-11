/**
 * Shared path, session-ID, and process-liveness safety helpers for local
 * Podium agent drivers (`ClaudeDriver`, `CopilotDriver`, `AgyDriver`).
 */

export const SAFE_NATIVE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Validates that a session `nativeId` cannot traverse directories (`..`, `/`,
 * `\`) or exceed safe filename length limits.
 */
export function isSafeNativeId(nativeId: string): boolean {
  return (
    SAFE_NATIVE_ID_PATTERN.test(nativeId) &&
    !nativeId.includes("..") &&
    nativeId !== "."
  );
}

/**
 * Checks whether a local OS PID is still alive. `EPERM` means the process
 * exists under another user; `ESRCH` means it has exited.
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

/**
 * Detects cross-OS filesystem mounts where local PID / flock checks cannot
 * observe processes running on the other OS (e.g. WSL `/mnt/<drive>/...` on
 * Linux or `\\wsl$\` / `\\wsl.localhost\` UNC paths on Windows).
 */
export function isCrossOsMount(
  dirPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === "linux") {
    const normalized = dirPath.replace(/\\/g, "/");
    return /^\/mnt\/[a-zA-Z](?:\/|$)/.test(normalized);
  }
  if (platform === "win32") {
    let normalized = dirPath.replace(/\//g, "\\").toLowerCase();
    if (normalized.startsWith("\\\\?\\unc\\")) {
      normalized = `\\\\${normalized.slice("\\\\?\\unc\\".length)}`;
    }
    return (
      normalized.startsWith("\\\\wsl$\\") ||
      normalized === "\\\\wsl$" ||
      normalized.startsWith("\\\\wsl.localhost\\") ||
      normalized === "\\\\wsl.localhost"
    );
  }
  return false;
}
