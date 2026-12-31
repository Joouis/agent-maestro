import { execFile } from "child_process";
import type { BigIntStats, Dirent, Stats } from "fs";
import * as fsPromises from "fs/promises";
import * as os from "os";
import * as path from "path";

import { AgentControlError, type AuthorizedCwdIdentity } from "../types";
import { isCrossOsMount } from "./pathSafety";

const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const WIN32_LOCAL_DRIVE_PREFIX = /^[A-Za-z]:[\\/]/;
const MAX_SYMLINK_HOPS = 40;
const MAX_ANCESTOR_DEPTH = 256;
const DRIVE_TYPE_CACHE_TTL_MS = 30_000;
const WIN32_INSPECT_TIMEOUT_MS = 5_000;

export type WindowsDriveKind = "local" | "remote" | "unknown";

export interface WindowsPathSegmentInspection {
  exists: boolean;
  isReparsePoint: boolean;
  isDirectory: boolean;
  /** True when reading this specific entry failed (e.g. access denied on a sibling folder). */
  error?: boolean;
}

export interface WindowsBatchInspectOptions {
  /**
   * When true (used for ordered prefix walks in `resolveLocalRealpath`), stop
   * immediately at the first reparse point, missing segment, or error so no
   * deeper descendant path past an unchecked reparse point is ever touched.
   */
  stopOnReparseOrStop?: boolean;
  /**
   * When true (used for sibling directory listings), return `{ exists: false, ..., error: true }`
   * for individual unreadable entries instead of failing the entire batch.
   */
  allowEntryErrors?: boolean;
}

export interface CwdValidationFs {
  lstat(targetPath: string): Promise<Stats>;
  stat(targetPath: string): Promise<Stats>;
  statBigInt(targetPath: string): Promise<BigIntStats>;
  readlink(targetPath: string): Promise<string>;
  realpath(targetPath: string): Promise<string>;
  readdirWithFileTypes(targetPath: string): Promise<Dirent[]>;
  /** Windows-only: verifies whether a drive letter (e.g. `C:`) is a local fixed/removable/RAM drive. */
  getWindowsDriveKind?(driveLetter: string): Promise<WindowsDriveKind>;
  /**
   * Windows-only: inspects a path segment's raw attributes WITHOUT following
   * reparse points (returns `exists`, `isReparsePoint`, `isDirectory`).
   */
  inspectWindowsPathSegment?(
    segmentPath: string,
  ): Promise<WindowsPathSegmentInspection>;
  /**
   * Windows-only batch optimization: inspects raw attributes for multiple paths
   * in a single invocation. Falls back to `inspectWindowsPathSegment` when omitted.
   */
  inspectWindowsPathSegmentsBatch?(
    segmentPaths: readonly string[],
    options?: WindowsBatchInspectOptions,
  ): Promise<WindowsPathSegmentInspection[]>;
}

export interface UnsafeRecentAnchors {
  homeAnchor: ResolvedAnchor | null;
  agentHomeAnchors: ResolvedAnchor[];
}

export interface CwdValidationOptions {
  platform?: NodeJS.Platform;
  fs?: CwdValidationFs;
  homedir?: () => string;
  /** Optional pre-resolved unsafe-root anchors to avoid repeating OS calls across a list. */
  unsafeRecentAnchors?: UnsafeRecentAnchors;
}

export interface DirectoryEntryInfo {
  name: string;
  path: string;
}

export interface ListSubdirectoriesResult {
  path: string;
  parent: string | null;
  directories: DirectoryEntryInfo[];
  truncated?: boolean;
}

export interface ResolvedAnchor {
  anchorReal: string;
  remainingSegments: string[];
}

const driveKindCache = new Map<
  string,
  { kind: WindowsDriveKind; fetchedAt: number }
>();

function runPowerShell(script: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      {
        timeout: WIN32_INSPECT_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 64 * 1024,
      },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(stdout.trim());
      },
    );
  });
}

async function defaultGetWindowsDriveKind(
  driveLetter: string,
): Promise<WindowsDriveKind> {
  const normalized = driveLetter.toUpperCase();
  if (!/^[A-Z]:$/.test(normalized)) {
    return "unknown";
  }
  const now = Date.now();
  const cached = driveKindCache.get(normalized);
  if (cached && now - cached.fetchedAt < DRIVE_TYPE_CACHE_TTL_MS) {
    return cached.kind;
  }
  try {
    const out = await runPowerShell(
      `([System.IO.DriveInfo]::new('${normalized}\\')).DriveType.ToString()`,
    );
    const kind: WindowsDriveKind =
      out === "Fixed" || out === "Removable" || out === "Ram"
        ? "local"
        : out === "Network"
          ? "remote"
          : "unknown";
    driveKindCache.set(normalized, { kind, fetchedAt: now });
    return kind;
  } catch {
    return "unknown";
  }
}

/**
 * Exported for deterministic unit testing of the Windows batch inspection script.
 * @internal
 */
export function buildWindowsBatchInspectScript(
  stopOnReparseOrStop: boolean,
): string {
  const breakOnStop = stopOnReparseOrStop ? " break;" : "";
  return [
    "$reader = [System.IO.StreamReader]::new([Console]::OpenStandardInput(), [System.Text.UTF8Encoding]::new($false));",
    "$raw = $reader.ReadToEnd();",
    "$paths = ConvertFrom-Json -InputObject $raw;",
    "if ($paths -is [string]) { $paths = @($paths) }",
    "foreach ($p in $paths) {",
    "  try {",
    "    $attrs = [System.IO.File]::GetAttributes($p);",
    "    $reparse = ([int]$attrs -band 0x400) -ne 0;",
    "    $dir = ([int]$attrs -band 0x10) -ne 0;",
    "    Write-Output ('OK|' + $reparse.ToString() + '|' + $dir.ToString());",
    stopOnReparseOrStop ? "    if ($reparse) { break }" : "",
    "  } catch [System.IO.FileNotFoundException] {",
    `    Write-Output 'MISSING|False|False';${breakOnStop}`,
    "  } catch [System.IO.DirectoryNotFoundException] {",
    `    Write-Output 'MISSING|False|False';${breakOnStop}`,
    "  } catch {",
    `    Write-Output 'ERROR|False|False';${breakOnStop}`,
    "  }",
    "}",
  ]
    .filter(Boolean)
    .join(" ");
}

async function defaultInspectWindowsPathSegmentsBatch(
  segmentPaths: readonly string[],
  options: WindowsBatchInspectOptions = {},
): Promise<WindowsPathSegmentInspection[]> {
  if (segmentPaths.length === 0) {
    return [];
  }
  const stopOnReparseOrStop = Boolean(options.stopOnReparseOrStop);
  const allowEntryErrors = Boolean(options.allowEntryErrors);
  const payload = JSON.stringify(segmentPaths);
  return new Promise((resolve, reject) => {
    const child = execFile(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        buildWindowsBatchInspectScript(stopOnReparseOrStop),
      ],
      {
        timeout: WIN32_INSPECT_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        const lines = stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        if (
          lines.length === 0 ||
          lines.length > segmentPaths.length ||
          (!stopOnReparseOrStop && lines.length !== segmentPaths.length)
        ) {
          reject(
            new Error(
              `Expected ${stopOnReparseOrStop ? `1..${segmentPaths.length}` : String(segmentPaths.length)} Windows attribute lines, got ${lines.length}`,
            ),
          );
          return;
        }
        const results: WindowsPathSegmentInspection[] = [];
        for (const line of lines) {
          const parts = line.split("|");
          if (parts.length !== 3) {
            reject(new Error(`Windows attribute inspection error: ${line}`));
            return;
          }
          if (parts[0] === "ERROR") {
            if (allowEntryErrors) {
              results.push({
                exists: false,
                isReparsePoint: false,
                isDirectory: false,
                error: true,
              });
              continue;
            }
            reject(new Error(`Windows attribute inspection error: ${line}`));
            return;
          }
          results.push({
            exists: parts[0] === "OK",
            isReparsePoint: parts[1] === "True",
            isDirectory: parts[2] === "True",
          });
        }
        if (stopOnReparseOrStop && results.length < segmentPaths.length) {
          const last = results[results.length - 1];
          if (!last || (last.exists && !last.isReparsePoint && !last.error)) {
            reject(
              new Error(
                `Windows attribute batch stopped early after ${results.length}/${segmentPaths.length} segments without a stopping condition`,
              ),
            );
            return;
          }
        }
        resolve(results);
      },
    );
    child.stdin?.end(payload, "utf8");
  });
}

async function defaultInspectWindowsPathSegment(
  segmentPath: string,
): Promise<WindowsPathSegmentInspection> {
  const [result] = await defaultInspectWindowsPathSegmentsBatch([segmentPath]);
  return result;
}

const DEFAULT_FS: CwdValidationFs = {
  lstat: (targetPath) => fsPromises.lstat(targetPath),
  stat: (targetPath) => fsPromises.stat(targetPath),
  statBigInt: (targetPath) => fsPromises.stat(targetPath, { bigint: true }),
  readlink: (targetPath) => fsPromises.readlink(targetPath),
  realpath: (targetPath) => fsPromises.realpath(targetPath),
  readdirWithFileTypes: (targetPath) =>
    fsPromises.readdir(targetPath, { withFileTypes: true }),
  getWindowsDriveKind: defaultGetWindowsDriveKind,
  inspectWindowsPathSegment: defaultInspectWindowsPathSegment,
  inspectWindowsPathSegmentsBatch: defaultInspectWindowsPathSegmentsBatch,
};

function pathApiFor(platform: NodeJS.Platform): typeof path.posix {
  return platform === "win32" ? path.win32 : path.posix;
}

/**
 * Syntactic check for an absolute local path BEFORE any filesystem syscall.
 *
 * - On `win32`: requires an explicit drive-letter root (`^[A-Za-z]:[\\/]`),
 *   unconditionally rejecting UNC (`\\server\share`, `//server/share`, mixed
 *   `\/` or `/\`), device/extended prefixes (`\\?\`, `\\.\`, `//?/`), and
 *   drive-relative paths (`\foo`, `/foo`).
 * - On POSIX: rejects leading `//` or `\\` and requires `path.posix.isAbsolute`.
 */
export function isValidAbsoluteLocalSyntax(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!rawPath || CONTROL_CHAR_PATTERN.test(rawPath)) {
    return false;
  }
  if (platform === "win32") {
    return WIN32_LOCAL_DRIVE_PREFIX.test(rawPath);
  }
  if (rawPath.startsWith("//") || rawPath.startsWith("\\\\")) {
    return false;
  }
  if (rawPath.startsWith("\\/") || rawPath.startsWith("/\\")) {
    return false;
  }
  return path.posix.isAbsolute(rawPath);
}

/**
 * Checks whether a symlink / reparse target string is safe to resolve locally
 * (either a safe relative path or an absolute local path passing strict local
 * syntax, and never a UNC / device / cross-OS path).
 */
export function isSafeLinkTargetSyntax(
  rawTarget: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!rawTarget || CONTROL_CHAR_PATTERN.test(rawTarget)) {
    return false;
  }
  if (isCrossOsMount(rawTarget, platform)) {
    return false;
  }
  if (platform === "win32") {
    // Reject UNC, mixed-separator network prefixes, device prefixes, and drive-relative roots.
    if (rawTarget.startsWith("\\") || rawTarget.startsWith("/")) {
      return false;
    }
    // Drive-letter target must be fully rooted (`C:\...` or `C:/...`), never drive-relative `C:foo`.
    if (/^[A-Za-z]:/.test(rawTarget)) {
      return WIN32_LOCAL_DRIVE_PREFIX.test(rawTarget);
    }
    return true;
  }
  if (
    rawTarget.startsWith("//") ||
    rawTarget.startsWith("\\\\") ||
    rawTarget.startsWith("\\/") ||
    rawTarget.startsWith("/\\")
  ) {
    return false;
  }
  return true;
}

/**
 * Normalizes a validated absolute local path into `{ root, segments }` without
 * touching the filesystem.
 */
function splitAbsoluteLocalPath(
  absPath: string,
  platform: NodeJS.Platform,
): { root: string; segments: string[] } {
  const api = pathApiFor(platform);
  const normalized = api.normalize(absPath);
  const parsed = api.parse(normalized);
  const rest = normalized.slice(parsed.root.length);
  const sep = platform === "win32" ? "\\" : "/";
  const segments = rest
    .split(sep)
    .filter((segment) => segment.length > 0 && segment !== ".");
  return { root: parsed.root, segments };
}

async function assertWindowsLocalDrive(
  driveRoot: string,
  fsImpl: CwdValidationFs,
): Promise<void> {
  const match = /^([A-Za-z]:)/.exec(driveRoot);
  if (!match) {
    throw new AgentControlError(
      "invalid_cwd",
      "Working directory must be on a local drive",
    );
  }
  const check = fsImpl.getWindowsDriveKind ?? defaultGetWindowsDriveKind;
  const kind = await check(match[1]);
  if (kind !== "local") {
    throw new AgentControlError(
      "invalid_cwd",
      `Drive ${match[1].toUpperCase()} is not a supported local drive`,
    );
  }
}

/**
 * Resolves an untrusted absolute local directory path into its canonical realpath
 * WITHOUT calling OS `realpath` on unchecked symlink or Windows reparse chains.
 *
 * Every component and every symlink/reparse hop is validated against strict
 * local-root rules, Windows local-drive verification, and `!isCrossOsMount`
 * before traversing further.
 */
export async function resolveLocalRealpath(
  rawPath: string,
  options: CwdValidationOptions = {},
): Promise<string> {
  const platform = options.platform ?? process.platform;
  const fsImpl = options.fs ?? DEFAULT_FS;
  const trimmed = rawPath.trim();

  if (!isValidAbsoluteLocalSyntax(trimmed, platform)) {
    throw new AgentControlError(
      "invalid_cwd",
      "Working directory must be an absolute local path",
    );
  }
  if (isCrossOsMount(trimmed, platform)) {
    throw new AgentControlError(
      "invalid_cwd",
      "Cross-OS mount paths are not supported for launching local agents",
    );
  }

  const api = pathApiFor(platform);
  let { root, segments } = splitAbsoluteLocalPath(trimmed, platform);
  if (platform === "win32") {
    await assertWindowsLocalDrive(root, fsImpl);
  }

  let currentPath = root;
  let remaining = [...segments];
  let hops = 0;

  // On Windows, batch-inspect all non-link prefix segments in one call per chain
  // rather than spawning a process per segment.
  while (remaining.length > 0) {
    if (platform === "win32") {
      const prefixes: string[] = [];
      let walk = currentPath;
      for (const seg of remaining) {
        walk = api.join(walk, seg);
        prefixes.push(walk);
      }

      let inspections: WindowsPathSegmentInspection[];
      try {
        if (fsImpl.inspectWindowsPathSegmentsBatch) {
          inspections = await fsImpl.inspectWindowsPathSegmentsBatch(prefixes, {
            stopOnReparseOrStop: true,
          });
        } else {
          const inspect =
            fsImpl.inspectWindowsPathSegment ??
            defaultInspectWindowsPathSegment;
          inspections = [];
          for (const prefix of prefixes) {
            const info = await inspect(prefix);
            inspections.push(info);
            // Never inspect deeper descendants past an unchecked reparse point or missing segment.
            if (!info.exists || info.isReparsePoint || info.error) {
              break;
            }
          }
        }
      } catch {
        throw new AgentControlError(
          "invalid_cwd",
          "Working directory attributes could not be verified safely",
        );
      }

      let redirected = false;
      for (let i = 0; i < remaining.length; i += 1) {
        const candidate = prefixes[i];
        const info = inspections[i];
        if (!info || info.error) {
          throw new AgentControlError(
            "invalid_cwd",
            "Working directory attributes could not be verified safely",
          );
        }
        if (!info.exists) {
          throw new AgentControlError(
            "invalid_cwd",
            "Working directory does not exist",
          );
        }
        if (info.isReparsePoint) {
          hops += 1;
          if (hops > MAX_SYMLINK_HOPS) {
            throw new AgentControlError(
              "invalid_cwd",
              "Working directory contains too many symbolic link redirects",
            );
          }
          let target: string;
          try {
            target = await fsImpl.readlink(candidate);
          } catch {
            // Fail closed on unsupported/cloud/DFS/mount-point reparse tags (including EINVAL).
            throw new AgentControlError(
              "invalid_cwd",
              "Working directory contains an unsupported Windows reparse point",
            );
          }
          if (!isSafeLinkTargetSyntax(target, "win32")) {
            throw new AgentControlError(
              "invalid_cwd",
              "Working directory link target points outside local drives",
            );
          }
          const parentOfCandidate = i === 0 ? currentPath : prefixes[i - 1];
          const resolvedTarget = api.resolve(parentOfCandidate, target);
          if (
            !isValidAbsoluteLocalSyntax(resolvedTarget, "win32") ||
            isCrossOsMount(resolvedTarget, "win32")
          ) {
            throw new AgentControlError(
              "invalid_cwd",
              "Working directory link target is not a supported local path",
            );
          }
          const nextSplit = splitAbsoluteLocalPath(resolvedTarget, "win32");
          await assertWindowsLocalDrive(nextSplit.root, fsImpl);
          currentPath = nextSplit.root;
          remaining = [...nextSplit.segments, ...remaining.slice(i + 1)];
          redirected = true;
          break;
        }
        currentPath = candidate;
      }

      if (!redirected) {
        remaining = [];
      }
      continue;
    }

    const nextSeg = remaining.shift()!;
    const candidate = api.join(currentPath, nextSeg);

    // POSIX component walk via lstat + readlink.
    let st: Stats;
    try {
      st = await fsImpl.lstat(candidate);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EACCES" || code === "EPERM") {
        throw new AgentControlError(
          "workspace_forbidden",
          "Permission denied accessing directory",
        );
      }
      throw new AgentControlError(
        "invalid_cwd",
        "Working directory does not exist",
      );
    }

    if (st.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        throw new AgentControlError(
          "invalid_cwd",
          "Working directory contains too many symbolic link redirects",
        );
      }
      let target: string;
      try {
        target = await fsImpl.readlink(candidate);
      } catch {
        throw new AgentControlError(
          "invalid_cwd",
          "Working directory symbolic link could not be resolved",
        );
      }
      if (!isSafeLinkTargetSyntax(target, platform)) {
        throw new AgentControlError(
          "invalid_cwd",
          "Working directory symbolic link target is not a valid local path",
        );
      }
      const resolvedTarget = api.resolve(currentPath, target);
      if (
        !isValidAbsoluteLocalSyntax(resolvedTarget, platform) ||
        isCrossOsMount(resolvedTarget, platform)
      ) {
        throw new AgentControlError(
          "invalid_cwd",
          "Working directory symbolic link points to an unsupported location",
        );
      }
      const nextSplit = splitAbsoluteLocalPath(resolvedTarget, platform);
      currentPath = nextSplit.root;
      remaining = [...nextSplit.segments, ...remaining];
      continue;
    }

    currentPath = candidate;
  }

  let canonical: string;
  try {
    canonical = await fsImpl.realpath(currentPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") {
      throw new AgentControlError(
        "workspace_forbidden",
        "Permission denied accessing directory",
      );
    }
    throw new AgentControlError(
      "invalid_cwd",
      "Working directory does not exist",
    );
  }

  if (
    !isValidAbsoluteLocalSyntax(canonical, platform) ||
    isCrossOsMount(canonical, platform)
  ) {
    throw new AgentControlError(
      "invalid_cwd",
      "Working directory resolved to an unsupported path",
    );
  }
  if (platform === "win32") {
    const finalSplit = splitAbsoluteLocalPath(canonical, "win32");
    await assertWindowsLocalDrive(finalSplit.root, fsImpl);
  }

  let finalStat: Stats;
  try {
    finalStat = await fsImpl.stat(canonical);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") {
      throw new AgentControlError(
        "workspace_forbidden",
        "Permission denied accessing directory",
      );
    }
    throw new AgentControlError(
      "invalid_cwd",
      "Working directory does not exist",
    );
  }

  if (!finalStat.isDirectory()) {
    throw new AgentControlError(
      "invalid_cwd",
      "Working directory path must point to a directory",
    );
  }

  return canonical;
}

/**
 * Splits a canonical path into normalized segments with ONLY a leading Windows
 * drive letter normalized (`c:` -> `C:`), never case-folding directory names.
 */
function splitCanonicalSegments(
  canonicalPath: string,
  platform: NodeJS.Platform,
): { root: string; segments: string[] } {
  const { root, segments } = splitAbsoluteLocalPath(canonicalPath, platform);
  const normalizedRoot =
    platform === "win32" && /^[a-z]:/.test(root)
      ? `${root[0].toUpperCase()}${root.slice(1)}`
      : root;
  return { root: normalizedRoot, segments };
}

function isExactSegmentPrefix(
  rootReal: string,
  targetReal: string,
  platform: NodeJS.Platform,
): boolean {
  const r = splitCanonicalSegments(rootReal, platform);
  const t = splitCanonicalSegments(targetReal, platform);
  if (r.root !== t.root || r.segments.length > t.segments.length) {
    return false;
  }
  return r.segments.every((seg, i) => seg === t.segments[i]);
}

function isExactSegmentEqual(
  aReal: string,
  bReal: string,
  platform: NodeJS.Platform,
): boolean {
  const a = splitCanonicalSegments(aReal, platform);
  const b = splitCanonicalSegments(bReal, platform);
  if (a.root !== b.root || a.segments.length !== b.segments.length) {
    return false;
  }
  return a.segments.every((seg, i) => seg === b.segments[i]);
}

export async function captureDirectoryIdentity(
  canonicalPath: string,
  options: CwdValidationOptions = {},
): Promise<AuthorizedCwdIdentity> {
  const fsImpl = options.fs ?? DEFAULT_FS;
  try {
    const st = await fsImpl.statBigInt(canonicalPath);
    if (!st.isDirectory()) {
      throw new Error("not a directory");
    }
    return {
      canonicalPath,
      dev: st.dev,
      ino: st.ino,
    };
  } catch {
    throw new AgentControlError(
      "invalid_cwd",
      "Working directory does not exist",
    );
  }
}

/**
 * Re-verifies right before child spawn that `cwd` still resolves via
 * `resolveLocalRealpath` to the exact canonical directory identity captured
 * during route / trust authorization.
 */
export async function verifyAuthorizedDirectoryIdentity(
  cwd: string,
  expected?: AuthorizedCwdIdentity,
  options: CwdValidationOptions = {},
): Promise<AuthorizedCwdIdentity> {
  const platform = options.platform ?? process.platform;
  const resolved = await resolveLocalRealpath(cwd, options);
  const current = await captureDirectoryIdentity(resolved, options);
  if (expected) {
    const sameId =
      expected.ino !== 0n && current.ino !== 0n
        ? expected.dev === current.dev && expected.ino === current.ino
        : isExactSegmentEqual(
            expected.canonicalPath,
            current.canonicalPath,
            platform,
          );
    if (
      !sameId ||
      !isExactSegmentEqual(
        expected.canonicalPath,
        current.canonicalPath,
        platform,
      )
    ) {
      throw new AgentControlError(
        "invalid_cwd",
        "Working directory changed before launch",
      );
    }
  }
  return current;
}

/**
 * Compares two existing canonical paths by actual OS filesystem identity
 * `(stat.dev, stat.ino)`, falling back to exact segment comparison (no
 * directory-name case folding) when `ino === 0n`.
 */
export async function isSameDirectory(
  aReal: string,
  bReal: string,
  options: CwdValidationOptions = {},
): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  const fsImpl = options.fs ?? DEFAULT_FS;

  try {
    const [aStat, bStat] = await Promise.all([
      fsImpl.statBigInt(aReal),
      fsImpl.statBigInt(bReal),
    ]);
    if (aStat.ino !== 0n && bStat.ino !== 0n) {
      return aStat.dev === bStat.dev && aStat.ino === bStat.ino;
    }
  } catch {
    return false;
  }
  return isExactSegmentEqual(aReal, bReal, platform);
}

/**
 * Checks whether `targetReal` is equal to or inside `rootReal` using actual OS
 * filesystem identity `(stat.dev, stat.ino)` across ancestor directories,
 * falling back to exact segment prefix comparison when `ino === 0n`.
 */
export async function isWithinRoot(
  rootReal: string,
  targetReal: string,
  options: CwdValidationOptions = {},
): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  const fsImpl = options.fs ?? DEFAULT_FS;
  const api = pathApiFor(platform);

  let rootStat: BigIntStats;
  let targetStat: BigIntStats;
  try {
    [rootStat, targetStat] = await Promise.all([
      fsImpl.statBigInt(rootReal),
      fsImpl.statBigInt(targetReal),
    ]);
  } catch {
    return false;
  }

  if (rootStat.ino === 0n || targetStat.ino === 0n) {
    return isExactSegmentPrefix(rootReal, targetReal, platform);
  }

  if (rootStat.dev === targetStat.dev && rootStat.ino === targetStat.ino) {
    return true;
  }

  let current = targetReal;
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
    const parent = api.dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
    try {
      const parentStat = await fsImpl.statBigInt(current);
      if (parentStat.ino === 0n) {
        return isExactSegmentPrefix(rootReal, targetReal, platform);
      }
      if (parentStat.dev === rootStat.dev && parentStat.ino === rootStat.ino) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Resolves a possibly-uncreated local directory path by walking up `dirname`
 * until the nearest existing directory is found, then canonicalizing it safely.
 * Returns `null` for cross-OS mounts, UNC/invalid paths, or unreadable anchors.
 */
export async function resolveExistingAnchor(
  rawPath: string,
  options: CwdValidationOptions = {},
): Promise<ResolvedAnchor | null> {
  const platform = options.platform ?? process.platform;
  const trimmed = rawPath.trim();
  if (
    !isValidAbsoluteLocalSyntax(trimmed, platform) ||
    isCrossOsMount(trimmed, platform)
  ) {
    return null;
  }

  const api = pathApiFor(platform);
  let current = api.normalize(trimmed);
  const remaining: string[] = [];

  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
    try {
      const anchorReal = await resolveLocalRealpath(current, options);
      return { anchorReal, remainingSegments: remaining };
    } catch {
      const parent = api.dirname(current);
      if (parent === current) {
        return null;
      }
      const base = api.basename(current);
      if (base) {
        remaining.unshift(base);
      }
      current = parent;
    }
  }
  return null;
}

/**
 * Pre-resolves `os.homedir()` and local `agentHomes` anchors once per request
 * so `isUnsafeRecentRoot` does not repeat OS/PowerShell path resolutions for
 * every candidate session.
 */
export async function resolveUnsafeRecentAnchors(
  agentHomes: readonly string[],
  options: CwdValidationOptions = {},
): Promise<UnsafeRecentAnchors> {
  const homedirFn = options.homedir ?? os.homedir;
  const homeAnchor = await resolveExistingAnchor(homedirFn(), options);
  const agentHomeAnchors: ResolvedAnchor[] = [];
  for (const rawAgentHome of agentHomes) {
    if (!rawAgentHome) {
      continue;
    }
    const anchor = await resolveExistingAnchor(rawAgentHome, options);
    if (anchor) {
      agentHomeAnchors.push(anchor);
    }
  }
  return { homeAnchor, agentHomeAnchors };
}

/**
 * Returns true if `dirReal` is unsafe to auto-allow as a recent session root
 * when `allowOutsideWorkspaceAccess === false`:
 *   1. A filesystem root (`/` or `C:\`)
 *   2. Equal to or an ancestor of `os.homedir()`
 *   3. Equal to, an ancestor of, OR a descendant inside any local configured agent home
 *      (watch-only cross-OS or UNC agent homes are safely skipped).
 */
export async function isUnsafeRecentRoot(
  dirReal: string,
  agentHomes: readonly string[],
  options: CwdValidationOptions = {},
): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  const api = pathApiFor(platform);

  // 1. Filesystem root (`/` or `C:\`).
  if (api.dirname(dirReal) === dirReal) {
    return true;
  }

  const anchors =
    options.unsafeRecentAnchors ??
    (await resolveUnsafeRecentAnchors(agentHomes, options));

  // 2. Equal to or ancestor of os.homedir().
  if (anchors.homeAnchor) {
    if (await isWithinRoot(dirReal, anchors.homeAnchor.anchorReal, options)) {
      return true;
    }
  }

  // 3. Equal to, ancestor of, or descendant inside any local agent home.
  for (const anchor of anchors.agentHomeAnchors) {
    if (anchor.remainingSegments.length === 0) {
      if (
        (await isWithinRoot(dirReal, anchor.anchorReal, options)) ||
        (await isWithinRoot(anchor.anchorReal, dirReal, options))
      ) {
        return true;
      }
    } else {
      // Uncreated agent home: block its nearest existing ancestor (e.g. $HOME) and above.
      if (await isWithinRoot(dirReal, anchor.anchorReal, options)) {
        return true;
      }
    }
  }

  return false;
}

const MAX_DIRECTORY_ENTRIES = 200;

/**
 * Lists direct subdirectories of `resolvedDir` with strict symlink/reparse
 * safety and workspace boundary enforcement.
 */
export async function listAllowedSubdirectories(
  resolvedDir: string,
  params: {
    allowOutsideWorkspaceAccess: boolean;
    allowedRoots: readonly string[];
    showHidden?: boolean;
  },
  options: CwdValidationOptions = {},
): Promise<ListSubdirectoriesResult> {
  const platform = options.platform ?? process.platform;
  const fsImpl = options.fs ?? DEFAULT_FS;
  const api = pathApiFor(platform);
  const showHidden = params.showHidden ?? false;

  if (!params.allowOutsideWorkspaceAccess) {
    let withinAllowed = false;
    for (const root of params.allowedRoots) {
      if (await isWithinRoot(root, resolvedDir, options)) {
        withinAllowed = true;
        break;
      }
    }
    if (!withinAllowed) {
      throw new AgentControlError(
        "workspace_forbidden",
        "Directory is outside open VS Code workspaces. Open a folder in VS Code, pick an eligible recent project, or enable 'agent-maestro.allowOutsideWorkspaceAccess' in VS Code settings.",
      );
    }
  }

  let dirents: Dirent[];
  try {
    dirents = await fsImpl.readdirWithFileTypes(resolvedDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") {
      throw new AgentControlError(
        "workspace_forbidden",
        "Permission denied reading directory",
      );
    }
    throw new AgentControlError(
      "invalid_cwd",
      "Directory does not exist or is not readable",
    );
  }

  const candidates: DirectoryEntryInfo[] = [];
  const win32PlainDirs: Array<{ name: string; childPath: string }> = [];

  for (const entry of dirents) {
    const name = entry.name;
    if (!showHidden && name.startsWith(".")) {
      continue;
    }
    const childPath = api.join(resolvedDir, name);

    if (entry.isSymbolicLink()) {
      if (!params.allowOutsideWorkspaceAccess) {
        continue;
      }
      try {
        await resolveLocalRealpath(childPath, options);
        candidates.push({ name, path: childPath });
      } catch {
        // Skip broken links, non-directories, loops, UNC targets, or cross-OS mounts.
      }
      continue;
    }

    if (entry.isDirectory()) {
      if (platform === "win32") {
        win32PlainDirs.push({ name, childPath });
      } else {
        candidates.push({ name, path: childPath });
      }
    }
  }

  if (platform === "win32" && win32PlainDirs.length > 0) {
    // Guard against non-symlink Windows reparse points (mount points / cloud / DFS)
    // in one batched inspection call. Individual unreadable sibling entries (e.g.
    // `System Volume Information`) are skipped via `allowEntryErrors`, while a
    // full inspector failure surfaces a clear error instead of a deceptive empty list.
    let inspections: WindowsPathSegmentInspection[];
    try {
      if (fsImpl.inspectWindowsPathSegmentsBatch) {
        inspections = await fsImpl.inspectWindowsPathSegmentsBatch(
          win32PlainDirs.map((d) => d.childPath),
          { allowEntryErrors: true },
        );
      } else {
        const inspect =
          fsImpl.inspectWindowsPathSegment ?? defaultInspectWindowsPathSegment;
        inspections = [];
        for (const d of win32PlainDirs) {
          try {
            inspections.push(await inspect(d.childPath));
          } catch {
            inspections.push({
              exists: false,
              isReparsePoint: false,
              isDirectory: false,
              error: true,
            });
          }
        }
      }
    } catch {
      throw new AgentControlError(
        "runtime_unavailable",
        "Directory attributes could not be verified safely",
      );
    }

    for (let i = 0; i < win32PlainDirs.length; i += 1) {
      const { name, childPath } = win32PlainDirs[i];
      const info = inspections[i];
      if (!info?.exists || !info.isDirectory || info.error) {
        continue;
      }
      if (info.isReparsePoint) {
        if (!params.allowOutsideWorkspaceAccess) {
          continue;
        }
        try {
          await resolveLocalRealpath(childPath, options);
        } catch {
          continue;
        }
      }
      candidates.push({ name, path: childPath });
    }
  }

  candidates.sort(
    (a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );

  const truncated = candidates.length > MAX_DIRECTORY_ENTRIES;
  const directories = truncated
    ? candidates.slice(0, MAX_DIRECTORY_ENTRIES)
    : candidates;

  // Compute parent: null at filesystem root OR when parent is outside allowed roots.
  const rawParent = api.dirname(resolvedDir);
  let parent: string | null = rawParent === resolvedDir ? null : rawParent;
  if (parent !== null && !params.allowOutsideWorkspaceAccess) {
    let parentAllowed = false;
    for (const root of params.allowedRoots) {
      if (await isWithinRoot(root, parent, options)) {
        parentAllowed = true;
        break;
      }
    }
    if (!parentAllowed) {
      parent = null;
    }
  }

  return {
    path: resolvedDir,
    parent,
    directories,
    ...(truncated ? { truncated: true } : {}),
  };
}
