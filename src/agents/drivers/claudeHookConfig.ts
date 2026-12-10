import { randomBytes } from "crypto";
import * as fs from "fs";
import * as fsPromises from "fs/promises";
import * as path from "path";

import { constantTimeEqual } from "../../utils/crypto";
import { logger } from "../../utils/logger";
import type { ClaudeHookStatus } from "../types";
import { CLAUDE_MANAGED_SESSION_ENV_VAR } from "./claudeStreamClient";

export const CLAUDE_PERMISSION_HOOK_PATH =
  "/api/v1/hooks/claude/permission-request";
export const CLAUDE_HOOK_SECRET_HEADER = "X-Agent-Maestro-Hook-Secret";
export const CLAUDE_HOOK_MANAGED_HEADER = "X-Agent-Maestro-Managed";
export const CLAUDE_PERMISSION_HOOK_TIMEOUT_SECONDS = 300;

const LOCK_RETRY_TIMEOUT_MS = 3_000;
const LOCK_STALE_DEAD_PID_MS = 30_000;
const LOCK_STALE_HARD_FALLBACK_MS = 120_000;
const MAX_RECOVERY_MUTEX_ATTEMPTS = 5;

export type HookSecretSnapshot =
  { status: "unset" } | { status: "set"; value: string } | { status: "locked" };

export class ClaudeHookConfigError extends Error {
  readonly code:
    "unsupported" | "invalid_settings" | "lock_timeout" | "io_error";

  constructor(
    code: "unsupported" | "invalid_settings" | "lock_timeout" | "io_error",
    message: string,
  ) {
    super(message);
    this.name = "ClaudeHookConfigError";
    this.code = code;
  }
}

export interface ClaudeSettingsLockOptions {
  retryTimeoutMs?: number;
  staleDeadPidMs?: number;
  staleHardFallbackMs?: number;
  isPidAlive?: (pid: number) => boolean;
  now?: () => number;
}

export interface UpdateClaudeSettingsOptions extends ClaudeSettingsLockOptions {
  /** Force owner-only `0o600` permissions on POSIX (also enabled automatically if the settings contain an AM hook secret). */
  restrictToOwner?: boolean;
  /** Skip acquiring the lockfile when the caller already holds `withClaudeSettingsLock`. */
  lockAlreadyHeld?: boolean;
}

export interface InspectClaudeHookOptions {
  claudeHome: string;
  port: number;
  secretState: HookSecretSnapshot;
  platform?: NodeJS.Platform;
}

export interface InstallClaudeHookOptions extends ClaudeSettingsLockOptions {
  claudeHome: string;
  port: number;
  secret: string;
  platform?: NodeJS.Platform;
  lockAlreadyHeld?: boolean;
}

export interface UninstallClaudeHookOptions extends ClaudeSettingsLockOptions {
  claudeHome: string;
  platform?: NodeJS.Platform;
  lockAlreadyHeld?: boolean;
}

interface LockFilePayload {
  pid: number;
  nonce: string;
  createdAt: number;
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function defaultIsPidAlive(pid: number): boolean {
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

export function isCrossOsClaudeMount(
  claudeHome: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === "linux") {
    const normalized = claudeHome.replace(/\\/g, "/");
    return /^\/mnt\/[a-zA-Z]\//.test(normalized);
  }
  if (platform === "win32") {
    const lower = claudeHome.toLowerCase();
    return (
      lower.startsWith("\\\\wsl$\\") || lower.startsWith("\\\\wsl.localhost\\")
    );
  }
  return false;
}

export function getClaudeSettingsPath(claudeHome: string): string {
  return path.join(claudeHome, "settings.json");
}

export function buildExpectedClaudeHookUrl(port: number): string {
  return `http://127.0.0.1:${port}${CLAUDE_PERMISSION_HOOK_PATH}`;
}

export function isAgentMaestroHookUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== "string") {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:") {
    return false;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return false;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (
    hostname !== "127.0.0.1" &&
    hostname !== "localhost" &&
    hostname !== "[::1]" &&
    hostname !== "::1"
  ) {
    return false;
  }
  return parsed.pathname === CLAUDE_PERMISSION_HOOK_PATH;
}

function isUnmatchedPermissionRule(rule: Record<string, unknown>): boolean {
  const matcher = rule.matcher;
  const ifCond = rule.if;
  const hasMatcher =
    matcher !== undefined &&
    matcher !== null &&
    !(typeof matcher === "string" && matcher.trim() === "");
  const hasIf =
    ifCond !== undefined &&
    ifCond !== null &&
    !(typeof ifCond === "string" && ifCond.trim() === "");
  return !hasMatcher && !hasIf;
}

function isAgentMaestroHookHandler(
  entry: unknown,
): entry is Record<string, unknown> {
  const rec = asPlainObject(entry);
  if (!rec) {
    return false;
  }
  if (rec.type !== "http") {
    return false;
  }
  const hasIf =
    rec.if !== undefined &&
    rec.if !== null &&
    !(typeof rec.if === "string" && rec.if.trim() === "");
  if (hasIf) {
    return false;
  }
  return isAgentMaestroHookUrl(rec.url);
}

function buildAgentMaestroHookHandler(
  port: number,
  secret: string,
): Record<string, unknown> {
  return {
    type: "http",
    url: buildExpectedClaudeHookUrl(port),
    timeout: CLAUDE_PERMISSION_HOOK_TIMEOUT_SECONDS,
    headers: {
      [CLAUDE_HOOK_SECRET_HEADER]: secret,
      [CLAUDE_HOOK_MANAGED_HEADER]: `$${CLAUDE_MANAGED_SESSION_ENV_VAR}`,
    },
    allowedEnvVars: [CLAUDE_MANAGED_SESSION_ENV_VAR],
  };
}

function containsAgentMaestroHookSecret(
  settings: Record<string, unknown>,
): boolean {
  const hooks = asPlainObject(settings.hooks);
  if (!hooks || !Array.isArray(hooks.PermissionRequest)) {
    return false;
  }
  for (const ruleRaw of hooks.PermissionRequest) {
    const rule = asPlainObject(ruleRaw);
    if (!rule || !Array.isArray(rule.hooks)) {
      continue;
    }
    for (const handlerRaw of rule.hooks) {
      const handler = asPlainObject(handlerRaw);
      const headers = asPlainObject(handler?.headers);
      if (
        headers &&
        typeof headers[CLAUDE_HOOK_SECRET_HEADER] === "string" &&
        headers[CLAUDE_HOOK_SECRET_HEADER].length > 0
      ) {
        return true;
      }
    }
  }
  return false;
}

function hasExpectedManagedHeaderConfig(
  handler: Record<string, unknown>,
): boolean {
  const headers = asPlainObject(handler.headers);
  if (
    !headers ||
    headers[CLAUDE_HOOK_MANAGED_HEADER] !== `$${CLAUDE_MANAGED_SESSION_ENV_VAR}`
  ) {
    return false;
  }
  const allowed = handler.allowedEnvVars;
  return (
    Array.isArray(allowed) && allowed.includes(CLAUDE_MANAGED_SESSION_ENV_VAR)
  );
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

async function readLockPayload(
  lockPath: string,
): Promise<LockFilePayload | undefined> {
  try {
    const raw = await fsPromises.readFile(lockPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<LockFilePayload>;
    if (
      typeof parsed.pid === "number" &&
      typeof parsed.nonce === "string" &&
      typeof parsed.createdAt === "number"
    ) {
      return {
        pid: parsed.pid,
        nonce: parsed.nonce,
        createdAt: parsed.createdAt,
      };
    }
  } catch {
    // Ignore unreadable or half-written lock payloads.
  }
  return undefined;
}

async function tryRestoreMovedLock(
  tombstonePath: string,
  lockPath: string,
): Promise<void> {
  // Never use `rename(tombstone, lockPath)` to restore: rename overwrites any
  // fresh lock acquired in the meantime! `link` is atomic and fails with EEXIST
  // if another process already acquired `lockPath`.
  try {
    await fsPromises.link(tombstonePath, lockPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EEXIST") {
      logger.debug(
        `Unable to restore displaced Claude settings lock ${lockPath} (${code ?? "unknown"}):`,
        err,
      );
    }
  } finally {
    await fsPromises.unlink(tombstonePath).catch(() => undefined);
  }
}

async function tryRecoverStaleLock(
  lockPath: string,
  options: {
    staleDeadPidMs: number;
    staleHardFallbackMs: number;
    isPidAlive: (pid: number) => boolean;
    now: () => number;
  },
): Promise<boolean> {
  const recoveryLockPath = `${lockPath}.recover`;
  const recoveryNonce = randomBytes(8).toString("hex");
  let recoveryHandle: fsPromises.FileHandle | undefined;
  try {
    recoveryHandle = await fsPromises.open(
      recoveryLockPath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
      0o600,
    );
    await recoveryHandle.writeFile(
      JSON.stringify({
        pid: process.pid,
        nonce: recoveryNonce,
        createdAt: options.now(),
      }),
      "utf8",
    );
    await recoveryHandle.close();
    recoveryHandle = undefined;
  } catch (err) {
    if (recoveryHandle) {
      await recoveryHandle.close().catch(() => undefined);
    }
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      // Clean up a crashed recovery mutex only if it itself is clearly abandoned,
      // verifying moved file identity (inode + nonce) so a second waiter cannot
      // delete a live recovery mutex acquired in the meantime.
      try {
        const recStat = await fsPromises.lstat(recoveryLockPath);
        const recAgeMs = options.now() - recStat.mtimeMs;
        if (recAgeMs > options.staleDeadPidMs) {
          const recPayload = await readLockPayload(recoveryLockPath);
          const recOwnerDead =
            recPayload !== undefined
              ? !options.isPidAlive(recPayload.pid)
              : false;
          if (recOwnerDead || recAgeMs > options.staleHardFallbackMs) {
            const recTombstone = `${recoveryLockPath}.stale.${randomBytes(6).toString("hex")}`;
            await fsPromises.rename(recoveryLockPath, recTombstone);
            try {
              const movedRecStat = await fsPromises.lstat(recTombstone);
              const movedRecPayload = await readLockPayload(recTombstone);
              const sameStaleRec =
                movedRecStat.ino === recStat.ino &&
                (recPayload === undefined
                  ? movedRecPayload === undefined
                  : movedRecPayload?.nonce === recPayload.nonce);
              if (sameStaleRec) {
                await fsPromises.unlink(recTombstone).catch(() => undefined);
              } else {
                await tryRestoreMovedLock(recTombstone, recoveryLockPath);
              }
            } catch {
              await fsPromises.unlink(recTombstone).catch(() => undefined);
            }
          }
        }
      } catch {
        // Ignore vanished recovery mutex or concurrent cleanup.
      }
    }
    return false;
  }

  try {
    // Re-stat and re-verify staleness INSIDE the serialized recovery mutex so
    // two concurrent waiters can never race and move a freshly acquired lock.
    const st = await fsPromises.lstat(lockPath);
    const ageMs = options.now() - st.mtimeMs;
    if (ageMs <= options.staleDeadPidMs) {
      return false;
    }
    const payload = await readLockPayload(lockPath);
    const ownerDead =
      payload !== undefined ? !options.isPidAlive(payload.pid) : false;
    if (!ownerDead && ageMs <= options.staleHardFallbackMs) {
      return false;
    }

    const tombstone = `${lockPath}.stale.${randomBytes(8).toString("hex")}`;
    await fsPromises.rename(lockPath, tombstone);

    // Double-check moved file identity (inode & nonce) before deleting it.
    // If a live lock somehow raced in during rename, restore non-destructively
    // via `link()` so a newer owner's lock can NEVER be overwritten.
    try {
      const movedStat = await fsPromises.lstat(tombstone);
      const movedPayload = await readLockPayload(tombstone);
      const sameStaleFile =
        movedStat.ino === st.ino &&
        (payload === undefined
          ? movedPayload === undefined
          : movedPayload?.nonce === payload.nonce);
      if (!sameStaleFile) {
        await tryRestoreMovedLock(tombstone, lockPath);
        return false;
      }
    } catch {
      await fsPromises.unlink(tombstone).catch(() => undefined);
      return false;
    }

    await fsPromises.unlink(tombstone).catch(() => undefined);
    return true;
  } catch {
    return false;
  } finally {
    try {
      const curRec = await readLockPayload(recoveryLockPath);
      if (curRec?.nonce === recoveryNonce) {
        await fsPromises.unlink(recoveryLockPath).catch(() => undefined);
      }
    } catch {
      // Ignore already-removed recovery mutex.
    }
  }
}

/**
 * Ownership-safe cross-process lockfile protecting read-modify-write mutations
 * on a Claude `settings.json` file (and corresponding SecretStorage updates).
 * Callers must keep `fn` short (well below `staleHardFallbackMs`, default 120s).
 */
export async function withClaudeSettingsLock<T>(
  settingsPath: string,
  fn: () => Promise<T>,
  options: ClaudeSettingsLockOptions = {},
): Promise<T> {
  const retryTimeoutMs = options.retryTimeoutMs ?? LOCK_RETRY_TIMEOUT_MS;
  const staleDeadPidMs = options.staleDeadPidMs ?? LOCK_STALE_DEAD_PID_MS;
  const staleHardFallbackMs =
    options.staleHardFallbackMs ?? LOCK_STALE_HARD_FALLBACK_MS;
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const now = options.now ?? Date.now;

  const dir = path.dirname(settingsPath);
  await fsPromises.mkdir(dir, { recursive: true });

  const lockPath = `${settingsPath}.am.lock`;
  const nonce = randomBytes(16).toString("hex");
  const deadline = now() + retryTimeoutMs;
  let heldIno: number | undefined;
  let acquired = false;
  let recoveryAttempts = 0;

  while (true) {
    try {
      const handle = await fsPromises.open(
        lockPath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
        0o600,
      );
      try {
        const payload: LockFilePayload = {
          pid: process.pid,
          nonce,
          createdAt: now(),
        };
        await handle.writeFile(JSON.stringify(payload), "utf8");
        const st = await handle.stat();
        heldIno = st.ino;
      } finally {
        await handle.close();
      }
      acquired = true;
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw new ClaudeHookConfigError(
          "io_error",
          `Failed to acquire settings lock at ${lockPath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      // Check whether the existing lock looks stale; if so, serialize stale
      // recovery under a sibling `.recover` O_EXCL mutex and verify inode +
      // nonce on the moved tombstone so two waiters can never evict a live lock.
      try {
        const st = await fsPromises.lstat(lockPath);
        const ageMs = now() - st.mtimeMs;
        if (
          ageMs > staleDeadPidMs &&
          recoveryAttempts < MAX_RECOVERY_MUTEX_ATTEMPTS
        ) {
          const payload = await readLockPayload(lockPath);
          const ownerDead =
            payload !== undefined ? !isPidAlive(payload.pid) : false;
          if (ownerDead || ageMs > staleHardFallbackMs) {
            recoveryAttempts++;
            const recovered = await tryRecoverStaleLock(lockPath, {
              staleDeadPidMs,
              staleHardFallbackMs,
              isPidAlive,
              now,
            });
            if (recovered) {
              continue;
            }
          }
        }
      } catch {
        // Lock disappeared between EEXIST and lstat; retry immediately.
        continue;
      }

      if (now() >= deadline) {
        throw new ClaudeHookConfigError(
          "lock_timeout",
          `Timed out waiting for Claude settings lock at ${lockPath}`,
        );
      }
      const jitterMs = 20 + Math.floor(Math.random() * 40);
      await sleep(jitterMs);
    }
  }

  try {
    return await fn();
  } finally {
    if (acquired) {
      // Move lock aside to a private tombstone and verify inode + nonce before
      // unlinking. If another owner's lock appeared between check and rename,
      // restore it non-destructively via `link()` (never `rename()`, which could
      // overwrite a third writer's newly acquired lock).
      const releaseTombstone = `${lockPath}.rel.${randomBytes(8).toString("hex")}`;
      try {
        const currentPayload = await readLockPayload(lockPath);
        const currentStat = await fsPromises.lstat(lockPath);
        const sameOwner =
          currentPayload?.nonce === nonce &&
          (heldIno === undefined || currentStat.ino === heldIno);
        if (sameOwner) {
          await fsPromises.rename(lockPath, releaseTombstone);
          let movedMatches = false;
          try {
            const movedPayload = await readLockPayload(releaseTombstone);
            const movedStat = await fsPromises.lstat(releaseTombstone);
            movedMatches =
              movedPayload?.nonce === nonce &&
              (heldIno === undefined || movedStat.ino === heldIno);
          } catch {
            movedMatches = false;
          }
          if (movedMatches) {
            await fsPromises.unlink(releaseTombstone).catch(() => undefined);
          } else {
            await tryRestoreMovedLock(releaseTombstone, lockPath);
          }
        }
      } catch {
        await fsPromises.unlink(releaseTombstone).catch(() => undefined);
      }
    }
  }
}

async function assertNotSymlinkAndReadSettings(
  settingsPath: string,
): Promise<{ exists: boolean; settings: Record<string, unknown> }> {
  let lstat: fs.Stats | undefined;
  try {
    lstat = await fsPromises.lstat(settingsPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false, settings: {} };
    }
    throw new ClaudeHookConfigError(
      "io_error",
      `Failed to inspect ${settingsPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (lstat.isSymbolicLink()) {
    throw new ClaudeHookConfigError(
      "unsupported",
      `Refusing to modify symlinked Claude settings file at ${settingsPath}`,
    );
  }
  if (!lstat.isFile()) {
    throw new ClaudeHookConfigError(
      "invalid_settings",
      `Claude settings path is not a regular file: ${settingsPath}`,
    );
  }

  let raw: string;
  try {
    raw = await fsPromises.readFile(settingsPath, "utf8");
  } catch (err) {
    throw new ClaudeHookConfigError(
      "io_error",
      `Failed to read ${settingsPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new ClaudeHookConfigError(
      "invalid_settings",
      `Invalid JSON in ${settingsPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const root = asPlainObject(parsed);
  if (!root) {
    throw new ClaudeHookConfigError(
      "invalid_settings",
      `Expected top-level JSON object in ${settingsPath}`,
    );
  }

  return { exists: true, settings: root };
}

function validateHooksContainer(settings: Record<string, unknown>): {
  hooksObj?: Record<string, unknown>;
  permissionRequests?: unknown[];
} {
  if (settings.hooks === undefined) {
    return {};
  }
  const hooksObj = asPlainObject(settings.hooks);
  if (!hooksObj) {
    throw new ClaudeHookConfigError(
      "invalid_settings",
      `"hooks" in settings.json must be a JSON object`,
    );
  }
  if (hooksObj.PermissionRequest === undefined) {
    return { hooksObj };
  }
  if (!Array.isArray(hooksObj.PermissionRequest)) {
    throw new ClaudeHookConfigError(
      "invalid_settings",
      `"hooks.PermissionRequest" in settings.json must be an array`,
    );
  }
  return { hooksObj, permissionRequests: hooksObj.PermissionRequest };
}

async function atomicWriteJsonFile(
  settingsPath: string,
  settings: Record<string, unknown>,
  restrictToOwner: boolean,
): Promise<void> {
  const dir = path.dirname(settingsPath);
  await fsPromises.mkdir(dir, { recursive: true });

  let mode = restrictToOwner ? 0o600 : 0o644;
  try {
    const existing = await fsPromises.lstat(settingsPath);
    if (existing.isSymbolicLink()) {
      throw new ClaudeHookConfigError(
        "unsupported",
        `Refusing to overwrite symlinked Claude settings file at ${settingsPath}`,
      );
    }
    if (!restrictToOwner) {
      mode = existing.mode & 0o777;
    }
  } catch (err) {
    if (err instanceof ClaudeHookConfigError) {
      throw err;
    }
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  const tempPath = path.join(
    dir,
    `.${path.basename(settingsPath)}.tmp.${process.pid}.${randomBytes(8).toString("hex")}`,
  );
  const content = `${JSON.stringify(settings, null, 2)}\n`;
  let handle: fsPromises.FileHandle | undefined;
  try {
    handle = await fsPromises.open(
      tempPath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
      restrictToOwner ? 0o600 : mode,
    );
    if (process.platform !== "win32") {
      await handle.chmod(restrictToOwner ? 0o600 : mode);
    }
    await handle.writeFile(content, "utf8");
    await handle.sync().catch(() => undefined);
    await handle.close();
    handle = undefined;

    await fsPromises.rename(tempPath, settingsPath);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await fsPromises.unlink(tempPath).catch(() => undefined);
    if (err instanceof ClaudeHookConfigError) {
      throw err;
    }
    throw new ClaudeHookConfigError(
      "io_error",
      `Failed to write ${settingsPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Serialized, atomic read-modify-write helper for any Claude `settings.json`
 * (shared by both Podium hook install/uninstall and `configureClaudeCode`).
 */
export async function updateClaudeSettingsFile(
  settingsPath: string,
  mutator: (
    current: Record<string, unknown>,
    exists: boolean,
  ) => Record<string, unknown> | null,
  options: UpdateClaudeSettingsOptions = {},
): Promise<{ existed: boolean; wrote: boolean }> {
  const run = async (): Promise<{ existed: boolean; wrote: boolean }> => {
    const { exists, settings } =
      await assertNotSymlinkAndReadSettings(settingsPath);
    const updated = mutator(settings, exists);
    if (updated === null) {
      return { existed: exists, wrote: false };
    }
    const restrictToOwner =
      Boolean(options.restrictToOwner) ||
      containsAgentMaestroHookSecret(updated);
    await atomicWriteJsonFile(settingsPath, updated, restrictToOwner);
    return { existed: exists, wrote: true };
  };

  if (options.lockAlreadyHeld) {
    return run();
  }
  return withClaudeSettingsLock(settingsPath, run, options);
}

/**
 * Inspects `<claudeHome>/settings.json` against the active Agent Maestro port
 * and hook secret without modifying any files.
 */
export async function inspectClaudePermissionHookStatus(
  options: InspectClaudeHookOptions,
): Promise<ClaudeHookStatus> {
  const platform = options.platform ?? process.platform;
  const settingsPath = getClaudeSettingsPath(options.claudeHome);
  const expectedUrl = buildExpectedClaudeHookUrl(options.port);

  if (isCrossOsClaudeMount(options.claudeHome, platform)) {
    return {
      installed: false,
      state: "unsupported",
      settingsPath,
      expectedUrl,
      warning:
        "Claude home is on a cross-OS mount; remote approval hook setup is not supported.",
    };
  }

  let exists: boolean;
  let settings: Record<string, unknown>;
  try {
    const read = await assertNotSymlinkAndReadSettings(settingsPath);
    exists = read.exists;
    settings = read.settings;
  } catch (err) {
    if (err instanceof ClaudeHookConfigError) {
      return {
        installed: false,
        state: err.code === "unsupported" ? "unsupported" : "invalid_settings",
        settingsPath,
        expectedUrl,
        warning: err.message,
      };
    }
    return {
      installed: false,
      state: "invalid_settings",
      settingsPath,
      expectedUrl,
      warning: err instanceof Error ? err.message : String(err),
    };
  }

  if (!exists) {
    return {
      installed: false,
      state: "not_installed",
      settingsPath,
      expectedUrl,
    };
  }

  let permissionRequests: unknown[] | undefined;
  try {
    permissionRequests = validateHooksContainer(settings).permissionRequests;
  } catch (err) {
    return {
      installed: false,
      state: "invalid_settings",
      settingsPath,
      expectedUrl,
      warning: err instanceof Error ? err.message : String(err),
    };
  }

  if (!permissionRequests) {
    return {
      installed: false,
      state: "not_installed",
      settingsPath,
      expectedUrl,
    };
  }

  const matchedHandlers: Record<string, unknown>[] = [];
  for (const ruleRaw of permissionRequests) {
    const rule = asPlainObject(ruleRaw);
    if (
      !rule ||
      !isUnmatchedPermissionRule(rule) ||
      !Array.isArray(rule.hooks)
    ) {
      continue;
    }
    for (const handlerRaw of rule.hooks) {
      if (isAgentMaestroHookHandler(handlerRaw)) {
        matchedHandlers.push(handlerRaw);
      }
    }
  }

  if (matchedHandlers.length === 0) {
    return {
      installed: false,
      state: "not_installed",
      settingsPath,
      expectedUrl,
    };
  }

  const primary = matchedHandlers[0];
  const configuredUrl =
    typeof primary.url === "string" ? primary.url : undefined;

  if (options.secretState.status === "locked") {
    return {
      installed: false,
      state: "secret_locked",
      settingsPath,
      configuredUrl,
      expectedUrl,
      warning:
        "Hook secret could not be loaded from VS Code SecretStorage. Repair the hook or unlock OS keychain to restore remote approvals.",
    };
  }

  if (configuredUrl !== expectedUrl) {
    return {
      installed: false,
      state: "port_mismatch",
      settingsPath,
      configuredUrl,
      expectedUrl,
      warning: `Hook points to ${configuredUrl ?? "unknown URL"} instead of active Agent Maestro URL ${expectedUrl}. Click Repair Hook to update it.`,
    };
  }

  const headers = asPlainObject(primary.headers);
  const configuredSecret =
    headers && typeof headers[CLAUDE_HOOK_SECRET_HEADER] === "string"
      ? headers[CLAUDE_HOOK_SECRET_HEADER]
      : undefined;

  if (
    options.secretState.status !== "set" ||
    !configuredSecret ||
    !constantTimeEqual(configuredSecret, options.secretState.value) ||
    !hasExpectedManagedHeaderConfig(primary) ||
    matchedHandlers.length > 1
  ) {
    return {
      installed: false,
      state: "secret_mismatch",
      settingsPath,
      configuredUrl,
      expectedUrl,
      warning:
        "Hook secret or header configuration in settings.json is out of sync with Agent Maestro. Click Repair Hook to update it.",
    };
  }

  return {
    installed: true,
    state: "installed",
    settingsPath,
    configuredUrl,
    expectedUrl,
  };
}

/**
 * Installs or updates the Agent Maestro `PermissionRequest` HTTP hook inside
 * `<claudeHome>/settings.json`, preserving all other settings and hooks.
 */
export async function installClaudePermissionHook(
  options: InstallClaudeHookOptions,
): Promise<void> {
  const platform = options.platform ?? process.platform;
  if (isCrossOsClaudeMount(options.claudeHome, platform)) {
    throw new ClaudeHookConfigError(
      "unsupported",
      "Claude home is on a cross-OS mount; remote approval hook setup is not supported.",
    );
  }

  const settingsPath = getClaudeSettingsPath(options.claudeHome);
  const newHandler = buildAgentMaestroHookHandler(options.port, options.secret);

  await updateClaudeSettingsFile(
    settingsPath,
    (current) => {
      const { hooksObj, permissionRequests } = validateHooksContainer(current);
      const nextHooks: Record<string, unknown> = { ...(hooksObj ?? {}) };
      const existingRules = permissionRequests
        ? permissionRequests.slice()
        : [];

      let replaced = false;
      const nextRules: unknown[] = [];

      for (const ruleRaw of existingRules) {
        const rule = asPlainObject(ruleRaw);
        if (
          !rule ||
          !isUnmatchedPermissionRule(rule) ||
          !Array.isArray(rule.hooks)
        ) {
          nextRules.push(ruleRaw);
          continue;
        }

        const nextHandlers: unknown[] = [];
        for (const handlerRaw of rule.hooks) {
          if (isAgentMaestroHookHandler(handlerRaw)) {
            if (!replaced) {
              nextHandlers.push(newHandler);
              replaced = true;
            }
            // Drop any duplicate AM handlers.
          } else {
            nextHandlers.push(handlerRaw);
          }
        }

        if (nextHandlers.length > 0) {
          nextRules.push({
            ...rule,
            hooks: nextHandlers,
          });
        }
      }

      if (!replaced) {
        nextRules.push({
          hooks: [newHandler],
        });
      }

      nextHooks.PermissionRequest = nextRules;
      return {
        ...current,
        hooks: nextHooks,
      };
    },
    {
      ...options,
      restrictToOwner: true,
    },
  );

  logger.info(
    `Installed Agent Maestro Claude PermissionRequest hook in ${settingsPath}`,
  );
}

/**
 * Removes the Agent Maestro `PermissionRequest` HTTP hook from
 * `<claudeHome>/settings.json`, pruning empty wrappers and preserving all
 * other user settings and hooks.
 */
export async function uninstallClaudePermissionHook(
  options: UninstallClaudeHookOptions,
): Promise<{ removed: boolean }> {
  const platform = options.platform ?? process.platform;
  if (isCrossOsClaudeMount(options.claudeHome, platform)) {
    throw new ClaudeHookConfigError(
      "unsupported",
      "Claude home is on a cross-OS mount; remote approval hook removal is not supported.",
    );
  }

  const settingsPath = getClaudeSettingsPath(options.claudeHome);
  let removed = false;

  await updateClaudeSettingsFile(
    settingsPath,
    (current, exists) => {
      if (!exists) {
        return null;
      }

      const { hooksObj, permissionRequests } = validateHooksContainer(current);
      if (!hooksObj || !permissionRequests) {
        return null;
      }

      const nextRules: unknown[] = [];
      for (const ruleRaw of permissionRequests) {
        const rule = asPlainObject(ruleRaw);
        if (
          !rule ||
          !isUnmatchedPermissionRule(rule) ||
          !Array.isArray(rule.hooks)
        ) {
          nextRules.push(ruleRaw);
          continue;
        }

        const keptHandlers: unknown[] = [];
        for (const handlerRaw of rule.hooks) {
          if (isAgentMaestroHookHandler(handlerRaw)) {
            removed = true;
          } else {
            keptHandlers.push(handlerRaw);
          }
        }

        if (keptHandlers.length > 0) {
          nextRules.push({
            ...rule,
            hooks: keptHandlers,
          });
        } else {
          // Prune wrapper only if it contains no other custom properties beyond `hooks`.
          const extraKeys = Object.keys(rule).filter((k) => k !== "hooks");
          if (extraKeys.length > 0) {
            nextRules.push({ ...rule, hooks: [] });
          }
        }
      }

      if (!removed) {
        return null;
      }

      const nextRoot: Record<string, unknown> = { ...current };
      const nextHooks: Record<string, unknown> = { ...hooksObj };
      if (nextRules.length > 0) {
        nextHooks.PermissionRequest = nextRules;
      } else {
        delete nextHooks.PermissionRequest;
      }

      if (Object.keys(nextHooks).length > 0) {
        nextRoot.hooks = nextHooks;
      } else {
        delete nextRoot.hooks;
      }
      return nextRoot;
    },
    {
      ...options,
      restrictToOwner: false,
    },
  );

  if (removed) {
    logger.info(
      `Removed Agent Maestro Claude PermissionRequest hook from ${settingsPath}`,
    );
  }
  return { removed };
}
