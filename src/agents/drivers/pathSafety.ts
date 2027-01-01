import * as fs from "fs";
import * as fsPromises from "fs/promises";
import * as path from "path";

import {
  AgentControlError,
  type AuthorizedCwdIdentity,
  MAX_SESSION_TITLE_LENGTH,
  normalizeSessionTitle,
} from "../types";

/**
 * Shared path, session-ID, and process-liveness safety helpers for local
 * Podium agent drivers (`CodexDriver`, `ClaudeDriver`, `CopilotDriver`, `AgyDriver`).
 */

export const SAFE_NATIVE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const FORK_SIDECAR_MAX_BYTES = 16 * 1024;
export const FORK_SOURCE_MAX_BYTES = 128 * 1024 * 1024;
export const O_NOFOLLOW_FLAG =
  typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
export const O_NONBLOCK_FLAG =
  typeof fs.constants.O_NONBLOCK === "number" ? fs.constants.O_NONBLOCK : 0;

export interface SerializedCwdIdentity {
  canonicalPath: string;
  dev: string;
  ino: string;
}

export function serializeCwdIdentity(
  identity: AuthorizedCwdIdentity,
): SerializedCwdIdentity {
  return {
    canonicalPath: identity.canonicalPath,
    dev: identity.dev.toString(),
    ino: identity.ino.toString(),
  };
}

export function parseSerializedCwdIdentity(
  raw: unknown,
  fallbackCanonicalPath?: string,
): AuthorizedCwdIdentity | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const rec = raw as Record<string, unknown>;
  const canonicalPath =
    typeof rec.canonicalPath === "string" && rec.canonicalPath.length > 0
      ? rec.canonicalPath
      : fallbackCanonicalPath;
  if (!canonicalPath) {
    return undefined;
  }
  const devRaw = rec.dev;
  const inoRaw = rec.ino;
  if (
    (typeof devRaw !== "string" && typeof devRaw !== "number") ||
    (typeof inoRaw !== "string" && typeof inoRaw !== "number")
  ) {
    return undefined;
  }
  const devStr = String(devRaw).trim();
  const inoStr = String(inoRaw).trim();
  if (!/^\d+$/.test(devStr) || !/^\d+$/.test(inoStr)) {
    return undefined;
  }
  try {
    return {
      canonicalPath,
      dev: BigInt(devStr),
      ino: BigInt(inoStr),
    };
  } catch {
    return undefined;
  }
}

export function deriveForkTitle(
  sourceTitle: string | undefined,
  explicitTitle?: string,
): string {
  if (explicitTitle) {
    const normalized = normalizeSessionTitle(explicitTitle);
    if (normalized.length > 0) {
      return normalized.slice(0, MAX_SESSION_TITLE_LENGTH);
    }
  }
  const base = normalizeSessionTitle(sourceTitle ?? "") || "Untitled session";
  const suffix = " (fork)";
  const maxBaseLen = Math.max(1, MAX_SESSION_TITLE_LENGTH - suffix.length);
  const clipped =
    base.length > maxBaseLen ? base.slice(0, maxBaseLen).trimEnd() : base;
  return `${clipped || "Session"}${suffix}`;
}

export function isPathWithinRoot(
  rootReal: string,
  targetReal: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const rel =
    platform === "win32"
      ? path.win32.relative(rootReal, targetReal)
      : path.relative(rootReal, targetReal);
  return (
    rel === "" ||
    (!rel.startsWith("..") &&
      !path.isAbsolute(rel) &&
      !(platform === "win32" && path.win32.isAbsolute(rel)))
  );
}

/**
 * Verifies every path segment from `canonicalRoot` down to `targetDir` is a
 * non-symlink directory, checks `realpath(targetDir)` stays inside `canonicalRoot`,
 * and returns `targetDir`'s `(dev, ino)` identity.
 */
export async function assertSafeDescendantDir(
  canonicalRoot: string,
  targetDir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<{ canonicalDir: string; dev: bigint; ino: bigint }> {
  const pathApi = platform === "win32" ? path.win32 : path;
  const rel = pathApi.relative(canonicalRoot, targetDir);
  if (
    rel.startsWith("..") ||
    pathApi.isAbsolute(rel) ||
    (platform === "win32" && path.win32.isAbsolute(rel))
  ) {
    throw new AgentControlError(
      "unsupported",
      "Target storage path escapes canonical storage root",
    );
  }
  let current = canonicalRoot;
  const rootStat = await fsPromises.lstat(current, { bigint: true });
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new AgentControlError(
      "unsupported",
      "Storage root is not a valid local directory",
    );
  }
  const segments = rel ? rel.split(pathApi.sep).filter(Boolean) : [];
  let lastStat = rootStat;
  for (const seg of segments) {
    current = pathApi.join(current, seg);
    const st = await fsPromises.lstat(current, { bigint: true });
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new AgentControlError(
        "unsupported",
        "Refusing to traverse symlinked or non-directory storage path",
      );
    }
    lastStat = st;
  }
  const canonicalDir = await fsPromises.realpath(targetDir);
  if (!isPathWithinRoot(canonicalRoot, canonicalDir, platform)) {
    throw new AgentControlError(
      "unsupported",
      "Target storage path resolved outside canonical storage root",
    );
  }
  return {
    canonicalDir,
    dev: lastStat.dev,
    ino: lastStat.ino,
  };
}

/**
 * Re-verifies a directory's canonical path and `(dev, ino)` identity before
 * atomic rename or staging commit to fail closed against ancestor replacement.
 */
export async function reverifyDirIdentity(
  canonicalRoot: string,
  dirPath: string,
  expected: { canonicalDir: string; dev: bigint; ino: bigint },
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  const current = await assertSafeDescendantDir(
    canonicalRoot,
    dirPath,
    platform,
  );
  const sameId =
    expected.ino !== 0n && current.ino !== 0n
      ? expected.dev === current.dev && expected.ino === current.ino
      : current.canonicalDir === expected.canonicalDir;
  if (!sameId || current.canonicalDir !== expected.canonicalDir) {
    throw new AgentControlError(
      "runtime_unavailable",
      "Storage directory changed unexpectedly during fork operation",
    );
  }
}

/**
 * Checks whether a storage home directory is on (or resolves through symlinks to)
 * a cross-OS filesystem mount. Fails closed on cross-OS symlinks or unresolvable
 * symlink aliases while returning `false` for ordinary local paths that simply
 * do not exist yet (`ENOENT`).
 */
export async function isCrossOsStorageHome(
  dirPath: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (isCrossOsMount(dirPath, platform)) {
    return true;
  }
  const pathApi = platform === "win32" ? path.win32 : path;
  // Walk path components checking symlinks explicitly so even a dangling symlink
  // pointing into a cross-OS mount (e.g. `~/.copilot -> /mnt/c/Users/...`) is
  // detected fail-closed instead of falling back to the local parent directory.
  let current = dirPath;
  let hops = 0;
  const MAX_HOPS = 16;
  while (hops <= MAX_HOPS) {
    if (isCrossOsMount(current, platform)) {
      return true;
    }
    try {
      const resolved = await fsPromises.realpath(current);
      return isCrossOsMount(resolved, platform);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        // Fail closed on ELOOP, EACCES, or other unexpected resolution failures.
        return true;
      }
    }

    // `current` does not exist end-to-end; walk from the deepest existing prefix
    // upward to see if any component (including `current` itself) is a symlink
    // targeting a cross-OS mount.
    const parsed = pathApi.parse(current);
    const rel = current.slice(parsed.root.length);
    const segments = rel.split(pathApi.sep).filter(Boolean);
    let prefix = parsed.root;
    let followedLink = false;
    for (let i = 0; i < segments.length; i++) {
      prefix = pathApi.join(prefix, segments[i]);
      let lst: fs.Stats;
      try {
        lst = await fsPromises.lstat(prefix);
      } catch (lstatErr) {
        const lc = (lstatErr as NodeJS.ErrnoException)?.code;
        if (lc === "ENOENT" || lc === "ENOTDIR") {
          return false;
        }
        return true;
      }
      if (lst.isSymbolicLink()) {
        hops += 1;
        if (hops > MAX_HOPS) {
          return true;
        }
        let target: string;
        try {
          target = await fsPromises.readlink(prefix);
        } catch {
          return true;
        }
        const resolvedLink = pathApi.resolve(pathApi.dirname(prefix), target);
        if (isCrossOsMount(resolvedLink, platform)) {
          return true;
        }
        const tail = segments.slice(i + 1);
        current =
          tail.length > 0 ? pathApi.join(resolvedLink, ...tail) : resolvedLink;
        followedLink = true;
        break;
      }
    }
    if (!followedLink) {
      return false;
    }
  }
  return true;
}

/**
 * Reads the first UTF-8 line from an already-opened regular file handle by
 * collecting raw byte slices up to the first LF (`0x0a`) and decoding once as
 * UTF-8, bounded to `maxLineBytes` (default 1 MiB) so long valid header
 * records (e.g. Codex `session_meta` > 64 KiB) succeed safely.
 */
export async function readFirstLineBounded(
  fh: fsPromises.FileHandle,
  fileSize: number,
  maxLineBytes = 1024 * 1024,
): Promise<string> {
  const limit = Math.min(fileSize, maxLineBytes);
  const chunkSize = Math.min(64 * 1024, Math.max(1, limit));
  const buf = Buffer.allocUnsafe(chunkSize);
  let offset = 0;
  const parts: Buffer[] = [];
  let foundNewline = false;

  while (offset < limit) {
    const toRead = Math.min(buf.length, limit - offset);
    const { bytesRead } = await fh.read(buf, 0, toRead, offset);
    if (bytesRead <= 0) {
      break;
    }
    const slice = buf.subarray(0, bytesRead);
    const nlIdx = slice.indexOf(0x0a);
    if (nlIdx >= 0) {
      parts.push(Buffer.from(slice.subarray(0, nlIdx)));
      foundNewline = true;
      break;
    }
    parts.push(Buffer.from(slice));
    offset += bytesRead;
  }

  if (!foundNewline && fileSize > maxLineBytes) {
    throw new Error(
      `first line exceeds maximum bounded length (${maxLineBytes} bytes)`,
    );
  }
  return Buffer.concat(parts).toString("utf8").trim();
}

/**
 * Opens an existing regular non-symlink file with `O_RDONLY | O_NOFOLLOW` and
 * verifies `fstat()` `(dev, ino)` matches `lstat()` `(dev, ino)` to defend
 * against symlink swap races.
 */
export async function openSafeRegularFile(
  filePath: string,
  maxBytes: number,
): Promise<{
  fh: fsPromises.FileHandle;
  size: number;
  mtimeMs: number;
  dev: bigint;
  ino: bigint;
}> {
  const lst = await fsPromises.lstat(filePath, { bigint: true });
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new AgentControlError(
      "unsupported",
      "Source session file is not a regular local file",
    );
  }
  const fh = await fsPromises.open(
    filePath,
    fs.constants.O_RDONLY | O_NOFOLLOW_FLAG,
  );
  try {
    const fst = await fh.stat({ bigint: true });
    if (!fst.isFile()) {
      throw new AgentControlError(
        "unsupported",
        "Source session file is not a regular local file",
      );
    }
    const sameIdentity =
      lst.ino !== 0n && fst.ino !== 0n
        ? lst.dev === fst.dev && lst.ino === fst.ino
        : true;
    if (!sameIdentity) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Source session file changed while opening for fork",
      );
    }
    const size = Number(fst.size);
    if (!Number.isSafeInteger(size) || size > maxBytes) {
      throw new AgentControlError(
        "unsupported",
        `Source session file exceeds safe fork size limit (${maxBytes} bytes)`,
      );
    }
    return {
      fh,
      size,
      mtimeMs: Number(fst.mtimeNs) / 1_000_000,
      dev: fst.dev,
      ino: fst.ino,
    };
  } catch (err) {
    await fh.close().catch(() => undefined);
    throw err;
  }
}

/**
 * Reads a bounded UTF-8 file using `O_RDONLY | O_NOFOLLOW` + regular-file check.
 * Returns `undefined` if missing, symlinked, non-regular, or exceeding `maxBytes`.
 */
export async function readSafeBoundedTextFile(
  filePath: string,
  maxBytes: number = FORK_SIDECAR_MAX_BYTES,
): Promise<string | undefined> {
  let fh: fsPromises.FileHandle | undefined;
  try {
    const lst = await fsPromises.lstat(filePath, { bigint: true });
    if (lst.isSymbolicLink() || !lst.isFile() || Number(lst.size) > maxBytes) {
      return undefined;
    }
    fh = await fsPromises.open(
      filePath,
      fs.constants.O_RDONLY | O_NOFOLLOW_FLAG,
    );
    const fst = await fh.stat({ bigint: true });
    if (!fst.isFile() || Number(fst.size) > maxBytes) {
      return undefined;
    }
    if (
      lst.ino !== 0n &&
      fst.ino !== 0n &&
      (lst.dev !== fst.dev || lst.ino !== fst.ino)
    ) {
      return undefined;
    }
    const size = Number(fst.size);
    if (size === 0) {
      return "";
    }
    const buf = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await fh.read(buf, offset, size - offset, offset);
      if (bytesRead <= 0) {
        break;
      }
      offset += bytesRead;
    }
    return buf.subarray(0, offset).toString("utf8");
  } catch {
    return undefined;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

/**
 * Maps a path located beneath a (possibly symlinked) configured storage root
 * onto its corresponding lexical path beneath the verified `canonicalRoot`,
 * rejecting escapes outside `configuredRoot`.
 */
export function mapDescendantToCanonicalRoot(
  configuredRoot: string,
  canonicalRoot: string,
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const pathApi = platform === "win32" ? path.win32 : path;
  // Prefer `canonicalRoot` if `targetPath` is already expressed beneath it.
  const relFromCanonical = pathApi.relative(canonicalRoot, targetPath);
  if (
    relFromCanonical === "" ||
    (!relFromCanonical.startsWith("..") &&
      !pathApi.isAbsolute(relFromCanonical) &&
      !(platform === "win32" && path.win32.isAbsolute(relFromCanonical)))
  ) {
    return relFromCanonical
      ? pathApi.join(canonicalRoot, relFromCanonical)
      : canonicalRoot;
  }
  const relFromConfigured = pathApi.relative(configuredRoot, targetPath);
  if (
    relFromConfigured.startsWith("..") ||
    pathApi.isAbsolute(relFromConfigured) ||
    (platform === "win32" && path.win32.isAbsolute(relFromConfigured))
  ) {
    throw new AgentControlError(
      "unsupported",
      "Target storage path escapes configured storage root",
    );
  }
  return relFromConfigured
    ? pathApi.join(canonicalRoot, relFromConfigured)
    : canonicalRoot;
}

/**
 * Unlinks a staging file ONLY if it is still a regular non-symlink file whose
 * `(dev, ino)` identity matches `expected` (when `ino !== 0n`).
 */
export async function unlinkOwnedStagingFile(
  filePath: string,
  expected: { dev: bigint; ino: bigint },
): Promise<void> {
  if (expected.ino === 0n) {
    // Without a valid inode identity, refuse to unlink blindly by pathname.
    return;
  }
  try {
    const lst = await fsPromises.lstat(filePath, { bigint: true });
    if (lst.isSymbolicLink() || !lst.isFile() || lst.ino === 0n) {
      return;
    }
    if (lst.dev !== expected.dev || lst.ino !== expected.ino) {
      return;
    }
    await fsPromises.unlink(filePath);
  } catch {
    // Ignore already-removed staging file or verification error.
  }
}

/**
 * Atomically writes a small UTF-8 file via `O_CREAT | O_EXCL | O_WRONLY` (`0o600`)
 * into a temporary sibling file and renames it into place (re-verifying parent
 * directory identity and staging inode when provided).
 */
export async function writeSafeAtomicTextFile(
  targetPath: string,
  content: string,
  options?: {
    canonicalRoot?: string;
    expectedParent?: { canonicalDir: string; dev: bigint; ino: bigint };
    exclusive?: boolean;
    platform?: NodeJS.Platform;
  },
): Promise<void> {
  const platform = options?.platform ?? process.platform;
  const pathApi = platform === "win32" ? path.win32 : path;
  const dir = pathApi.dirname(targetPath);
  const base = pathApi.basename(targetPath);
  const tmpPath = pathApi.join(
    dir,
    `.${base}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`,
  );
  const flags =
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    fs.constants.O_WRONLY |
    O_NOFOLLOW_FLAG;
  let fh: fsPromises.FileHandle | undefined;
  let stagingId: { dev: bigint; ino: bigint } | undefined;
  let published = false;
  try {
    if (options?.canonicalRoot && options?.expectedParent) {
      await reverifyDirIdentity(
        options.canonicalRoot,
        dir,
        options.expectedParent,
        platform,
      );
    }
    fh = await fsPromises.open(tmpPath, flags, 0o600);
    const createdStat = await fh.stat({ bigint: true });
    stagingId = { dev: createdStat.dev, ino: createdStat.ino };
    if (platform !== "win32") {
      await fh.chmod(0o600);
    }
    await fh.writeFile(content, "utf8");
    await fh.sync();
    await fh.close();
    fh = undefined;
    if (options?.canonicalRoot && options?.expectedParent) {
      await reverifyDirIdentity(
        options.canonicalRoot,
        dir,
        options.expectedParent,
        platform,
      );
    }
    const preRenameStat = await fsPromises.lstat(tmpPath, { bigint: true });
    if (
      preRenameStat.isSymbolicLink() ||
      !preRenameStat.isFile() ||
      (stagingId.ino !== 0n &&
        preRenameStat.ino !== 0n &&
        (preRenameStat.dev !== stagingId.dev ||
          preRenameStat.ino !== stagingId.ino))
    ) {
      throw new AgentControlError(
        "runtime_unavailable",
        `Staging file changed unexpectedly before rename: ${base}`,
      );
    }
    if (options?.exclusive) {
      try {
        await fsPromises.lstat(targetPath);
        throw new AgentControlError(
          "runtime_unavailable",
          `Target file already exists: ${base}`,
        );
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw err;
        }
      }
    }
    await fsPromises.rename(tmpPath, targetPath);
    published = true;
  } catch (err) {
    await fh?.close().catch(() => undefined);
    if (stagingId && !published) {
      let parentOk = true;
      if (options?.canonicalRoot && options?.expectedParent) {
        try {
          await reverifyDirIdentity(
            options.canonicalRoot,
            dir,
            options.expectedParent,
            platform,
          );
        } catch {
          parentOk = false;
        }
      }
      if (parentOk) {
        await unlinkOwnedStagingFile(tmpPath, stagingId);
      }
    }
    throw err;
  }
}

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

export type PidLivenessState = "alive" | "dead" | "unknown";

/**
 * Tri-state PID liveness probe for destructive preflight checks:
 * - `"dead"` ONLY when `process.kill(pid, 0)` fails with `ESRCH`
 * - `"alive"` when signal 0 succeeds or fails with `EPERM`
 * - `"unknown"` on invalid PIDs or any other indeterminate OS error
 */
export function probePidLiveness(pid: number): PidLivenessState {
  if (!Number.isInteger(pid) || pid <= 0) {
    return "unknown";
  }
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") {
      return "dead";
    }
    if (code === "EPERM") {
      return "alive";
    }
    return "unknown";
  }
}

export type ExactCaseMatchResult = "exact" | "case_mismatch" | "missing";

/**
 * Verifies whether `entryName` exists inside `parentDir` with byte-for-byte
 * exact case via `readdir`. Returns `"missing"` if `parentDir` does not exist
 * (`ENOENT`) or has no matching entry; returns `"case_mismatch"` if a
 * case-variant entry exists without an exact match; propagates non-`ENOENT`
 * `readdir` errors so callers can fail closed.
 */
export async function checkExactCaseEntry(
  parentDir: string,
  entryName: string,
): Promise<ExactCaseMatchResult> {
  let entries: string[];
  try {
    entries = await fsPromises.readdir(parentDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return "missing";
    }
    throw err;
  }
  if (entries.includes(entryName)) {
    return "exact";
  }
  const lower = entryName.toLowerCase();
  if (entries.some((e) => e.toLowerCase() === lower)) {
    return "case_mismatch";
  }
  return "missing";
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
